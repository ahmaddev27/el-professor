/**
 * The period an income export covers. A running week or month may be chosen; what
 * is printed ends on the last completed operating day (04:00 to 04:00,
 * Europe/Berlin), never on a day that has not been driven yet.
 */
import { addDays, berlinParts } from '../../../supabase/functions/_shared/abrechnung-schedule-core';
import { diffDaysIso, isIsoDate } from '../../../supabase/functions/_shared/uber-earnings-core';
import { MAX_PERIOD_DAYS } from '../periodExport/rules';
import type { DateRange } from '../periodExport/types';

const OPERATING_DAY_START_MINUTES = 4 * 60;

/** The twin of `v_completed` in `income_invoice_preview`: the operating day before the current one. */
export function completedDay(now: Date): string {
  const parts = berlinParts(now);
  const current = parts.minutes < OPERATING_DAY_START_MINUTES ? addDays(parts.day, -1) : parts.day;
  return addDays(current, -1);
}

/** The operating day that is running now; stepping forward may reach the period that holds it. */
export const runningDay = (now: Date): string => addDays(completedDay(now), 1);

export type ExportRangeProblem = 'incomplete' | 'order' | 'too_long' | 'future';

/** What makes a range unusable: only these three shapes, and a start that lies after the last completed day. */
export function exportRangeProblem(range: DateRange, completed: string): ExportRangeProblem | null {
  if (!isIsoDate(range.start) || !isIsoDate(range.end)) return 'incomplete';
  if (range.start > range.end) return 'order';
  if (diffDaysIso(range.start, range.end) + 1 > MAX_PERIOD_DAYS) return 'too_long';
  return range.start > completed ? 'future' : null;
}

/** Several drivers may hold a booking with the same dates; the document names each stretch once. */
export function distinctRanges(ranges: DateRange[]): DateRange[] {
  const seen = new Set<string>();
  return ranges.filter(({ start, end }) => {
    const key = `${start}|${end}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface PrintedRange {
  range: DateRange;
  /** The chosen end lay after the last completed day and was cut back to it. */
  cut: boolean;
}

/** The range the preview is asked for, the document prints and the file name carries. */
export function printedRange(range: DateRange, completed: string): PrintedRange {
  if (range.start > completed) return { range, cut: false };
  return range.end > completed ? { range: { start: range.start, end: completed }, cut: true } : { range, cut: false };
}
