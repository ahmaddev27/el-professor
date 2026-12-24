/**
 * The reads of `public.partner_trip_exports`. A member reads their company's
 * rows (the table's one SELECT policy); nothing in the browser writes it.
 * Both functions throw, so a screen never takes a failed read for "no exports".
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllPaginated } from '../utils/fetchAllPaginated';
import { fetchNoteTripProposals, type ProposalsResult } from './noteTripsClient';
import {
  NOT_WRITTEN_OUTCOMES, countNotWritten, offeredForLinking,
  type NotWrittenCount, type TripExportMarks, type TripExportState,
} from '../utils/tripExports';

const ID_CHUNK = 100;

interface TripUuidRow { id: string; uber_trip_uuid?: string | null }
interface ExportRow { uber_trip_uuid: string; state: TripExportState }

async function readChunked<T>(
  ids: readonly string[],
  read: (chunk: string[]) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await read(ids.slice(i, i + ID_CHUNK));
    if (error) throw error;
    rows.push(...((data ?? []) as T[]));
  }
  return rows;
}

/**
 * The export state of each of the given trips. Matched by the Uber trip id, not
 * by the record's `trip_id`, which stays empty for a trip that was already there
 * when the export was withdrawn unprocessed.
 */
export async function loadTripExportMarks(
  client: SupabaseClient,
  companyId: string,
  tripIds: readonly string[],
): Promise<TripExportMarks> {
  const trips = await readChunked<TripUuidRow>([...new Set(tripIds)], chunk => client
    .from('fahrtenbuch_trips').select('id, uber_trip_uuid')
    .eq('company_id', companyId).in('id', chunk));
  const pulled = trips.filter((trip): trip is TripUuidRow & { uber_trip_uuid: string } => !!trip.uber_trip_uuid);
  const exports = await readChunked<ExportRow>(pulled.map(trip => trip.uber_trip_uuid), chunk => client
    .from('partner_trip_exports').select('uber_trip_uuid, state')
    .eq('company_id', companyId).in('uber_trip_uuid', chunk));
  const byUuid = new Map(exports.map(row => [row.uber_trip_uuid, row.state]));
  const marks = new Map<string, TripExportState>();
  for (const trip of pulled) {
    const state = byUuid.get(trip.uber_trip_uuid);
    if (state) marks.set(trip.id, state);
  }
  return marks;
}

/**
 * The database's proposals without the withdrawn exports, each marked with its
 * state. A failed export read fails the whole answer: a withdrawn trip must not
 * be offered because nobody could tell.
 */
export async function fetchOfferedProposals(
  client: SupabaseClient,
  companyId: string,
  noteIds: readonly string[],
): Promise<ProposalsResult> {
  const result = await fetchNoteTripProposals(client, noteIds);
  if (!result.ok) return result;
  try {
    const marks = await loadTripExportMarks(client, companyId, result.rows.map(row => row.trip_id));
    const rows = offeredForLinking(result.rows, row => row.trip_id, marks)
      .map(row => ({ ...row, reidey_export: marks.get(row.trip_id) }));
    return { ok: true, rows };
  } catch (error) {
    return { ok: false, error: error as { message: string } };
  }
}

/** Exported trips that are not in the Fahrtenbuch, counted by reason. */
export async function loadNotWrittenExports(
  client: SupabaseClient,
  companyId: string,
): Promise<NotWrittenCount[]> {
  const rows = await fetchAllPaginated<{ outcome: string | null }>(
    (from, to) => client
      .from('partner_trip_exports').select('id, outcome')
      .eq('company_id', companyId)
      .eq('state', 'exported')
      .in('outcome', [...NOT_WRITTEN_OUTCOMES])
      .order('id', { ascending: true })
      .range(from, to) as unknown as PromiseLike<{ data: { outcome: string | null }[] | null; error: { message: string } | null }>,
  );
  return countNotWritten(rows);
}
