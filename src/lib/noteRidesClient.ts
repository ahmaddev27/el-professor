/**
 * The reads and writes of a note's typed rides (`public.driver_note_rides`).
 * The table's policies and guard trigger are the boundary; these functions only
 * issue the statements and throw the database's error untouched.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllPaginated } from '../utils/fetchAllPaginated';
import { deleteChecked, type WriteOutcome } from './writeOutcome';
import type { NoteRideRow } from '../utils/noteRideInput';

export interface NoteRide extends NoteRideRow {
  id: string;
  note_id: string;
}

type PageResult<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

const COLUMNS = 'id, note_id, from_address, to_address, km, start_at, end_at';

/** The rides of one note, earliest first. */
export function loadNoteRides(client: SupabaseClient, companyId: string, noteId: string): Promise<NoteRide[]> {
  return fetchAllPaginated<NoteRide>(
    (from, to) => client
      .from('driver_note_rides')
      .select(COLUMNS)
      .eq('company_id', companyId)
      .eq('note_id', noteId)
      .order('start_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, to) as unknown as PageResult<NoteRide>,
    { label: 'driver_note_rides' },
  );
}

/** How many rides each note of the company holds: one paged read for the page, never one per row. */
export async function loadNoteRideCounts(client: SupabaseClient, companyId: string): Promise<Map<string, number>> {
  const rows = await fetchAllPaginated<{ id: string; note_id: string }>(
    (from, to) => client
      .from('driver_note_rides')
      .select('id, note_id')
      .eq('company_id', companyId)
      .order('id', { ascending: true })
      .range(from, to) as unknown as PageResult<{ id: string; note_id: string }>,
    { label: 'driver_note_rides' },
  );
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.note_id, (counts.get(row.note_id) ?? 0) + 1);
  return counts;
}

export async function insertNoteRide(
  client: SupabaseClient, companyId: string, noteId: string, row: NoteRideRow,
): Promise<void> {
  const { error } = await client.from('driver_note_rides').insert({ ...row, company_id: companyId, note_id: noteId });
  if (error) throw error;
}

/** Through `deleteChecked`: a policy refusal is a 200 with zero rows. */
export function deleteNoteRide(client: SupabaseClient, companyId: string, rideId: string): Promise<WriteOutcome> {
  return deleteChecked(client, 'driver_note_rides', q => q.eq('id', rideId).eq('company_id', companyId));
}
