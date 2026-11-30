/**
 * Which days of the earnings history are still missing, as pure date maths.
 *
 * Uber rows come from two writers: this import (one row set per day) and the
 * morning job (the last seven completed days, also per day), and older ones
 * cover a whole week. So "the newest row" says nothing about what is stored
 * before it; the only honest record is the set of days the rows cover.
 */
import { addDaysIso, mondayOf } from '../../supabase/functions/_shared/uber-earnings-core';

export interface DayRange { from: string; to: string }
export interface PeriodRow { start: string; end: string }

/** Beyond this a range is a bad row, not a period: ten years of days. */
const MAX_PERIOD_DAYS = 3660;

/** Every day any stored Uber row covers. A malformed or absurd row covers nothing. */
export function coveredDays(periods: readonly PeriodRow[]): Set<string> {
  const covered = new Set<string>();
  for (const { start, end } of periods) {
    let day = start;
    for (let n = 0; day <= end && n < MAX_PERIOD_DAYS; n++, day = addDaysIso(day, 1)) covered.add(day);
  }
  return covered;
}

export function oldestDay(days: ReadonlySet<string>): string | null {
  let oldest: string | null = null;
  for (const day of days) if (oldest === null || day < oldest) oldest = day;
  return oldest;
}

/** Maximal runs of days in `[from, through]` that nothing covers. */
export function findHoles(covered: ReadonlySet<string>, from: string, through: string): DayRange[] {
  const holes: DayRange[] = [];
  let open: DayRange | null = null;
  for (let day = from; day <= through; day = addDaysIso(day, 1)) {
    if (covered.has(day)) { open = null; continue; }
    if (open) open.to = day; else { open = { from: day, to: day }; holes.push(open); }
  }
  return holes;
}

/**
 * The part of a hole that falls in a business week (Monday to Sunday) holding a
 * hand-typed row is left alone: the import cannot tell that figure from the one
 * Uber would add, and both standing would double the salary basis. The rest of
 * the hole is imported. Judged week by week, never hole by hole: one typed row
 * must not keep years of history out (a company that typed a few months by
 * hand before Reidey has one hole spanning both). Neighbouring weeks of the
 * same kind are returned as one range.
 */
export function splitByManual(
  holes: readonly DayRange[], manualDates: readonly string[],
): { toImport: DayRange[]; manualSkipped: DayRange[] } {
  const manualWeeks = new Set(manualDates.map(mondayOf));
  const toImport: DayRange[] = [];
  const manualSkipped: DayRange[] = [];
  for (const hole of holes) {
    for (let from = hole.from; from <= hole.to;) {
      const sunday = addDaysIso(mondayOf(from), 6);
      const to = sunday < hole.to ? sunday : hole.to;
      const into = manualWeeks.has(mondayOf(from)) ? manualSkipped : toImport;
      const last = into[into.length - 1];
      if (last && addDaysIso(last.to, 1) === from) last.to = to; else into.push({ from, to });
      from = addDaysIso(to, 1);
    }
  }
  return { toImport, manualSkipped };
}
