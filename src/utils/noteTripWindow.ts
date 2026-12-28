/**
 * The logic behind the "Fahrten zur Notiz" dialog (protected trips): which
 * trips a note may be linked to, how a row reads, and what a removal needs.
 * Pure, so the dialog only draws it.
 *
 * Who the trips belong to is matched on the ORIGINAL or the ASSIGNED driver:
 * a trip an applied run already moved still carries the note's driver in one
 * of them, and the dialog must show it (disabled, with the way back) rather
 * than hide it.
 */
import { protectableTripProblem, type ProtectableTripFields, type ProtectableTripProblem } from './protectedTrips';

/** Night rides belong to the day they started on; the operating day begins at 04:00. */
export const OPERATING_DAY_START_HOUR = 4;
/** `removed_reason` is 1..500 characters (the table's CHECK). */
export const REMOVAL_REASON_MAX = 500;

const DATE_PART = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}))?/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NoteWindowFields {
  note_date: string;
  start_date?: string | null;
  end_date?: string | null;
}

export interface TripWindow {
  from: string;
  to: string;
}

/** `YYYY-MM-DD` plus `days` calendar days, computed in UTC so no time zone can shift it. */
export function addDays(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** A date and a clock time followed by an offset; a bare `YYYY-MM-DD` never matches. */
const MOMENT_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const BERLIN_WALL = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
});

