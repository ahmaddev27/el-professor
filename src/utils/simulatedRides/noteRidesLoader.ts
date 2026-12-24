import type { supabase } from '../../lib/supabase';
import { fetchAllPaginated } from '../fetchAllPaginated';
import type { NoteRide } from './noteRides';
import { calendarDaysOfMonth, operatingDayStartIn, type DayRange } from './period';
import { resolveSettings, type SimulationTenantSettings } from './tenantSettings';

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

/** A German sentence beside its dictionary key (the engine-message pattern), so the screen can say it in the UI language. */
export interface NoteRideReadProblem {
  text: string;
  key: string;
  vars: Record<string, string | number>;
}

export interface NoteRidesRead {
  rides: NoteRide[];
  /** One per ride the read could not use; a failed read is one entry and no rides. */
  problems: NoteRideReadProblem[];
}

const problem = (key: string, text: string, vars: Record<string, string | number> = {}): NoteRideReadProblem => ({ key: `engine.noteRides.problem.${key}`, text, vars });

/**
 * Exactly the operating-day span of the month, or of the chosen days of it
 * (24.12.2026), as instants: the first day at the
 * operating-day start hour (read from the settings, as the generator reads it)
 * up to, and not including, the day after the last day at that hour. A ride
 * typed for 1 March at 03:59 belongs to February's last operating day and a
 * ride at 04:00 to March's first, so neither month reads the other's rides.
 */
export function noteRideReadWindow(
  year: number, month: number, overrides?: Partial<SimulationTenantSettings>, range?: DayRange,
): { from: string; to: string } | null {
  const resolved = resolveSettings(overrides);
  if (!resolved.ok) return null;
  const { timeZone, operatingDayStartHour } = resolved.settings;
  const days = calendarDaysOfMonth(year, month);
  const lastDay = range?.to ?? days[days.length - 1];
  const afterLast = new Date(Date.parse(`${lastDay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const from = operatingDayStartIn(range?.from ?? days[0], timeZone, operatingDayStartHour);
  const to = operatingDayStartIn(afterLast, timeZone, operatingDayStartHour);
  if (from.kind !== 'ok' || to.kind !== 'ok') return null;
  return { from: new Date(from.ms).toISOString(), to: new Date(to.ms).toISOString() };
}

type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

const COLUMNS = 'id, note_id, from_address, to_address, km, start_at, end_at, driver_notes!inner(driver_id, car_id, verification_status)';

function toRide(row: NoteRideRow): NoteRide | NoteRideReadProblem {
  const note = Array.isArray(row.driver_notes) ? row.driver_notes[0] : row.driver_notes;
  const startMs = Date.parse(row.start_at);
  const endMs = Date.parse(row.end_at);
  const km = Number(row.km);
  if (!note?.driver_id) return problem('noDriver', `Fahrt laut Notiz ${row.id}: die Notiz nennt keinen Fahrer`, { id: row.id });
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || !Number.isFinite(km)) {
    return problem('unreadable', `Fahrt laut Notiz ${row.id}: Zeit oder Kilometer nicht lesbar`, { id: row.id });
  }
  return {
    id: row.id, noteId: row.note_id, driverId: note.driver_id, carId: note.car_id ?? null,
    fromAddress: row.from_address, toAddress: row.to_address, km, startMs, endMs,
  };
}

export async function loadNoteRides(
  companyId: string, year: number, month: number, client: NoteRidesLoaderClient, settings?: Partial<SimulationTenantSettings>,
  range?: DayRange,
): Promise<NoteRidesRead> {
  const span = noteRideReadWindow(year, month, settings, range);
  if (!span) return { rides: [], problems: [problem('window', 'Fahrten laut Notiz konnten nicht gelesen werden: der Betriebstag hat keine lesbare Startzeit')] };
  try {
    const rows = await fetchAllPaginated<NoteRideRow>((from, to) =>
      client.from('driver_note_rides').select(COLUMNS)
        .eq('company_id', companyId)
        .gte('start_at', span.from).lt('start_at', span.to)
        .order('id').range(from, to) as unknown as Page<NoteRideRow>);
    const rides: NoteRide[] = [];
    const problems: NoteRideReadProblem[] = [];
    for (const row of rows) {
      const note = Array.isArray(row.driver_notes) ? row.driver_notes[0] : row.driver_notes;
      if (note?.verification_status === 'rejected') continue;
      const ride = toRide(row);
      if ('key' in ride) problems.push(ride); else rides.push(ride);
    }
    return { rides, problems };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { rides: [], problems: [problem('readFailed', `Fahrten laut Notiz konnten nicht gelesen werden: ${message}`, { message })] };
  }
}
