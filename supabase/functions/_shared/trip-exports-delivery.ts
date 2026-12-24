/**
 * The `trip_exports` job, the Deno half (the pure half is
 * `trip-exports-core.ts`; this file has no test of its own, like
 * `uber-pull-delivery.ts`).
 *
 * One run: the companies of `uber_pull_daily_candidates`, each read from its
 * cursor with its sealed Reidey token and applied through
 * `partner_trip_exports_apply`. The run stops at the budget or when Reidey is
 * down; the next tick goes on from the cursors.
 *
 * The report is counts and codes only: never a name, address or trip uuid. The
 * token is never logged.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { logFailure } from './otp-core.ts';
import {
  CALL_TIMEOUT_MS, MAX_PAGES, PAGE_SIZE, loadCandidates, openToken, partnerContextOf,
  type PartnerContext,
} from './uber-pull-delivery.ts';
import { getWithinTimeout, mayReachNextCompany } from './uber-trips-core.ts';
import {
  feedUrl, orderByStaleness, readApplyAnswer, readFeedAnswer, syncCompany,
  type CompanyResult, type FeedCursor, type FeedError, type FeedPorts,
} from './trip-exports-core.ts';

const FN = 'notify-expiries';
const LOG_CONTEXT = { purpose: 'trip_exports' };
const PARTNER = 'reidey';
const ID_CHUNK = 100;

export type TripExportsRunMode = 'dry_run' | 'send';

export interface TripExportsRunItem extends CompanyResult {
  company_id: string;
}

export interface TripExportsRunReport {
  mode: TripExportsRunMode;
  companies_scanned: number;
  companies_read: number;
  failed: number;
  /** Companies the run did not reach (budget or Reidey unavailable). */
  deferred: number;
  entries: number;
  /** Outcome code to count of rows, over every company. */
  outcomes: Record<string, number>;
  items: TripExportsRunItem[];
}

export async function runTripExportsJob(
  admin: SupabaseClient, mode: TripExportsRunMode,
): Promise<TripExportsRunReport> {
  const startedAt = Date.now();
  const report: TripExportsRunReport = {
    mode, companies_scanned: 0, companies_read: 0, failed: 0, deferred: 0,
    entries: 0, outcomes: {}, items: [],
  };
  const companies = await listCompanies(admin);
  report.companies_scanned = companies.length;
  if (mode === 'dry_run') return report;

  const ctx = partnerContextOf(admin);
  let unavailable = 0;
  for (let i = 0; i < companies.length; i++) {
    const mayContinue = () => mayReachNextCompany(startedAt, Date.now(), unavailable);
    if (!mayContinue()) {
      report.deferred = companies.length - i;
      break;
    }
    const companyId = companies[i];
    try {
      const result = await runCompany(ctx, companyId, mayContinue);
      if (result.stopped === 'partner_unavailable') unavailable += 1;
      addResult(report, companyId, result);
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'company', { ...LOG_CONTEXT, company_id: companyId }, err);
    }
  }
  return report;
}

function addResult(report: TripExportsRunReport, companyId: string, result: CompanyResult): void {
  report.companies_read += 1;
  report.entries += result.entries;
  for (const [key, n] of Object.entries(result.outcomes)) report.outcomes[key] = (report.outcomes[key] ?? 0) + n;
  report.items.push({ company_id: companyId, ...result });
}

async function listCompanies(admin: SupabaseClient): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await loadCandidates(admin, after);
    if (rows.length === 0) break;
    after = rows[rows.length - 1].company_id;
    for (const row of rows) ids.push(row.company_id);
    if (rows.length < PAGE_SIZE) break;
  }
  return orderByStaleness(ids, await loadLastOk(admin, ids));
}

/** Read in chunks: one answer is capped at 1000 rows and the filter travels in the URL. */
async function loadLastOk(admin: SupabaseClient, ids: string[]): Promise<Map<string, string | null>> {
  const lastOk = new Map<string, string | null>();
  for (let from = 0; from < ids.length; from += ID_CHUNK) {
    const { data, error } = await admin.from('partner_trip_export_cursors')
      .select('company_id, last_ok_at').in('company_id', ids.slice(from, from + ID_CHUNK));
    if (error) throw error;
    for (const row of data ?? []) lastOk.set(row.company_id, row.last_ok_at);
  }
  return lastOk;
}

async function runCompany(
  ctx: PartnerContext, companyId: string, mayContinue: () => boolean,
): Promise<CompanyResult> {
  const token = await openToken(ctx, companyId);
  if (token.value === null) {
    const problem = token.problem ?? 'failed';
    // Our own fault (no key, RPC or cipher error): thrown so the run counts and logs it.
    if (problem === 'failed') throw new Error('the partner token could not be opened');
    await recordError(ctx.admin, companyId, problem);
    return { pages: 0, entries: 0, outcomes: {}, stopped: problem };
  }
  const cursor = await loadCursor(ctx.admin, companyId);
  return syncCompany(portsOf(ctx, companyId, token.value, mayContinue), cursor);
}

async function loadCursor(admin: SupabaseClient, companyId: string): Promise<FeedCursor> {
  const { data, error } = await admin.from('partner_trip_export_cursors')
    .select('ledger_uuid, last_seq').eq('company_id', companyId).maybeSingle();
  if (error) throw error;
  return { ledgerUuid: data?.ledger_uuid ?? null, lastSeq: Number(data?.last_seq ?? 0) };
}

async function recordError(admin: SupabaseClient, companyId: string, code: FeedError): Promise<void> {
  const { error } = await admin.rpc('partner_trip_exports_fetch_failed', {
    p_company_id: companyId, p_error: code,
  });
  if (error) logFailure(FN, 'record_error', { ...LOG_CONTEXT, company_id: companyId }, error);
}

function portsOf(
  ctx: PartnerContext, companyId: string, token: string, mayContinue: () => boolean,
): FeedPorts {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  return {
    mayContinue,
    async fetchPage(after) {
      const url = feedUrl(ctx.endpointOrigin, after);
      return readFeedAnswer(await getWithinTimeout(url, { headers }, CALL_TIMEOUT_MS), after);
    },
    async apply(ledgerUuid, after, entries) {
      const { data, error } = await ctx.admin.rpc('partner_trip_exports_apply', {
        p_company_id: companyId, p_ledger_uuid: ledgerUuid, p_after: after, p_entries: entries,
      });
      if (!error) return readApplyAnswer(data);
      logFailure(FN, 'apply', { ...LOG_CONTEXT, company_id: companyId }, error);
      return { kind: 'failed' };
    },
    async recordError(code) {
      await recordError(ctx.admin, companyId, code);
      // Only a 401 marks the stored token; a 403 is an allow-list, not the token.
      if (code !== 'token_rejected') return;
      const { error } = await ctx.admin.rpc('partner_pull_record', {
        p_company_id: companyId, p_partner: PARTNER, p_error: 'token_rejected',
      });
      if (error) logFailure(FN, 'record', { ...LOG_CONTEXT, company_id: companyId }, error);
    },
  };
}
