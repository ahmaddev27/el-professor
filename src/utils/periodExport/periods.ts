/**
 * Period choice for an Umsatzrechnung: calendar weeks and calendar months of
 * operating days (04:00 to 04:00 Europe/Berlin), never business months. The
 * database splits and adds up; this module only picks `from` and `to`.
 */
import { addDaysIso, diffDaysIso, isIsoDate, mondayOf } from '../../../supabase/functions/_shared/uber-earnings-core';
import { morningOf } from '../../../supabase/functions/_shared/uber-pull-core';
import { CORRECTION_DAYS, MAX_PERIOD_DAYS } from './rules';
import type { DateRange } from './types';

export type PeriodKind = 'week' | 'month' | 'custom';

/** The newest day whose Uber figures no longer move. */
export function latestIssuableDay(now: Date): string {
  return addDaysIso(morningOf(now), -CORRECTION_DAYS);
}

export function weekRange(day: string): DateRange {
  const start = mondayOf(day);
  return { start, end: addDaysIso(start, 6) };
}

export function monthRange(day: string): DateRange {
  const start = `${day.slice(0, 7)}-01`;
  const [year, month] = [Number(day.slice(0, 4)), Number(day.slice(5, 7))];
  const next = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { start, end: addDaysIso(next, -1) };
}

const rangeOf = (kind: 'week' | 'month', day: string): DateRange =>
  kind === 'week' ? weekRange(day) : monthRange(day);

/** The newest whole week or month that ends on or before `latest`. */
export function latestPreset(kind: 'week' | 'month', latest: string): DateRange {
  const current = rangeOf(kind, latest);
  return current.end <= latest ? current : rangeOf(kind, addDaysIso(current.start, -1));
}

export function stepPreset(kind: 'week' | 'month', range: DateRange, direction: -1 | 1): DateRange {
  const day = direction === 1 ? addDaysIso(range.end, 1) : addDaysIso(range.start, -1);
  return rangeOf(kind, day);
}

export type RangeProblem = 'incomplete' | 'order' | 'too_long' | 'not_final';

export function rangeProblem(range: DateRange, latest: string): RangeProblem | null {
  if (!isIsoDate(range.start) || !isIsoDate(range.end)) return 'incomplete';
  if (range.start > range.end) return 'order';
  if (diffDaysIso(range.start, range.end) + 1 > MAX_PERIOD_DAYS) return 'too_long';
  return range.end > latest ? 'not_final' : null;
}
