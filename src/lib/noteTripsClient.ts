/**
 * The reads and writes of the "Fahrten zur Notiz" dialog (protected trips).
 *
 * The database is the boundary: the link table's policies, the INSERT trigger
 * and the removal-only UPDATE trigger decide. These functions only issue the
 * statements, and throw the database's error object untouched so the screen
 * can map its HINT with `protectedTripErrorText`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllPaginated } from '../utils/fetchAllPaginated';
import { updateChecked, type WriteOutcome } from './writeOutcome';
import {
  driverTripsOrExpression,
  type NewLinkRow,
  type NoteTripListFields,
  type TripWindow,
} from '../utils/noteTripWindow';

const TRIP_COLUMNS = [
  'id', 'trip_date', 'start_time', 'end_time', 'car_identifier', 'route_start', 'route_end',
  'original_driver_id', 'original_driver_name', 'assigned_driver_id', 'assigned_driver_name',
  'is_canceled', 'is_simulated', 'assignment_planning_run_id',
].join(', ');

const ID_CHUNK = 100;

type PageResult<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

/** The driver's trips inside the window, in a stable order, in pages of 1000. */
async function tripsInWindow(
  client: SupabaseClient,
  companyId: string,
  driver: { id: string; name: string | null },
  window: TripWindow,
  label: string,
): Promise<NoteTripListFields[]> {
  return fetchAllPaginated<NoteTripListFields>(
    (from, to) => client
      .from('fahrtenbuch_trips')
      .select(TRIP_COLUMNS)
      .eq('company_id', companyId)
      .gte('trip_date', window.from)
      .lte('trip_date', window.to)
      .or(driverTripsOrExpression(driver.id, driver.name))
      .order('trip_date', { ascending: true })
      .order('start_time', { ascending: true, nullsFirst: false })
      .order('id', { ascending: true })
      .range(from, to) as unknown as PageResult<NoteTripListFields>,
    { label },
  );
}

/** Trips the note already links to, wherever they lie (the window is only a convenience). */
async function tripsByIds(
  client: SupabaseClient,
  companyId: string,
  ids: readonly string[],
  label: string,
): Promise<NoteTripListFields[]> {
  const out: NoteTripListFields[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK);
    out.push(...await fetchAllPaginated<NoteTripListFields>(
      (from, to) => client
        .from('fahrtenbuch_trips')
        .select(TRIP_COLUMNS)
        .eq('company_id', companyId)
        .in('id', chunk)
        .order('id', { ascending: true })
        .range(from, to) as unknown as PageResult<NoteTripListFields>,
      { label },
    ));
  }
  return out;
}

export interface LoadNoteTripsParams {
  companyId: string;
  driver: { id: string; name: string | null };
  window: TripWindow | null;
  /** Trips the note already links to; they are listed even outside the window. */
  linkedTripIds: readonly string[];
  label: string;
}

/** The window's trips plus the already linked ones, de-duplicated, in date and time order. */
export async function loadNoteTrips(client: SupabaseClient, p: LoadNoteTripsParams): Promise<NoteTripListFields[]> {
  const inWindow = p.window ? await tripsInWindow(client, p.companyId, p.driver, p.window, p.label) : [];
  const have = new Set(inWindow.map(trip => trip.id));
  const missing = p.linkedTripIds.filter(id => !have.has(id));
  const extra = missing.length ? await tripsByIds(client, p.companyId, missing, p.label) : [];
  return [...inWindow, ...extra].sort((a, b) =>
    a.trip_date.localeCompare(b.trip_date)
    || (a.start_time ?? '99').localeCompare(b.start_time ?? '99')
    || a.id.localeCompare(b.id));
}

/** One INSERT for every ticked trip: all links are made or none. */
export async function insertNoteTripLinks(client: SupabaseClient, rows: readonly NewLinkRow[]): Promise<void> {
  if (rows.length === 0) return;
  const { error } = await client.from('driver_note_trips').insert([...rows]);
  if (error) throw error;
}

/**
 * Removes one link: a soft write of `removed_at` and `removed_reason` (the
 * trigger stamps the time and the account). Through `updateChecked`, because a
 * policy refusal is a 200 with zero rows.
 */
export function removeNoteTripLink(
  client: SupabaseClient,
  companyId: string,
  linkId: string,
  reason: string,
): Promise<WriteOutcome> {
  return updateChecked(
    client,
    'driver_note_trips',
    { removed_at: new Date().toISOString(), removed_reason: reason },
    q => q.eq('id', linkId).eq('company_id', companyId).is('removed_at', null),
  );
}
