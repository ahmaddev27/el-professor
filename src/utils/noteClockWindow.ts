/**
 * The one reader of a driver note's clock window (owner, 26.12.2026).
 *
 * A note carries a start and an end time on top of its dates. Read on their
 * own, two times say very little: an end at or before the start may mean a
 * window across midnight (22:00 to 03:00, five hours), or two values typed the
 * wrong way round (start 06:00, end 03:00, read as 21 hours until the next
 * morning). This module says which, once, for the simulator and for the Notes
 * screens, so the two never disagree.
 *
 * - No window without two readable times, or on a whole-day note: null.
 * - Equal times name one moment: `minutes: 0`, not across midnight and not
 *   contradictory.
 * - An end before the start crosses midnight (`endsNextDay`).
 * - On a single-date note, such a window longer than `MAX_OVERNIGHT_MINUTES` is
 *   `contradictory`: nobody means a 21-hour stop on one date, so the simulator
 *   ignores the time and the form asks whether the two were swapped. A range
 *   note repeats its times on every day of the range and is never contradictory.
 *
 * Pure, no time zone: the times are wall times of the note's own dates. This
 * changes nothing in `noteExclusionIntervals` (driverNoteValidation.ts), which
 * the real Monatsplanung reads and which keeps reading an equal pair as a whole
 * day across midnight.
 */

/** The longest window across midnight one date can mean (12 hours). */
export const MAX_OVERNIGHT_MINUTES = 12 * 60;

const MINUTES_PER_DAY = 24 * 60;
const CLOCK = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

/** The note fields this reads, and nothing more. */
export interface NoteClockFields {
  start_date?: string | null;
  end_date?: string | null;
  note_date?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  is_full_day?: boolean | null;
}

export interface NoteClockWindow {
  /** The start as `HH:MM`. */
  start: string;
  /** The end as `HH:MM`. */
  end: string;
  /** Minutes after midnight of the start, 0..1439. */
  startMinute: number;
  /** Minutes after midnight of the end, 0..1439. */
  endMinute: number;
  /** The end lies on the day after the start (end before start). */
  endsNextDay: boolean;
  /** Length of the window in minutes; 0 for equal times. */
  minutes: number;
  /** A single-date note whose end before its start would make a window longer than 12 hours. */
  contradictory: boolean;
}

/** `HH:MM` or `HH:MM:SS` to minutes after midnight, or null when it is not a clock time. */
export function clockMinute(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const m = CLOCK.exec(value.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function hhmm(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** A note names one date when it has no end date, or its end date is its start date. */
function singleDate(note: NoteClockFields): boolean {
  const first = note.start_date ?? (note.note_date ? note.note_date.slice(0, 10) : null);
  return note.end_date == null || note.end_date === first;
}

export function noteClockWindow(note: NoteClockFields): NoteClockWindow | null {
  if (note.is_full_day) return null;
  const startMinute = clockMinute(note.start_time);
  const endMinute = clockMinute(note.end_time);
  if (startMinute === null || endMinute === null) return null;
  const endsNextDay = endMinute < startMinute;
  const minutes = endsNextDay ? endMinute + MINUTES_PER_DAY - startMinute : endMinute - startMinute;
  return {
    start: hhmm(startMinute),
    end: hhmm(endMinute),
    startMinute,
    endMinute,
    endsNextDay,
    minutes,
    contradictory: endsNextDay && minutes > MAX_OVERNIGHT_MINUTES && singleDate(note),
  };
}
