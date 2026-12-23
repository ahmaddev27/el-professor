import { useState, useCallback, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { inGroups, sourceRowKeyChunks } from '../utils/postgrestLookup';
import { useAuth } from '../contexts/AuthContext';
import { deleteChecked } from '../lib/writeOutcome';
import { loadProtectedTripIndex } from '../lib/protectedTripLinks';
import { protectedTripHintKey, type ProtectedTripIndex } from '../utils/protectedTrips';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { readAutoLinkAnswer, type AutoLinkOutcome } from '../utils/noteAutoLinkResult';
import type {
  ReviewReason, SourceRowKeyBasis, TimeSource, TripStatus,
} from '../utils/fahrtenbuchImportParser';
import {
  parseFieldMap, parseSourceHeaders, type StoredColumnMapping,
} from '../utils/importColumnMapping';

// ── Types ─────────────────────────────────────────────────────────────────────

/** Which tier of `findColumnMapping` answered. */
export type ColumnMappingMatch = 'exact' | 'other_shape' | 'none';

export interface ColumnMappingLookup {
  mapping: StoredColumnMapping | null;
  match: ColumnMappingMatch;
}

/**
 * A row of `import_column_mappings` as the browser may use it.
 *
 * `field_map` is `jsonb` and `source_headers` is `text[]`, so what comes back
 * is data and never a contract — a row can also arrive through a restored
 * backup, written by a build with other rules. Both are parsed down to what is
 * usable before anything reaches a <select>.
 */
function asStoredMapping(row: Record<string, unknown>): StoredColumnMapping {
  return {
    id: String(row.id ?? ''),
    source_shape_key: String(row.source_shape_key ?? ''),
    source_headers: parseSourceHeaders(row.source_headers),
    field_map: parseFieldMap(row.field_map),
    updated_at: String(row.updated_at ?? ''),
  };
}

export interface FahrtenbuchImport {
  id: string;
  company_id: string;
  month: number;
  year: number;
  file_name: string;
  imported_by: string;
  imported_at: string;
  status: 'pending' | 'confirmed' | 'archived';
  row_count: number;
  notes: string | null;
  source_columns_json: string[] | null;
  source_sheet_name: string | null;
  storage_path: string | null;
  /** SHA-256 of the uploaded file; NULL for imports older than 20260922100000. */
  file_sha256: string | null;
  /** True for an import made by the simulated-ride generator (20261020110000). Never changes. */
  is_simulated?: boolean;
  /** `uber_pull` for an import the Uber trips pull wrote (20261209100000); `upload` otherwise. Never changes. */
  source?: 'upload' | 'uber_pull';
}

/**
 * The columns 20260922100000 adds to a trip, all written once at import and
 * refused by protect_fahrtenbuch_immutable_fields afterwards. Rows older than
 * that migration carry the backfilled values, and a NULL source_row_key.
 * utils/fahrtenbuchImportParser.ts says what each one means.
 */
export interface TripImportFacts {
  start_at: string | null;
  end_at: string | null;
  time_zone: string | null;
  time_source: TimeSource;
  trip_status: TripStatus;
  needs_review: boolean;
  review_reasons: ReviewReason[];
  currency: string;
  currency_source: 'assumed' | 'source';
  source_row_key: string | null;
  source_row_key_basis: SourceRowKeyBasis | null;
  /**
   * The instant of the file's "Uhrzeit der Auftragsübermittlung" (`20261208100000`),
   * NULL when it held no readable full date and time. What an automatic note link
   * matches on; never start_at.
   */
  order_transmitted_at: string | null;
  /**
   * The fee a declined order earned, in integer cents, or null when none is
   * recorded (`20261027170000`). Never a fare: the table's
   * `fahrtenbuch_trips_declined_fee_check` refuses it on a completed trip,
   * which is what keeps the two from being counted as one.
   */
  declined_fee_cents: number | null;
}

// The database allows NULL in these two for a row written without them (a
// release rolled back past this one inserts no trip_status); every import of
// this release and the backfill set both.
export interface FahrtenbuchTrip extends Omit<TripImportFacts, 'time_source' | 'trip_status'> {
  time_source: TimeSource | null;
  trip_status: TripStatus | null;
  id: string;
  company_id: string;
  import_id: string;
  trip_date: string;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  original_driver_id: string | null;
  original_driver_name: string;
  assigned_driver_id: string | null;
  assigned_driver_name: string;
  car_id: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  description: string | null;
  price_amount: number;
  cash_amount: number;
  online_amount: number;
  tip_amount: number;
  action_amount: number;
  raw_data_json: Record<string, unknown>;
  /** `fahrtenbuch_trips_plausibility_status_check`; an applied month plan writes the sixth. */
  plausibility_status: 'pending' | 'ok' | 'uncovered' | 'overlap' | 'canceled' | 'planned_reassignment';
  is_canceled: boolean;
  source_status: string | null;
  assignment_reason: string | null;
  assignment_note: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  source_row_index: number | null;
  created_at: string;
  updated_at: string;
  /** Copied from the import by trigger; a simulated ride says so wherever it is shown. */
  is_simulated?: boolean;
  /**
   * Not a column. Stamped in the browser by a loader that read the company's
   * live note–trip links (`loadProtectedTripIndex`): present = a protected trip
   * (geschützte Fahrt), carried exactly as imported; the value is its
   * `original_driver_id`, which may be null. Absent = an ordinary trip.
   */
  protectedOriginalDriverId?: string | null;
}

export interface TripInsertRow extends TripImportFacts {
  company_id: string;
  import_id: string;
  trip_date: string;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  original_driver_id: string | null;
  original_driver_name: string;
  assigned_driver_id: string | null;
  assigned_driver_name: string;
  car_id: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  description: string | null;
  price_amount: number;
  cash_amount: number;
  online_amount: number;
  tip_amount: number;
  action_amount: number;
  raw_data_json: Record<string, unknown>;
  plausibility_status: 'pending' | 'canceled';
  is_canceled: boolean;
  source_status: string | null;
  source_row_index: number;
}

// ── Batched fetch helper ─────────────────────────────────────────────────────
// Supabase returns max 1000 rows by default. This fetches all rows in batches.

const BATCH_SIZE = 1000;

async function fetchAllRows<T>(
  buildQuery: (from: number, to: number) => ReturnType<ReturnType<typeof supabase.from>['select']>,
): Promise<T[]> {
  const all: T[] = [];
  let offset = 0;
  while (true) {
    const { data, error } = await buildQuery(offset, offset + BATCH_SIZE - 1);
    if (error) throw error;
    const rows = (data ?? []) as T[];
    all.push(...rows);
    if (rows.length < BATCH_SIZE) break;
    offset += BATCH_SIZE;
  }
  return all;
}

/** First day of the month (1-12) and of the month after it, as stored dates. */
function monthBounds(month: number, year: number): [string, string] {
  const firstOf = (y: number, m: number) => `${y}-${String(m).padStart(2, '0')}-01`;
  const next = month === 12 ? firstOf(year + 1, 1) : firstOf(year, month + 1);
  return [firstOf(year, month), next];
}

// ── Duplicate refusal (20260922100000) ───────────────────────────────────────

/** The unique constraint that refuses the same file twice in one company. */
const FILE_HASH_CONSTRAINT = 'fahrtenbuch_imports_company_file_sha256_key';
/** The unique index that refuses the same ride twice in one company. */
const ROW_KEY_INDEX = 'fahrtenbuch_trips_company_source_row_key';

/** The company already imported this exact file. `existing` is that import. */
export class DuplicateImportFileError extends Error {
  constructor(message: string, readonly existing: FahrtenbuchImport | null) {
    super(message);
    this.name = 'DuplicateImportFileError';
  }
}

/** Links the notes that wait for these rides. The rides are already written,
 *  so nothing here may fail the import: a throw is carried as an error. */
async function linkWaitingNotes(importId: string): Promise<AutoLinkOutcome | null> {
  try {
    return readAutoLinkAnswer(await supabase.rpc('note_trip_autolink_import', { p_import_id: importId }));
  } catch (err) {
    return { error: (err as Error)?.message ?? 'unknown' };
  }
}

function isUniqueViolation(err: unknown, name: string): boolean {
  const e = err as { code?: string; message?: string; details?: string } | null;
  return e?.code === '23505' && `${e.message ?? ''} ${e.details ?? ''}`.includes(name);
}

export interface CreateImportResult {
  importId: string;
  /** Trips written. */
  inserted: number;
  /** Trips left out because the company already stores them. */
  duplicatesRefused: number;
  /** Waiting notes linked to the new rides by their order time. Absent when no
   *  note waited; `{error}` when the call failed, which never fails the import. */
  autoLink?: AutoLinkOutcome;
}

// ── Hook ──────────────────────────────────────────────────────────────────────

export function useFahrtenbuch() {
  const { user } = useAuth();
  /*
    The company the session is in (plan 3.4b), not the account's membership.
    The Fahrtenbuch screens showed nothing inside a support session for the
    same reason useDatabase's did: `AuthContext.companyId` is null for a
    platform account, so every filter and every storage path named "null".
  */
  const { effectiveCompanyId: companyId, companyScope } = useSuperAdmin();
  const { t } = useTranslation();
  // A dependency of createImport: the mode can change under the same company
  // (view → support), which does not remount the tenant shell.
  const isReadOnlyPlatformSession = companyScope.isPlatformSession && companyScope.readOnly;
  const [imports, setImports] = useState<FahrtenbuchImport[]>([]);
  const [trips, setTrips] = useState<FahrtenbuchTrip[]>([]);
  // Trip id to its live note links (geschützte Fahrten), read with the trips and
  // replaced with them, so a badge never belongs to another month's trips.
  const [protectedTrips, setProtectedTrips] = useState<ProtectedTripIndex>(new Map());
  const [loadingImports, setLoadingImports] = useState(false);
  const [loadingTrips, setLoadingTrips] = useState(false);
  // Reading every import of a company takes far longer than reading one, so an
  // older read can answer after a newer one. Only the newest may be shown.
  const latestTripsRead = useRef(0);

  const fetchImports = useCallback(async () => {
    if (!companyId) return;
    setLoadingImports(true);
    try {
      const { data, error } = await supabase
        .from('fahrtenbuch_imports')
        .select('*')
        // Ordered by the operating month the data is about, newest first — not by
        // when the pull ran. A late pull of an older month (e.g. a September
        // backfill run today) must still sort below December, never above it.
        // imported_at only breaks ties between two imports of the same month.
        .eq('company_id', companyId)
        .order('year', { ascending: false })
        .order('month', { ascending: false })
        .order('imported_at', { ascending: false });
      if (error) throw error;
      const rows = (data as FahrtenbuchImport[]) || [];
      if (import.meta.env.DEV) {
        console.log(`[FahrtenbuchImportList] fetchImports — ${rows.length} total imports:`);
        rows.forEach((r, i) => console.log(`  [${i}]`, {
          id: r.id, month: r.month, year: r.year, file_name: r.file_name,
          row_count: r.row_count, storage_path: r.storage_path, imported_at: r.imported_at,
        }));
      }
      setImports(rows);
    } finally {
      setLoadingImports(false);
    }
  }, [companyId]);

  const fetchTrips = useCallback(async (importId?: string, month?: number, year?: number) => {
    if (!companyId) return;
    const read = ++latestTripsRead.current;
    const superseded = () => read !== latestTripsRead.current;
    setLoadingTrips(true);
    try {
      const result = await fetchAllRows<FahrtenbuchTrip>((from, to) => {
        let q = supabase
          .from('fahrtenbuch_trips')
          .select('*')
          .eq('company_id', companyId)
          .order('trip_date', { ascending: true })
          .order('start_time', { ascending: true, nullsFirst: false })
          .order('id', { ascending: true })
          .range(from, to);
        if (importId) q = q.eq('import_id', importId);
        else if (month !== undefined && year !== undefined) {
          // Without the bound the month view reads the company's whole history.
          const [first, next] = monthBounds(month, year);
          q = q.gte('trip_date', first).lt('trip_date', next);
        }
        return q;
      });

      // A failed read throws like the trips' own: a screen that cannot say which
      // trips are protected must not draw the others as unprotected.
      const protectedIndex = await loadProtectedTripIndex(supabase, companyId);

      let filtered = result;
      if (!importId && month !== undefined && year !== undefined) {
        filtered = result.filter(t => {
          const d = new Date(t.trip_date);
          return d.getFullYear() === year && d.getMonth() + 1 === month;
        });
      }

      if (superseded()) return;
      setTrips(filtered);
      setProtectedTrips(protectedIndex);
    } catch (err) {
      // The screen's failure flag belongs to the read it is showing.
      if (!superseded()) throw err;
    } finally {
      if (!superseded()) setLoadingTrips(false);
    }
  }, [companyId]);

  /** The company's import of exactly this file, if it has one. */
  const findImportByFileHash = useCallback(async (fileSha256: string): Promise<FahrtenbuchImport | null> => {
    if (!companyId) return null;
    const { data, error } = await supabase
      .from('fahrtenbuch_imports')
      .select('*')
      .eq('company_id', companyId)
      .eq('file_sha256', fileSha256)
      .maybeSingle();
    if (error) throw error;
    return (data as FahrtenbuchImport | null) ?? null;
  }, [companyId]);

  /**
   * Which of these ride keys the company already stores — optionally leaving
   * out one import's rides, for the preview of an import that will replace it.
   */
  const findStoredSourceRowKeys = useCallback(async (
    keys: readonly string[],
    excludeImportId: string | null = null,
  ): Promise<Set<string>> => {
    const stored = new Set<string>();
    if (!companyId) return stored;
    // Small chunks, a few at a time: the gateway refuses a long query (postgrestLookup.ts).
    const answers = await inGroups(sourceRowKeyChunks(keys), chunk => {
      let q = supabase
        .from('fahrtenbuch_trips')
        .select('source_row_key')
        .eq('company_id', companyId)
        .in('source_row_key', chunk);
      if (excludeImportId) q = q.neq('import_id', excludeImportId);
      return q;
    });
    for (const { data, error } of answers) {
      if (error) throw error;
      for (const row of (data ?? []) as { source_row_key: string | null }[]) {
        if (row.source_row_key) stored.add(row.source_row_key);
      }
    }
    return stored;
  }, [companyId]);

  const createImport = useCallback(async (params: {
    month: number;
    year: number;
    fileName: string;
    trips: TripInsertRow[];
    /** SHA-256 of the uploaded bytes (sha256HexOfBytes). */
    fileSha256: string;
    notes?: string;
    sourceSheetName?: string;
    sourceColumns?: string[];
    xlsxBytes?: Uint8Array | null;
  }): Promise<CreateImportResult> => {
    if (!companyId || !user) throw new Error('Not authenticated');

    // XLSX bytes are mandatory — no import without the original file in storage
    if (!params.xlsxBytes || params.xlsxBytes.length === 0) {
      throw new Error(t('imp.blockedFileUnreadable'));
    }

    // The same file once per company. Asked before the upload so a refused file
    // leaves nothing behind; the unique constraint is the wall for a race.
    const existing = await findImportByFileHash(params.fileSha256);
    if (existing) {
      throw new DuplicateImportFileError(t('imp.duplicateFile.title'), existing);
    }

    // The same ride once per company: drop the rows another import already
    // holds. Asked again here, after a replaced import was deleted, so the
    // preview's count is not trusted blindly; the unique index is the wall.
    const storedKeys = await findStoredSourceRowKeys(
      params.trips.flatMap(r => (r.source_row_key ? [r.source_row_key] : [])),
    );
    const trips = params.trips.filter(r => !r.source_row_key || !storedKeys.has(r.source_row_key));
    const duplicatesRefused = params.trips.length - trips.length;
    if (trips.length === 0) {
      throw new Error(t('imp.error.allDuplicates'));
    }

    const ext = params.fileName.toLowerCase().endsWith('.xlsx') ? '' : '.xlsx';
    const safeName = params.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const storagePath = `${companyId}/${Date.now()}_${safeName}${ext}`;

    if (import.meta.env.DEV) {
      console.log('[FahrtenbuchImportStorage] Starting import:', {
        fileName: params.fileName, month: params.month, year: params.year,
        companyId, xlsxBytesLength: params.xlsxBytes.length,
        bucket: 'fahrtenbuch-files', targetStoragePath: storagePath,
      });
    }

    const { error: uploadErr } = await supabase.storage
      .from('fahrtenbuch-files')
      .upload(storagePath, params.xlsxBytes, {
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        upsert: false,
      });

    if (uploadErr) {
      if (import.meta.env.DEV) {
        console.error('[FahrtenbuchImportStorage] Storage upload FAILED:', uploadErr.message);
      }
      /*
        Since 20260920100000 a support session uploads into the opened
        company's folder like a member does, and a read-only (`view`) context
        is refused — by the bucket policy, before the import row below is ever
        attempted. That refusal is a rule, not a storage fault, so it gets the
        sentence that names it instead of the configuration hint below.
      */
      if (isReadOnlyPlatformSession) {
        throw new Error(t('support.storage.readOnly'));
      }
      throw new Error(t('imp.blockedFileNotStored', { message: uploadErr.message }));
    }

    if (import.meta.env.DEV) {
      console.log('[FahrtenbuchImportStorage] Storage upload SUCCESS, path:', storagePath);
    }

    const { data: importRow, error: importErr } = await supabase
      .from('fahrtenbuch_imports')
      .insert({
        company_id: companyId,
        month: params.month,
        year: params.year,
        file_name: params.fileName,
        imported_by: user.id,
        status: 'confirmed',
        row_count: trips.length,
        notes: params.notes || null,
        source_sheet_name: params.sourceSheetName || null,
        source_columns_json: params.sourceColumns || null,
        storage_path: storagePath,
        file_sha256: params.fileSha256,
      })
      .select('id, storage_path, imported_at')
      .single();

    if (importErr) {
      // Best-effort cleanup of uploaded file
      await supabase.storage.from('fahrtenbuch-files').remove([storagePath]);
      if (isUniqueViolation(importErr, FILE_HASH_CONSTRAINT)) {
        // Another tab or colleague imported the same file since the check above.
        throw new DuplicateImportFileError(
          t('imp.duplicateFile.title'),
          await findImportByFileHash(params.fileSha256).catch(() => null),
        );
      }
      throw importErr;
    }

    const importId = importRow.id as string;

    // Verify storage_path was persisted
    if (!importRow.storage_path) {
      await supabase.storage.from('fahrtenbuch-files').remove([storagePath]);
      // Rollback: the throw below happens either way. A refused delete (the
      // import's DELETE is admin-only) leaves a row with no file, so say so.
      const rollback = await deleteChecked(supabase, 'fahrtenbuch_imports', q => q.eq('id', importId)).catch(() => 'refused');
      if (rollback === 'refused') console.error('[FahrtenbuchImport] rollback refused, import row left without file:', importId);
      throw new Error(t('imp.blockedFileMissing'));
    }

    if (import.meta.env.DEV) {
      console.log('[FahrtenbuchImportStorage] Import row created:', {
        id: importId, storage_path: importRow.storage_path, imported_at: importRow.imported_at,
      });
    }

    // Trips go in batches because PostgREST caps a request, but the import row
    // already claims row_count = trips.length. A batch failing partway
    // therefore used to leave a 'confirmed' import whose row_count lied about
    // how many trips exist — and planning would then run against a silently
    // truncated month.
    //
    // There is no client-side transaction across requests, so on failure we
    // unwind: delete the trips written so far, the import row, and the uploaded
    // file, restoring the state from before the import was attempted.
    const batchSize = 200;
    let insertedBatches = 0;
    try {
      for (let i = 0; i < trips.length; i += batchSize) {
        const batch = trips.slice(i, i + batchSize).map(t => ({
          ...t,
          import_id: importId,
          company_id: companyId,
        }));
        const { error: tripErr } = await supabase
          .from('fahrtenbuch_trips')
          .insert(batch);
        if (tripErr) throw tripErr;
        insertedBatches++;
      }
    } catch (tripErr) {
      const written = insertedBatches * batchSize;
      // Best effort — if any of this also fails, the throw below still tells the
      // user the import did not succeed.
      //
      // But "best effort" has to be measured, not assumed. Both DELETE policies
      // ask is_company_admin() (20260923130000), and a row a policy hides is
      // simply not in the statement's scope: PostgREST answers 200 with no error
      // and nothing deleted. Without `.select('id')` this unwind looked like it
      // had succeeded for an editor who is not an administrator, the message
      // below claimed the import was taken back in full, and the import row —
      // with its file_sha256 — stayed on record, so findImportByFileHash refused
      // the same file for ever.
      //
      // The import row is what to judge by: fahrtenbuch_trips.import_id is
      // ON DELETE CASCADE (20260605082340), so a deleted import row takes its
      // trips with it whatever the first statement removed.
      await supabase.from('fahrtenbuch_trips').delete().eq('import_id', importId).select('id');
      const { data: removedImport, error: unwindErr } = await supabase
        .from('fahrtenbuch_imports')
        .delete()
        .eq('id', importId)
        .select('id');
      const unwound = !unwindErr && (removedImport?.length ?? 0) > 0;
      // The uploaded file goes only when the row that points at it went. Removing
      // it while the row survives destroys the only copy of the source and leaves
      // storage_path dangling.
      if (unwound) {
        await supabase.storage.from('fahrtenbuch-files').remove([storagePath]);
      }
      await fetchImports();
      // A pulled day refuses an upload with this hint (a BEFORE INSERT trigger on the trips).
      const cause = (tripErr as { hint?: string } | null)?.hint === 'day_pulled'
        ? t('imp.error.dayPulled')
        : (tripErr as { message?: string } | null)?.message ?? t('imp.error.unknown');
      if (!unwound) {
        // Nothing here may be more than is known. An error names itself; nothing
        // deleted and nothing refused out loud is the policy, since the row was
        // written a moment ago and certainly exists. Then: the import failed, the
        // rows are still there, and the file cannot be read in again until the
        // import is deleted — which only an administrator can do. Neither
        // imp.rolledBack nor imp.error.rowRace may be used here, because both of
        // them state that the import was taken back in full.
        const refusal = unwindErr?.message ?? t('common.noPermission');
        throw new Error(
          `${t('imp.toast.failedTitle')}: ${cause} — ${refusal}. ${t('imp.duplicateFile.hint')}`,
        );
      }
      if (isUniqueViolation(tripErr, ROW_KEY_INDEX)) {
        throw new Error(t('imp.error.rowRace'));
      }
      throw new Error(
        t('imp.rolledBack', { written, total: trips.length, cause }),
      );
    }

    await fetchImports();
    const autoLink = await linkWaitingNotes(importId);
    return { importId, inserted: trips.length, duplicatesRefused, ...(autoLink ? { autoLink } : {}) };
  }, [companyId, user, fetchImports, findImportByFileHash, findStoredSourceRowKeys, isReadOnlyPlatformSession, t]);

  const deleteImport = useCallback(async (importId: string) => {
    if (!companyId) return;

    // Deleting the runs directly cascades away planning_finalizations,
    // monthly_planning_manual_exceptions and planning_run_adjustments. Route each
    // one through the RPC, which archives a run that still has trips attached
    // instead of destroying its record.
    const { data: runs, error: runsErr } = await supabase
      .from('company_planning_runs')
      .select('id')
      .eq('import_id', importId)
      .eq('company_id', companyId);
    if (runsErr) throw runsErr;

    for (const run of runs ?? []) {
      const { error: rpcErr } = await supabase.rpc('delete_or_archive_monthly_planning_run', {
        p_run_id: run.id,
      });
      if (rpcErr) throw rpcErr;
    }

    // A BEFORE DELETE trigger refuses this when a finalization exists for the
    // month, so the German message it raises reaches the user as-is.
    //
    // A policy refusal is silent, though: fahrtenbuch_imports_delete asks
    // is_company_admin() (20260923130000), so for an editor who is not an
    // administrator the row is not in the statement's scope at all — 200, no
    // error, nothing deleted. Without `.select('id')` this function resolved as
    // if it had deleted the import, the replace flow reported success and went on
    // to write the new one, and the old row (with its file_sha256 and its trips)
    // stayed.
    const { data: removedImport, error } = await supabase
      .from('fahrtenbuch_imports')
      .delete()
      .eq('id', importId)
      .eq('company_id', companyId)
      .select('id');
    if (error) {
      // A protected trip in the import (import_has_protected_trips) is refused
      // by the database; say which note links to remove first, in words.
      const key = protectedTripHintKey((error as { hint?: string | null }).hint);
      throw key ? new Error(t(key)) : error;
    }

    if ((removedImport?.length ?? 0) === 0) {
      // Nothing was removed and nothing was refused out loud. Either the import
      // is already gone (another tab, a colleague) or this account may not delete
      // it — ask, rather than report a refusal that may not be one.
      const { data: stillThere, error: probeErr } = await supabase
        .from('fahrtenbuch_imports')
        .select('id')
        .eq('id', importId)
        .eq('company_id', companyId)
        .maybeSingle();
      // A failed probe is not a deletion either: report it rather than fall
      // through into the silence this whole branch exists to end.
      if (probeErr) throw probeErr;
      if (stillThere) throw new Error(t('common.noPermission'));
    }

    await fetchImports();
    setTrips(prev => prev.filter(t => t.import_id !== importId));
  }, [companyId, fetchImports, t]);

  /*
    ── The remembered column mapping (20261023210000) ─────────────────────────

    Two calls, both scoped to `companyId` like every other read here, and
    neither of them on the import's write path: the wizard asks on entering its
    mapping step and writes when the operator leaves it.
  */

  /**
   * The mapping remembered for this company, for this file's shape if there is
   * one and otherwise the most recently confirmed one of any shape.
   *
   * Two queries rather than one ordered by `source_shape_key = key`: PostgREST
   * cannot express that order, and both reads are a single row.
   *
   * The second tier exists because a company's formats drift rather than being
   * replaced — measured on staging, one company holds an 11-column shape whose
   * headers are a strict subset of its 18-column one — and it is only safe
   * because `applyRememberedMapping` checks every remembered header against
   * the file actually uploaded. `match` says which tier answered so the wizard
   * can say so too; a proposal from another shape is never presented as this
   * file's own.
   */
  const findColumnMapping = useCallback(async (
    sourceShapeKey: string,
  ): Promise<ColumnMappingLookup> => {
    if (!companyId) return { mapping: null, match: 'none' };
    const columns = 'id, source_shape_key, source_headers, field_map, updated_at';

    const exact = await supabase
      .from('import_column_mappings')
      .select(columns)
      .eq('company_id', companyId)
      .eq('source_shape_key', sourceShapeKey)
      .maybeSingle();
    if (exact.error) throw exact.error;
    if (exact.data) return { mapping: asStoredMapping(exact.data), match: 'exact' };

    const recent = await supabase
      .from('import_column_mappings')
      .select(columns)
      .eq('company_id', companyId)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (recent.error) throw recent.error;
    if (recent.data) return { mapping: asStoredMapping(recent.data), match: 'other_shape' };

    return { mapping: null, match: 'none' };
  }, [companyId]);

  /**
   * Remember the mapping the operator just confirmed, for this file's shape.
   *
   * An upsert on `(company_id, source_shape_key)`, which is the key: a second
   * import of the same shape re-stamps one row rather than adding another.
   *
   * It answers false instead of raising, for every reason a caller would have
   * to swallow anyway — there is no company, the session is a platform
   * read-only one (the `refuse_read_only_context_write` trigger would raise
   * P0001), the role does not hold `can_edit` on Dokumente (RLS raises 42501),
   * or the guard refused the payload. A remembered mapping is a convenience and
   * must never be able to stop an import: the caller reports that nothing was
   * remembered and goes on.
   */
  const rememberColumnMapping = useCallback(async (params: {
    sourceShapeKey: string;
    sourceHeaders: string[];
    fieldMap: Record<string, string>;
  }): Promise<boolean> => {
    if (!companyId || isReadOnlyPlatformSession) return false;
    const { error } = await supabase
      .from('import_column_mappings')
      .upsert({
        company_id: companyId,
        source_shape_key: params.sourceShapeKey,
        source_headers: params.sourceHeaders,
        field_map: params.fieldMap,
      }, { onConflict: 'company_id,source_shape_key' });
    if (error) {
      if (import.meta.env.DEV) {
        console.warn('[Fahrtenbuch] the column mapping was not remembered:', error.message);
      }
      return false;
    }
    return true;
  }, [companyId, isReadOnlyPlatformSession]);

  return {
    imports,
    trips,
    protectedTrips,
    loadingImports,
    loadingTrips,
    fetchImports,
    fetchTrips,
    findImportByFileHash,
    findStoredSourceRowKeys,
    createImport,
    deleteImport,
    findColumnMapping,
    rememberColumnMapping,
  };
}