/** A moment with an explicit offset as Berlin wall time (`YYYY-MM-DDTHH`); any other text as written. */
function berlinWallText(moment: string): string {
  if (!MOMENT_WITH_OFFSET.test(moment.trim())) return moment;
  const instant = new Date(moment);
  if (Number.isNaN(instant.getTime())) return moment;
  const part = (type: string) => BERLIN_WALL.formatToParts(instant).find(p => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}`;
}

/**
 * The operating day of a stored note moment, or null when it cannot be read.
 *
 * The 04:00 rule is read on the Berlin clock, named explicitly rather than taken
 * from the browser, because the product is German and `note_date` is a
 * timestamptz that PostgREST returns in UTC: read off the text as it comes, a
 * note made at 04:30 in Berlin would land on the day before.
 */
export function operatingDayOf(moment: string): string | null {
  const match = DATE_PART.exec(berlinWallText(moment));
  if (!match) return null;
  const hour = match[2] === undefined ? OPERATING_DAY_START_HOUR : Number(match[2]);
  return hour < OPERATING_DAY_START_HOUR ? addDays(match[1], -1) : match[1];
}

/**
 * The note's own days: `start_date..end_date`, else the operating day of
 * `note_date`. Null when the note carries no readable date at all. The list's
 * window and the question "do our trips already answer this note" are both
 * built on it, so the two can never name different days.
 */
export function noteOwnDays(note: NoteWindowFields): TripWindow | null {
  const start = note.start_date ? DATE_PART.exec(note.start_date)?.[1] : operatingDayOf(note.note_date);
  if (!start) return null;
  const end = (note.end_date ? DATE_PART.exec(note.end_date)?.[1] : undefined) ?? start;
  return { from: start, to: end < start ? start : end };
}

/**
 * The note's window: its own days (`noteOwnDays`), widened by one calendar day
 * on each side (a ride shown to the police may start just before or after the
 * note's own day). Null when the note carries no readable date at all.
 */
export function noteTripWindow(note: NoteWindowFields): TripWindow | null {
  const own = noteOwnDays(note);
  return own ? { from: addDays(own.from, -1), to: addDays(own.to, 1) } : null;
}

/**
 * The operating day a trip belongs to: its `trip_date`, or the day before for
 * a ride that starts before 04:00 (`operatingDayOf`'s rule). Null without a
 * readable start time, because then the day is a guess.
 */
export function tripOperatingDay(trip: { trip_date: string; start_time: string | null }): string | null {
  const date = DATE_PART.exec(trip.trip_date)?.[1];
  const time = /^(\d{2}):\d{2}/.exec(trip.start_time ?? '');
  if (!date || !time) return null;
  return operatingDayOf(`${date}T${time[1]}`);
}

/** Upper case, letters and digits only: `B-XX 1234` and `B-XX-1234` are one plate. */
export function normalizePlate(plate: string | null | undefined): string {
  return (plate ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export interface NoteTripFilter {
  plate: string;
  timeFrom: string;
  timeTo: string;
}

export const EMPTY_NOTE_TRIP_FILTER: NoteTripFilter = { plate: '', timeFrom: '', timeTo: '' };

/** `HH:MM` for an `<input type="time">`, from a stored `HH:MM` or `HH:MM:SS`; '' when absent or unparseable. */
export function toTimeInput(value: string | null | undefined): string {
  const m = /^(\d{2}):(\d{2})/.exec(value ?? '');
  return m ? `${m[1]}:${m[2]}` : '';
}

/**
 * The note's own window as the dialog's opening filter: its plate (normalized to
 * the plate chooser's option values) and its time range, all editable. The trips
 * table may be empty, so the filter is seeded from the note, never from the trips.
 */
export function noteFilterSeed(
  note: { plate: string | null; startTime?: string | null; endTime?: string | null } | null,
): NoteTripFilter {
  if (!note) return EMPTY_NOTE_TRIP_FILTER;
  return { plate: normalizePlate(note.plate), timeFrom: toTimeInput(note.startTime), timeTo: toTimeInput(note.endTime) };
}

export interface NoteTripListFields extends ProtectableTripFields {
  id: string;
  trip_date: string;
  start_time: string | null;
  end_time: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  assignment_planning_run_id: string | null;
}

function matchesTime(startTime: string | null, from: string, to: string): boolean {
  if (!from && !to) return true;
  if (!startTime) return false;
  const hhmm = startTime.slice(0, 5);
  // A note's shift can run over midnight (06:00 to 03:00): then the window is the evening plus the early morning.
  if (from && to && from > to) return hhmm >= from || hhmm <= to;
  return (!from || hhmm >= from) && (!to || hhmm <= to);
}

/** The dialog's two filters; an empty field filters nothing. */
export function filterNoteTrips<T extends NoteTripListFields>(trips: readonly T[], filter: NoteTripFilter): T[] {
  const plate = normalizePlate(filter.plate);
  return trips.filter(trip =>
    (!plate || normalizePlate(trip.car_identifier) === plate)
    && matchesTime(trip.start_time, filter.timeFrom, filter.timeTo));
}

/** The distinct plates of the loaded trips, as written, for the plate chooser. */
export function platesOf(trips: readonly NoteTripListFields[]): string[] {
  const byKey = new Map<string, string>();
  for (const trip of trips) {
    const key = normalizePlate(trip.car_identifier);
    if (key && !byKey.has(key)) byKey.set(key, trip.car_identifier as string);
  }
  return [...byKey.values()].sort();
}

/** The loaded plate that is the note's car, so the chooser can preselect it; '' when none loaded. */
export function preselectedPlate(notePlate: string | null | undefined, plates: readonly string[]): string {
  const key = normalizePlate(notePlate);
  return key ? plates.find(plate => normalizePlate(plate) === key) ?? '' : '';
}

/**
 * The PostgREST `or` expression that selects a driver's trips: original or
 * assigned id, plus trips whose original driver is unknown but whose recorded
 * name is the driver's. Throws on an id that is not a UUID, because it goes
 * into the query text.
 */
export function driverTripsOrExpression(driverId: string, driverName: string | null): string {
  if (!UUID.test(driverId)) throw new Error('driver id is not a UUID');
  const parts = [`original_driver_id.eq.${driverId}`, `assigned_driver_id.eq.${driverId}`];
  const name = (driverName ?? '').trim();
  if (name) {
    const quoted = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    parts.push(`and(original_driver_id.is.null,original_driver_name.eq."${quoted}")`);
  }
  return parts.join(',');
}

export type TripRowWarning = 'no_original_driver' | 'other_driver';

export interface TripRowState {
  /** Already carries a live link of THIS note. */
  linked: boolean;
  /** Carries a live link of another note (allowed; shown so it is not a surprise). */
  linkedByOtherNote: boolean;
  /** The link of THIS note was made by the system from the order time. */
  automatic: boolean;
  /** Why the database would refuse it; null when it would not. */
  problem: ProtectableTripProblem | null;
  warnings: TripRowWarning[];
  /** Can the box be ticked. */
  selectable: boolean;
}

export interface TripRowContext {
  noteDriverId: string;
  noteId: string;
  /** Live links of the trip, from the protected-trip index. */
  links: readonly { noteId: string; linkMethod?: string | null }[];
}

export function tripRowState(trip: NoteTripListFields, context: TripRowContext): TripRowState {
  const linked = context.links.some(link => link.noteId === context.noteId);
  const linkedByOtherNote = context.links.some(link => link.noteId !== context.noteId);
  const automatic = context.links.some(link => link.noteId === context.noteId && link.linkMethod === 'automatic_reidey');
  const problem = linked ? null : protectableTripProblem(trip);
  const warnings: TripRowWarning[] = [];
  if (trip.original_driver_id === null) warnings.push('no_original_driver');
  else if (trip.original_driver_id !== context.noteDriverId && trip.assigned_driver_id !== context.noteDriverId) {
    warnings.push('other_driver');
  }
  return { linked, linkedByOtherNote, automatic, problem, warnings, selectable: !linked && problem === null };
}

/** The dictionary key naming why a trip cannot be protected. */
export const TRIP_PROBLEM_KEYS = {
  trip_canceled: 'noteTrips.problem.canceled',
  trip_simulated: 'noteTrips.problem.simulated',
  trip_already_reassigned: 'noteTrips.problem.reassigned',
} as const satisfies Record<ProtectableTripProblem, string>;

export const TRIP_WARNING_KEYS = {
  no_original_driver: 'noteTrips.warn.noDriver',
  other_driver: 'noteTrips.warn.otherDriver',
} as const satisfies Record<TripRowWarning, string>;

export type RemovalReasonCheck =
  | { ok: true; reason: string }
  | { ok: false; key: 'noteTrips.removal.reasonEmpty' | 'noteTrips.removal.reasonTooLong' };

/** 1..500 characters after trimming, the column's CHECK. */
export function checkRemovalReason(input: string): RemovalReasonCheck {
  const reason = input.trim();
  if (reason.length === 0) return { ok: false, key: 'noteTrips.removal.reasonEmpty' };
  if (reason.length > REMOVAL_REASON_MAX) return { ok: false, key: 'noteTrips.removal.reasonTooLong' };
  return { ok: true, reason };
}

export interface NewLinkRow {
  company_id: string;
  note_id: string;
  trip_id: string;
  created_by: string;
}

/** The rows one "Speichern" inserts, one per ticked trip, in the given order. */
export function newLinkRows(
  companyId: string,
  noteId: string,
  userId: string,
  tripIds: readonly string[],
): NewLinkRow[] {
  return [...new Set(tripIds)].map(tripId => ({ company_id: companyId, note_id: noteId, trip_id: tripId, created_by: userId }));
}

/** Live links per note, for the count badge. */
export function linkCountsByNote(links: readonly { noteId: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const link of links) counts.set(link.noteId, (counts.get(link.noteId) ?? 0) + 1);
  return counts;
}

/** The Notes page's "rejected, still protecting" line applies to exactly this. */
export function rejectedNoteStillProtects(verificationStatus: string | null | undefined, linkCount: number): boolean {
  return verificationStatus === 'rejected' && linkCount > 0;
}
