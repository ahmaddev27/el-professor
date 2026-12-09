import type { supabase } from '../../lib/supabase';
import { fetchAllPaginated } from '../fetchAllPaginated';
import type { NoteRide } from './noteRides';
import { realTripReadWindow } from './realTripsLoader';

/**
 * The reads behind a month's typed rides: `driver_note_rides` joined to the
 * note that gives each its driver and vehicle. Read-only, paged, through the
 * caller's client. A ride on a note a reviewer rejected is left out, the way a
 * rejected note stops blocking a driver. A failed read is reported and never
 * read as "no rides": a month built without a ride the office typed looks
 * exactly like one that had none.
 */

interface NoteRideRow {
  id: string;
  note_id: string;
  from_address: string;
  to_address: string;
  km: number | string;
  start_at: string;
  end_at: string;
  driver_notes: { driver_id: string | null; car_id: string | null; verification_status: string | null }
    | { driver_id: string | null; car_id: string | null; verification_status: string | null }[]
    | null;
}

export type NoteRidesLoaderClient = Pick<typeof supabase, 'from'>;

export interface NoteRidesRead {
  rides: NoteRide[];
  /** German sentences, one per ride the read could not use; a failed read is one entry and no rides. */
  problems: string[];
}

type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

const COLUMNS = 'id, note_id, from_address, to_address, km, start_at, end_at, driver_notes!inner(driver_id, car_id, verification_status)';

function toRide(row: NoteRideRow): NoteRide | string {
  const note = Array.isArray(row.driver_notes) ? row.driver_notes[0] : row.driver_notes;
  const startMs = Date.parse(row.start_at);
  const endMs = Date.parse(row.end_at);
  const km = Number(row.km);
  if (!note?.driver_id) return `Fahrt laut Notiz ${row.id}: die Notiz nennt keinen Fahrer`;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(km)) return `Fahrt laut Notiz ${row.id}: Zeit oder Kilometer nicht lesbar`;
  return {
    id: row.id, noteId: row.note_id, driverId: note.driver_id, carId: note.car_id ?? null,
    fromAddress: row.from_address, toAddress: row.to_address, km, startMs, endMs,
  };
}

export async function loadNoteRides(companyId: string, year: number, month: number, client: NoteRidesLoaderClient): Promise<NoteRidesRead> {
  const span = realTripReadWindow(year, month);
  try {
    const rows = await fetchAllPaginated<NoteRideRow>((from, to) =>
      client.from('driver_note_rides').select(COLUMNS)
        .eq('company_id', companyId)
        .gte('start_at', `${span.from}T00:00:00Z`).lte('start_at', `${span.to}T23:59:59Z`)
        .order('id').range(from, to) as unknown as Page<NoteRideRow>);
    const rides: NoteRide[] = [];
    const problems: string[] = [];
    for (const row of rows) {
      const note = Array.isArray(row.driver_notes) ? row.driver_notes[0] : row.driver_notes;
      if (note?.verification_status === 'rejected') continue;
      const ride = toRide(row);
      if (typeof ride === 'string') problems.push(ride); else rides.push(ride);
    }
    return { rides, problems };
  } catch (err) {
    return { rides: [], problems: [`Fahrten laut Notiz konnten nicht gelesen werden: ${err instanceof Error ? err.message : String(err)}`] };
  }
}
