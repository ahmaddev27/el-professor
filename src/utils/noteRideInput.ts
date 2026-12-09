/**
 * What the office types for a ride on a note, turned into the row the database
 * stores. The database is the rule (CHECKs and the guard trigger); this only
 * reads the form so a typo gets a message instead of a 23514.
 */
import { wallTimeToInstant, type WallTime } from './fahrtenbuchImportParser';

export interface NoteRideForm {
  from: string;
  to: string;
  km: string;
  start: string;
  end: string;
}

export interface NoteRideRow {
  from_address: string;
  to_address: string;
  km: number;
  start_at: string;
  end_at: string;
}

export type NoteRideProblem = 'required' | 'km' | 'time' | 'order' | 'long';

export const EMPTY_NOTE_RIDE_FORM: NoteRideForm = { from: '', to: '', km: '', start: '', end: '' };

const MAX_RIDE_MS = 12 * 60 * 60 * 1000;
const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** A German decimal comma is accepted; the result is a positive number with two decimals at most. */
export function parseRideKm(text: string): number | null {
  const normalised = text.trim().replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(normalised)) return null;
  const km = Number(normalised);
  return km > 0 && km < 100000 ? km : null;
}

/** `YYYY-MM-DDTHH:mm` typed as Berlin wall time, to an ISO instant; null for a time that does not exist or repeats. */
export function berlinInputToInstant(value: string): string | null {
  const m = LOCAL_INPUT.exec(value.trim());
  if (!m) return null;
  const wall: WallTime = { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: 0 };
  const result = wallTimeToInstant(wall);
  return result.kind === 'ok' ? new Date(result.ms).toISOString() : null;
}

export function readNoteRideForm(form: NoteRideForm): { ok: true; row: NoteRideRow } | { ok: false; problem: NoteRideProblem } {
  const from = form.from.trim();
  const to = form.to.trim();
  if (!from || !to || !form.km.trim() || !form.start || !form.end) return { ok: false, problem: 'required' };
  const km = parseRideKm(form.km);
  if (km === null) return { ok: false, problem: 'km' };
  const start = berlinInputToInstant(form.start);
  const end = berlinInputToInstant(form.end);
  if (!start || !end) return { ok: false, problem: 'time' };
  const span = Date.parse(end) - Date.parse(start);
  if (span <= 0) return { ok: false, problem: 'order' };
  if (span > MAX_RIDE_MS) return { ok: false, problem: 'long' };
  return { ok: true, row: { from_address: from, to_address: to, km, start_at: start, end_at: end } };
}

/** The ride's length as h:mm. */
export function rideDurationLabel(startAt: string, endAt: string): string {
  const minutes = Math.max(0, Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60000));
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}
