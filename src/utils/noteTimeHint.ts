import { noteClockWindow, type NoteClockFields } from './noteClockWindow';

/**
 * The hint under the two time fields of the note form (owner, 26.12.2026).
 * Never a refusal and never a changed value: it only says how the two times
 * will be read. An end before the start ends the next day, shown with both
 * dates; when the window would be longer than 12 hours on one date it is
 * `contradictory` and the form asks whether the two were swapped. Equal times
 * name one moment and get no hint.
 */
export interface NoteTimeHint {
  contradictory: boolean;
  /** `DD.MM. HH:MM`, German in every language. */
  from: string;
  to: string;
  /** Minutes under an hour, else whole hours or one decimal with a comma (4,5). */
  unit: 'hours' | 'minutes';
  value: string;
  /** True when `value` is a whole number of hours from 2 to 10 (Arabic takes the plural noun). */
  few: boolean;
}

const dayMonth = (isoDate: string, addDays: number): string | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays));
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.`;
};

const hoursText = (minutes: number): string => String(Math.round(minutes / 6) / 10).replace('.', ',');

function duration(minutes: number): Pick<NoteTimeHint, 'unit' | 'value' | 'few'> {
  if (minutes < 60) return { unit: 'minutes', value: String(minutes), few: false };
  const hours = Math.round(minutes / 6) / 10;
  return { unit: 'hours', value: hoursText(minutes), few: Number.isInteger(hours) && hours >= 2 && hours <= 10 };
}

export function noteTimeHint(fields: NoteClockFields): NoteTimeHint | null {
  const window = noteClockWindow(fields);
  if (!window || !window.endsNextDay) return null;
  const date = fields.start_date ?? fields.note_date?.slice(0, 10) ?? '';
  const first = dayMonth(date, 0);
  const second = dayMonth(date, 1);
  if (!first || !second) return null;
  return {
    contradictory: window.contradictory,
    from: `${first} ${window.start}`,
    to: `${second} ${window.end}`,
    ...duration(window.minutes),
  };
}
