import { wallTimeToInstant } from '../fahrtenbuchImportParser';
import type { StructuredNote } from '../monatsplanungPhase3';
import { noteExclusionIntervals } from '../driverNoteValidation';
import { blocksInSimulation } from './simulationConstraints';
import {
  assessAgainstRange,
  computeHoursRange,
  type HoursRange,
  type HoursRangeProblem,
  type RangeAssessment,
} from '../monthlyPlan/hoursRange';
import { calendarDaysOfMonth, dayInRange, isoWeekdayOf, operatingDayIn, operatingDayStartIn, type DayRange } from './period';
import { createRng, type Rng } from './rng';
import { fnv1a32 } from './hash';
import type { SimulationTenantSettings } from './tenantSettings';
import type { UberMonthImport } from './uberImport';
import type { RealTrip } from './realTrips';
import { salaryHoursAfterPremiumDeduction } from './monthlyHourTargets';

/**
 * One driver's month, planned from the Drivers page and nothing else (Round 8,
 * section 2). This module decides **which operating days** a driver may be
 * given a simulated shift on, **inside which window**, and **how many minutes**
 * each of those days gets. It places no shift and chooses no vehicle: that is
 * the scheduler's (S4), which reads this plan and re-checks every shift.
 *
 * ## Where each figure comes from
 *
 * - **The hours range** is `monthlyPlan/hoursRange.ts`, unchanged: minimum and
 *   maximum salary divided by the hourly rate (decision D5). The owner has no
 *   ceiling. `target_monthly_hours`, `max_monthly_hours` and
 *   `planning_target_salary` are carried for printing only and decide nothing.
 * - **The days** are the operating days of the calendar month (04:00 to 04:00,
 *   the tenant's zone), restricted by `allowed_weekdays`, by every confirmed
 *   blocking note (sick, vacation, off …, through the simulator's own rule in
 *   `simulationConstraints.ts`: only a note with its own window blocks), by the
 *   days that already hold real trips, and, when Uber reported the driver
 *   per day, by the days Uber shows activity on.
 * - **The window** is `work_window_start/end`, or the whole operating day when
 *   `is_full_day_available` is set or no window is configured (the real
 *   planner applies no window then either, `monatsplanungPhase3.checkWindow`).
 *   A window across midnight runs to the next calendar day, and every window
 *   ends where its operating day does (04:00), so a shift never spills into
 *   the next operating day or the next month.
 *
 * ## The numbers that are law and not configuration (Round 8, owner's decision)
 *
 * - **§3 ArbZG: 480 minutes of work a day** (`MAX_DAY_WORK_MINUTES`). The
 *   extension to ten hours is not used: it needs an eight-hour average over
 *   six months, which one simulated month cannot show.
 * - **§3 ArbZG: 2880 minutes (48 h) of work in an ISO week**
 *   (`MAX_WEEK_WORK_MINUTES`), counted by operating-day date.
 * - **§4 ArbZG: no stretch over 360 minutes without a break, and work over 360
 *   minutes needs 30.** A day of 360 minutes or less is one shift, as before.
 *   A longer day is one duty of two shifts, "parts", each at most 360
 *   (`MAX_PART_MINUTES`), with one unpaid 30-minute break (`BREAK_MINUTES`) at
 *   the base between them, which the scheduler places. The break is not work,
 *   but it lies inside the driver's window, so a day's span is work plus 30.
 *   45 minutes over nine hours is unreachable under 480.
 * - **60 minutes is the floor of a planned day.** A simulation preference: a
 *   shorter shift holds hardly a ride. The old universal 240-minute floor is
 *   gone; nothing on the Drivers page asked for it.
 *
 * ## How many minutes
 *
 * The month's target is the middle of the configured range (the owner's: the
 * minimum; a range narrower than one whole minute, such as Min = Max from the
 * full salary, its largest whole minute: `wholeMinuteBounds`), cut to what the
 * eligible days can hold under both the day and the
 * week caps, and spread over the days. The base spread is water-filling, so a
 * month's goal came out as nearly the same minutes on every worked day; when a
 * run seed is given (the generator always gives one), a seeded pass then varies
 * the minutes day to day so a month is not the same shift repeated, conserving
 * the month's total to the minute and keeping every planned day between its
 * floor (60) and its week-capped ceiling - no day, week or legal cap moves.
 * With no seed (the pure plan tests) the base stands unchanged. When the days
 * cannot hold even
 * the minimum, the plan takes what they hold and the shortfall is a discrepancy
 * row (test class 24). It never adds a day, lengthens a shift past its window
 * or the legal caps, or touches a salary to make the figures meet.
 */

export const MAX_PART_MINUTES = 360;
export const MAX_DAY_WORK_MINUTES = 480;
export const BREAK_MINUTES = 30;
export const MAX_WEEK_WORK_MINUTES = 2880;
export const MIN_DAY_MINUTES = 60;

/**
 * How far a single worked day's minutes may drift from its even share when a
 * month is varied day to day (a fraction of that day's share). Modest on
 * purpose: a driver's days differ without any day collapsing to a sliver, and a
 * night or around-a-commitment shift stays long enough to sit where it did.
 */
export const VARY_BAND_FRACTION = 0.3;

/**
 * What a free window of `windowMinutes` can hold of work in one day: 480 when
 * it also holds the 30-minute break (510), the window less the break when it is
 * long enough that a break is needed at all (390 and up), else one shift of at
 * most 360. Continuous at both steps, so no length is skipped.
 */
export function dayCapacityMinutes(windowMinutes: number): number {
  if (windowMinutes >= MAX_DAY_WORK_MINUTES + BREAK_MINUTES) return MAX_DAY_WORK_MINUTES;
  if (windowMinutes >= MAX_PART_MINUTES + BREAK_MINUTES) return windowMinutes - BREAK_MINUTES;
  return Math.min(windowMinutes, MAX_PART_MINUTES);
}

/** A duty's two parts, in minutes: quarter-hour grid for part 1, both 180 to 240 for 361 to 480. */
export function splitDutyMinutes(minutes: number): { part1: number; part2: number } {
  const part1 = 15 * Math.round(minutes / 30);
  return { part1, part2: minutes - part1 };
}

/** The Monday of the ISO week a YYYY-MM-DD operating day belongs to. */
export function isoWeekStart(date: string): string {
  return shiftDate(date, -(isoWeekdayOf(date) - 1));
}

/**
 * Day caps lowered so that no ISO week holds more than `weekCap` minutes: a week
 * over it is water-filled down to it, longest days first, so the cut is as even
 * as the days allow.
 */
export function capByWeek(dates: readonly string[], caps: readonly number[], weekCap = MAX_WEEK_WORK_MINUTES): number[] {
  const byWeek = new Map<string, number[]>();
  dates.forEach((d, i) => byWeek.set(isoWeekStart(d), [...(byWeek.get(isoWeekStart(d)) ?? []), i]));
  const out = [...caps];
  for (const idx of byWeek.values()) {
    if (idx.reduce((n, i) => n + caps[i], 0) <= weekCap) continue;
    const cut = spreadMinutes(idx.map(i => caps[i]), weekCap);
    idx.forEach((i, j) => { out[i] = cut[j]; });
  }
  return out;
}

/** The Drivers page's columns, by the driver's UUID. */
export interface DriverPlanConfig {
  id: string;
  name: string;
  /** `drivers.status`; only `active` is planned. */
  status: string | null;
  /** `drivers.employment_type`: `employee`, `company_owner`, … */
  employmentType: string | null;
  planningEnabled: boolean | null;
  /** ISO weekdays, Monday = 1. Null or empty: every day. */
  allowedWeekdays: readonly number[] | null;
  workWindowStart: string | null;
  workWindowEnd: string | null;
  isFullDayAvailable: boolean | null;
  minSalary: number | null;
  maxSalary: number | null;
  hourlyRate: number | null;
  /** `drivers.salary_ratio`, the commission. Printed; the reconciliation (S7) uses it. */
  salaryRatio: number | null;
  /** Printed only (D5). */
  targetSalary: number | null;
  targetMonthlyHours: number | null;
  maxMonthlyHours: number | null;
  /**
   * Present only for a driver planned on the full computed salary (owner,
   * 24.12.2026): Min = Max = `amount`, `minSalary`/`maxSalary` are ignored.
   * A null amount means the month's salary cannot be computed.
   */
  fullSalary?: { amount: number | null };
}

/** What Uber reported for the driver in the month, as `uberImport.ts` read it. */
export type UberDriverDetail = 'daily' | 'weekly_only' | 'none';

/** A day a must-include note needs worked (owner, 26.12.2026). Absent `requiredDays` = today's plan. */
export interface RequiredDay {
  noteId: string;
  /** The operating days it may fall on: one for a one-day note, several for a range (any one satisfies it). */
  days: readonly string[];
  /** The note's own dates name one day, whatever is left of them in the month; absent reads as `days.length === 1`. */
  oneDay?: boolean;
  /** One-day note only: the instant or stop it names; the day's window widens to +-60 minutes around it. */
  fromMs: number | null;
  toMs: number | null;
  /** True for a stopping note: a stop over 120 minutes is cut out of the day, a shorter one is placed around. */
  stop: boolean;
}

export interface DriverMonthInputs {
  year: number;
  month: number;
  /** The chosen days of that month; absent for the whole month (24.12.2026). */
  range?: DayRange;
  settings: Pick<SimulationTenantSettings, 'timeZone' | 'operatingDayStartHour' | 'monthlyHourTargets' | 'monthlyHoursByDriver'>;
  /** Non-neutral notes by driver UUID (`loadDriverNotes`). */
  notes: ReadonlyMap<string, readonly StructuredNote[]>;
  /** Operating days with Uber activity, by driver UUID; only drivers Uber reported per day. */
  uberActiveDays: ReadonlyMap<string, ReadonlySet<string>>;
  /** Drivers Uber reported for the month only as a period total. */
  uberWeeklyOnly: ReadonlySet<string>;
  /** Chosen days only: drivers with any income on them, whether or not it gives a salary. */
  rangeIncome?: ReadonlySet<string>;
  /**
   * The month's real trips, by driver UUID and operating day, with their
   * instants. A driver-day that holds one is planned as usual, but its window
   * is cut around each trip minus the driver's rest (§4, owner 28.12.2026):
   * simulated trips fill before and after the real one, and the real one stays
   * as `IMPORTIERT`. Trips with no readable instants cannot cut a window, so
   * they leave the day as it was. Only the driver's OWN trips cut his window.
   * The caller leaves out the trips it builds into a duty (28.12.2026): their
   * driver-days are planned whole, and the duty is laid out around them.
   */
  realTrips?: readonly RealTrip[];
  /**
   * The driver's minimum rest between duties and a real trip, in minutes
   * (`minDriverRestMinutes`). The window cut keeps this much around each trip.
   */
  minDriverRestMinutes?: number;
  /** Operating days that already hold real trips, by driver UUID (section 4). */
  realTripDays?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Days must-include notes need worked, by driver UUID. Absent: the plan is what it was. */
  requiredDays?: ReadonlyMap<string, readonly RequiredDay[]>;
  /** This driver's stops by the day they begin (a stop reaching into another operating day is kept free there too). */
  stopSpans?: ReadonlyMap<string, readonly { startMs: number; endMs: number; noteId?: string }[]>;
  /**
   * The run's seed. When set, the per-day minutes are varied day to day
   * (`varyDurations`) so worked days are not identical; the month's total and
   * every legal cap are preserved. Absent in the pure plan tests, which then
   * get the flat base spread.
   */
  seed?: number;
}

export type WindowSource = 'configured' | 'full_day' | 'unrestricted';

export type WindowProblem = 'work_window_incomplete' | 'work_window_unreadable' | 'work_window_empty';

export type DayStatus =
  | 'planned'
  | 'not_needed'
  | 'driver_not_planned'
  | 'weekday_not_allowed'
  | 'absent'
  | 'window_too_short'
  | 'no_uber_activity'
  /** Chosen days only: the driver has no Uber income on them, so there is no salary to plan hours from. */
  | 'no_range_income'
  | 'real_trips'
  | 'clock_unreadable';

export interface PlanNoteRef {
  id: string;
  type: string;
}

export interface DriverDayPlan {
  /** The operating day, YYYY-MM-DD. */
  date: string;
  isoWeekday: number;
  status: DayStatus;
  /** The window the shift must lie in, after confirmed notes cut it; null when the day has none. */
  windowStartMs: number | null;
  windowEndMs: number | null;
  capacityMinutes: number;
  plannedMinutes: number;
  /** null when Uber did not report the driver per day. */
  uberActive: boolean | null;
  /** The confirmed note that took the day away or cut its window. */
  blockingNote: PlanNoteRef | null;
  /** Unconfirmed blocking notes: the day stays, and the plan says so. */
  reviewNotes: PlanNoteRef[];
}

export type NotPlannedReason = 'inactive' | 'planning_disabled' | 'configuration_required' | 'no_eligible_day';

export type DriverDiscrepancy =
  | { kind: 'configuration_required'; problems: (HoursRangeProblem | WindowProblem | 'full_salary_unavailable')[] }
  | { kind: 'capacity_below_minimum'; minMinutes: number; capacityMinutes: number }
  | { kind: 'target_cut_to_capacity'; targetMinutes: number; capacityMinutes: number }
  | { kind: 'target_below_one_shift'; targetMinutes: number }
  | { kind: 'uber_activity_on_unavailable_day'; date: string; dayStatus: DayStatus }
  /** Imported trips on a day a confirmed note keeps the driver off: the day stays `real_trips`, a person has to look. */
  | { kind: 'real_trips_on_unavailable_day'; date: string; noteId: string | null; noteType: string }
  /** A blocking note and an obligatory one cover the same time of one operating day; the block wins. */
  | { kind: 'note_block_and_obligation'; date: string; blockingNoteId: string | null; obligationNoteId: string | null; blockingType: string; obligationType: string }
  | { kind: 'uber_activity_driver_not_planned'; reason: NotPlannedReason; days: number };

export interface DriverMonthPlan {
  driverId: string;
  driverName: string;
  employmentType: string | null;
  isOwner: boolean;
  /** Set only for a driver planned on the full salary. */
  fullSalary?: 'computed' | 'unavailable';
  /** Chosen days only: no income at all on them. */
  noRangeIncome?: true;
  planned: boolean;
  notPlannedReason: NotPlannedReason | null;
  range: HoursRange;
  window: { source: WindowSource; startMinute: number; endMinute: number } | null;
  uberDetail: UberDriverDetail;
  days: DriverDayPlan[];
  /** The middle of the range (owner: the minimum; under one whole minute wide: its largest whole minute), in minutes; null without a usable range. */
  targetMinutes: number | null;
  capacityMinutes: number;
  plannedMinutes: number;
  assessment: RangeAssessment;
  discrepancies: DriverDiscrepancy[];
  /** Carried for the sheet, decides nothing. */
  printed: Pick<DriverPlanConfig, 'salaryRatio' | 'targetSalary' | 'targetMonthlyHours' | 'maxMonthlyHours' | 'hourlyRate' | 'minSalary' | 'maxSalary'>;
}

/**
 * The moments a note keeps the driver off the road. A note that covers a whole
 * calendar day also covers the whole operating day of that date: a driver sick
 * on the 11th does not drive the 11th's night tail at 01:00 on the 12th, and
 * the calendar day alone would have left that stretch open (Round 8). Wider
 * only: the calendar day stays covered too, so nothing the monthly plan's own
 * check (`findBlockingNote`) would refuse is ever planned.
 */
export function noteExclusions(
  note: StructuredNote,
  settings: Pick<SimulationTenantSettings, 'timeZone' | 'operatingDayStartHour'>,
): { start: number; end: number }[] {
  const calendar = noteExclusionIntervals(note);
  const out = [...calendar];
  for (const iv of calendar) {
    const from = new Date(iv.start);
    const wholeDay = from.getHours() === 0 && from.getMinutes() === 0 && from.getSeconds() === 0
      && iv.end === new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1).getTime();
    if (!wholeDay) continue;
    const date = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`;
    const start = operatingDayStartIn(date, settings.timeZone, settings.operatingDayStartHour);
    const end = operatingDayStartIn(shiftDate(date, 1), settings.timeZone, settings.operatingDayStartHour);
    // A start the clocks skip has no instant; the calendar day stays the cut then.
    if (start.kind === 'ok' && end.kind === 'ok') out.push({ start: start.ms, end: end.ms });
  }
  return out;
}

type OperatingDaySettings = Pick<SimulationTenantSettings, 'timeZone' | 'operatingDayStartHour'>;

/**
 * The driver's real trips on one operating day, as busy instants, each minus
 * the driver's rest (§4). Trips with no readable instants are skipped: they
 * cannot cut a window. The map is keyed by the operating day the trip belongs
 * to (`RealTrip.operatingDay`), not by its calendar date.
 */
function realTripBusyByDay(trips: readonly RealTrip[], restMinutes: number): Map<string, readonly { start: number; end: number }[]> {
  const out = new Map<string, { start: number; end: number }[]>();
  const rest = restMinutes * 60_000;
  for (const t of trips) {
    // A cancelled trip is a record, not a driving job: the driver was free then.
    if (t.canceled) continue;
    if (t.startMs === null || t.endMs === null) continue;
    const list = out.get(t.operatingDay) ?? [];
    out.set(t.operatingDay, [...list, { start: t.startMs - rest, end: t.endMs + rest }]);
  }
  return out;
}

/** The operating day's own bounds (the settings' cut, not the driver's work window), or null on a clock gap. */
function operatingDayBounds(date: string, settings: OperatingDaySettings): { start: number; end: number } | null {
  const start = operatingDayStartIn(date, settings.timeZone, settings.operatingDayStartHour);
  const end = operatingDayStartIn(shiftDate(date, 1), settings.timeZone, settings.operatingDayStartHour);
  return start.kind === 'ok' && end.kind === 'ok' ? { start: start.ms, end: end.ms } : null;
}

function intervalsOverlapDay(intervals: readonly { start: number; end: number }[], date: string, settings: OperatingDaySettings): boolean {
  const day = operatingDayBounds(date, settings);
  return day !== null && intervals.some(iv => iv.start < day.end && iv.end > day.start);
}

/**
 * A blocking note and an obligatory note of one driver that cover the same
 * time, one record per pair per day. The plan is not changed by it: the block
 * wins, as before, and the record says so for a person to settle.
 *
 * The day is the calendar date of the shared stretch, from the notes' own
 * (calendar) windows and not from `noteExclusions`, whose extra operating-day
 * stretch would make one whole-day conflict print as two neighbouring dates.
 */
function noteConflicts(
  blocking: readonly StructuredNote[],
  obligations: readonly StructuredNote[],
  calendar: readonly string[],
  settings: OperatingDaySettings,
): DriverDiscrepancy[] {
  const inMonth = new Set(calendar);
  const out: DriverDiscrepancy[] = [];
  for (const b of blocking) {
    for (const o of obligations) {
      if (b.id != null && b.id === o.id) continue;
      const dates = new Set<string>();
      for (const x of noteExclusionIntervals(b)) {
        for (const y of noteExclusionIntervals(o)) {
          const from = Math.max(x.start, y.start);
          if (from < Math.min(x.end, y.end)) dates.add(operatingDayIn(from, settings.timeZone, 0));
        }
      }
      for (const date of [...dates].filter(d => inMonth.has(d)).sort()) {
        out.push({ kind: 'note_block_and_obligation', date, blockingNoteId: b.id ?? null, obligationNoteId: o.id ?? null, blockingType: b.note_type, obligationType: o.note_type });
      }
    }
  }
  return out;
}

function shiftDate(day: string, days: number): string {
  const d = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function minuteOfDay(text: string | null): number | null {
  if (text == null) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim());
  if (!m) return null;
  const h = +m[1];
  const min = +m[2];
  if (h > 24 || min > 59 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

/** A wall time `minute` minutes after midnight of `day` (may run into the next day). */
function instantAt(day: string, minute: number, zone: string): number | null {
  const date = shiftDate(day, Math.floor(minute / 1440));
  const rest = minute % 1440;
  const result = wallTimeToInstant(
    { year: +date.slice(0, 4), month: +date.slice(5, 7), day: +date.slice(8, 10), hour: Math.floor(rest / 60), minute: rest % 60, second: 0 },
    zone,
  );
  return result.kind === 'ok' ? result.ms : null;
}

function resolveWindow(config: DriverPlanConfig): { window: DriverMonthPlan['window']; problem: WindowProblem | null } {
  if (config.isFullDayAvailable) return { window: { source: 'full_day', startMinute: 0, endMinute: 0 }, problem: null };
  const hasStart = config.workWindowStart != null && config.workWindowStart.trim() !== '';
  const hasEnd = config.workWindowEnd != null && config.workWindowEnd.trim() !== '';
  if (!hasStart && !hasEnd) return { window: { source: 'unrestricted', startMinute: 0, endMinute: 0 }, problem: null };
  if (!hasStart || !hasEnd) return { window: null, problem: 'work_window_incomplete' };
  const start = minuteOfDay(config.workWindowStart);
  const end = minuteOfDay(config.workWindowEnd);
  if (start == null || end == null) return { window: null, problem: 'work_window_unreadable' };
  if (start === end) return { window: null, problem: 'work_window_empty' };
  return { window: { source: 'configured', startMinute: start, endMinute: end <= start ? end + 1440 : end }, problem: null };
}

interface DayWindow {
  date: string;
  startMs: number | null;
  endMs: number | null;
}

/** One window per operating day of the month; a window starting before the cutoff belongs to the day before. */
function windowsOfMonth(window: NonNullable<DriverMonthPlan['window']>, inputs: DriverMonthInputs): DayWindow[] {
  const { timeZone, operatingDayStartHour } = inputs.settings;
  const days = calendarDaysOfMonth(inputs.year, inputs.month);
  if (window.source !== 'configured') {
    return days.map(day => {
      const start = operatingDayStartIn(day, timeZone, operatingDayStartHour);
      const next = operatingDayStartIn(shiftDate(day, 1), timeZone, operatingDayStartHour);
      return start.kind === 'ok' && next.kind === 'ok'
        ? { date: day, startMs: start.ms, endMs: next.ms }
        : { date: day, startMs: null, endMs: null };
    });
  }
  const inMonth = new Set(days);
  const byDay = new Map<string, DayWindow>(days.map(day => [day, { date: day, startMs: null, endMs: null }]));
  const anchors = [shiftDate(days[0], -1), ...days, shiftDate(days[days.length - 1], 1)];
  for (const anchor of anchors) {
    const startMs = instantAt(anchor, window.startMinute, timeZone);
    const endMs = instantAt(anchor, window.endMinute, timeZone);
    // The operating day is read from the wall clock, so a window whose start
    // the clock skips or repeats still has a day; it just has no instant.
    const startsBeforeCutoff = window.startMinute < operatingDayStartHour * 60;
    const day = startMs != null ? operatingDayIn(startMs, timeZone, operatingDayStartHour) : startsBeforeCutoff ? shiftDate(anchor, -1) : anchor;
    if (!inMonth.has(day)) continue;
    // A shift stays inside its operating day, so every ride of it counts on the
    // day it is planned for and the month's last shift cannot spill into the next.
    const dayEnd = operatingDayStartIn(shiftDate(day, 1), timeZone, operatingDayStartHour);
    const readable = startMs != null && endMs != null && dayEnd.kind === 'ok';
    byDay.set(day, { date: day, startMs: readable ? startMs : null, endMs: readable ? Math.min(endMs, dayEnd.ms) : null });
  }
  return days.map(day => byDay.get(day)!);
}

/** The window less every confirmed blocking interval: its longest free stretch. */
function freeStretch(startMs: number, endMs: number, blocks: readonly { start: number; end: number }[]): { start: number; end: number } | null {
  const cuts = blocks.filter(b => b.start < endMs && b.end > startMs).sort((a, b) => a.start - b.start);
  let best: { start: number; end: number } | null = null;
  let cursor = startMs;
  for (const cut of [...cuts, { start: endMs, end: endMs }]) {
    if (cut.start > cursor) {
      const stretch = { start: cursor, end: Math.min(cut.start, endMs) };
      if (!best || stretch.end - stretch.start > best.end - best.start) best = stretch;
    }
    cursor = Math.max(cursor, cut.end);
    if (cursor >= endMs) break;
  }
  return best;
}

/** Spread `target` minutes over days with the given caps, as evenly as the caps allow. Integer minutes, exact sum. */
export function spreadMinutes(caps: readonly number[], target: number): number[] {
  const total = caps.reduce((s, c) => s + c, 0);
  const goal = Math.max(0, Math.min(Math.floor(target), total));
  let lo = 0;
  let hi = Math.max(0, ...caps);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const used = caps.reduce((s, c) => s + Math.min(c, mid), 0);
    if (used <= goal) lo = mid;
    else hi = mid - 1;
  }
  const out = caps.map(c => Math.min(c, lo));
  let rest = goal - out.reduce((s, m) => s + m, 0);
  for (let i = 0; i < out.length && rest > 0; i++) {
    if (out[i] < caps[i]) {
      out[i] += 1;
      rest -= 1;
    }
  }
  return out;
}

/** A stop longer than this is cut out of the day; a shorter one is placed around (owner, 26.12.2026). */
export const LONG_STOP_MINUTES = 120;
/** A required instant widens its day's window by this much each side, cut to the operating day. */
const REQUIRED_MARGIN_MS = 60 * 60_000;

/** One day by the note's own dates (point 8 of the review of 26.12.2026). */
const isOneDay = (r: RequiredDay): boolean => r.oneDay ?? r.days.length === 1;

const isLongStop = (r: RequiredDay): boolean =>
  r.stop && r.fromMs !== null && r.toMs !== null && r.toMs - r.fromMs > LONG_STOP_MINUTES * 60_000;

/** The day's window, widened to hold +-60 minutes around each required instant or stop, never past its operating day. */
function widenForRequired(
  startMs: number, endMs: number, here: readonly RequiredDay[], day: string,
  settings: Pick<SimulationTenantSettings, 'timeZone' | 'operatingDayStartHour'>,
): { start: number; end: number } {
  const from = operatingDayStartIn(day, settings.timeZone, settings.operatingDayStartHour);
  const to = operatingDayStartIn(shiftDate(day, 1), settings.timeZone, settings.operatingDayStartHour);
  let start = startMs;
  let end = endMs;
  for (const r of here) {
    if (r.fromMs === null) continue;
    start = Math.min(start, r.fromMs - REQUIRED_MARGIN_MS);
    end = Math.max(end, (r.toMs ?? r.fromMs) + REQUIRED_MARGIN_MS);
  }
  if (from.kind === 'ok') start = Math.max(start, Math.min(from.ms, startMs));
  if (to.kind === 'ok') end = Math.min(end, Math.max(to.ms, endMs));
  return { start, end };
}

/** Per required note, the positions (in the open days) it may fall on. A note none of whose days is open is no group. */
function requiredGroups(required: readonly RequiredDay[], openDates: readonly string[]): number[][] {
  const groups: number[][] = [];
  for (const r of required) {
    const g = openDates.map((d, i) => (r.days.includes(d) ? i : -1)).filter(i => i >= 0);
    if (g.length > 0) groups.push(g);
  }
  return groups;
}

/**
 * `evenlyChosen`, then for each note none of whose days was chosen: take the
 * middle one of its open days and give up the nearest chosen day no other note
 * needs. When none can be given up the note stays unmet (its day reads
 * `not_needed`, "hours too few"). No group is exactly `evenlyChosen`.
 */
export function chooseDays(n: number, k: number, groups: readonly (readonly number[])[]): number[] {
  const chosen = evenlyChosen(n, k);
  for (const g of groups) {
    if (g.some(i => chosen.includes(i))) continue;
    const target = g[Math.floor((g.length - 1) / 2)];
    const needed = (c: number): boolean => groups.some(h => h !== g && h.includes(c) && h.every(i => i === c || !chosen.includes(i)));
    const free = chosen.filter(c => !needed(c));
    if (free.length === 0) continue;
    const give = free.reduce((best, c) => (Math.abs(c - target) < Math.abs(best - target) ? c : best));
    chosen.splice(chosen.indexOf(give), 1, target);
    chosen.sort((a, b) => a - b);
  }
  return chosen;
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);

/** A short stop gets this many minutes of ride around it; a note's window, half of it (27.12.2026). */
const STOP_EXTRA_MINUTES = 60;
const WINDOW_EXTRA_MINUTES = 30;

/** The length of a one-day note's window (a note that is no stop and names a start and an end), or null. */
const windowMinutesOf = (r: RequiredDay): number | null =>
  !r.stop && r.fromMs !== null && r.toMs !== null && r.toMs > r.fromMs ? Math.ceil((r.toMs - r.fromMs) / 60_000) : null;

/** The open day a note's window falls on and the minutes that day should get; null for every other note. */
function windowDay(r: RequiredDay, dates: readonly string[]): { j: number; wanted: number } | null {
  const window = windowMinutesOf(r);
  const j = window === null || r.days.length !== 1 || !isOneDay(r) ? -1 : dates.indexOf(r.days[0]);
  return j < 0 ? null : { j, wanted: window! + WINDOW_EXTRA_MINUTES };
}

/**
 * The minutes the notes' windows ask for above the floor of their days. A driver with few hours works days of about
 * one hour, and such days can spare nothing for a window; the month then gets fewer, longer days instead. 0 without
 * a window, and the choice of days is then what it always was.
 */
function windowReserve(required: readonly RequiredDay[], dates: readonly string[], caps: readonly number[]): number {
  const extra = new Map<number, number>();
  for (const r of required) {
    const w = windowDay(r, dates);
    if (w) extra.set(w.j, Math.max(extra.get(w.j) ?? 0, Math.min(w.wanted, caps[w.j]) - MIN_DAY_MINUTES));
  }
  return sum([...extra.values()]);
}

/**
 * Raise `out[j]` to `target` minutes with minutes taken from the other days that can spare them (never below the
 * floor, never from a day in `keep`, largest spare first). The sum of `out` never changes; what cannot be found
 * stays missing. With `weekKeys` a donor of another week gives only what the week of `j` still has under the week
 * cap: a day above its own share (`varyDurations` may put it there) must not push its week over 2880 minutes.
 */
function takeFromDonors(
  out: number[], j: number, target: number, dates: readonly string[], keep: ReadonlySet<string>, weekKeys?: readonly string[],
): void {
  let need = target - out[j];
  const room = (): number => (weekKeys ? MAX_WEEK_WORK_MINUTES - out.reduce((n, m, i) => n + (weekKeys[i] === weekKeys[j] ? m : 0), 0) : Infinity);
  const donors = out.map((m, i) => ({ i, spare: m - MIN_DAY_MINUTES })).filter(d => d.spare > 0 && !keep.has(dates[d.i])).sort((a, b) => b.spare - a.spare || a.i - b.i);
  for (const d of donors) {
    if (need <= 0) break;
    const sameWeek = weekKeys?.[d.i] === weekKeys?.[j];
    const take = Math.min(d.spare, need, sameWeek ? Infinity : Math.max(0, room()));
    out[d.i] -= take; out[j] += take; need -= take;
  }
}

/**
 * A day holding a short must-include stop needs room for the stop and about 30
 * minutes of ride on each side. Give such a day more of the same month total,
 * taken from the other worked days that can spare it (never below the floor,
 * never above the day's own cap). What cannot be found stays as it was: the
 * placement then reports the note as partly met. The month's minutes never change.
 *
 * A one-day note that names a window (no stop, a start and an end) gets the window plus 30 minutes the same way
 * (27.12.2026); `weekKeys` keeps that raise inside the week cap, and the stops' raise is left as it was.
 *
 * A note over several days repeats its stop on each of them: the first chosen day
 * of its days with a short stop of its own beginning on it and lying inside that day's
 * window (`stopsInWindow`, by day, matched by `noteId`) is raised the same way and kept from the donors
 * (follow-up to #598, point 3). A range still opens no weekday and widens no window.
 */
export function raiseStopDays(
  minutes: readonly number[], dates: readonly string[], caps: readonly number[], required: readonly RequiredDay[],
  stopsInWindow?: ReadonlyMap<string, readonly { startMs: number; endMs: number; noteId?: string }[]>,
  weekKeys?: readonly string[],
): number[] {
  const out = [...minutes];
  const keep = new Set(required.filter(r => r.days.length === 1 && isOneDay(r)).map(r => r.days[0]));
  const raises: { j: number; wanted: number; weekKeys?: readonly string[] }[] = [];
  for (const r of required) {
    if (!r.stop || isLongStop(r) || r.fromMs === null || r.toMs === null || r.days.length !== 1 || !isOneDay(r)) continue;
    const j = dates.indexOf(r.days[0]);
    if (j >= 0) raises.push({ j, wanted: Math.ceil((r.toMs - r.fromMs) / 60_000) + STOP_EXTRA_MINUTES });
  }
  for (const r of required) {
    if (isOneDay(r)) continue;
    const own = (d: string) => (stopsInWindow?.get(d) ?? []).filter(x => x.noteId === r.noteId);
    const j = dates.findIndex(d => r.days.includes(d) && own(d).length > 0);
    if (j < 0) continue;
    keep.add(dates[j]);
    raises.push({ j, wanted: Math.max(...own(dates[j]).map(x => Math.ceil((x.endMs - x.startMs) / 60_000))) + STOP_EXTRA_MINUTES });
  }
  for (const r of required) {
    const w = windowDay(r, dates);
    if (w) raises.push({ ...w, weekKeys });
  }
  for (const r of raises) takeFromDonors(out, r.j, Math.min(r.wanted, caps[r.j]), dates, keep, r.weekKeys);
  return out;
}

/** Choose `k` of `n` days spread evenly over the month (indices, ascending). */
function evenlyChosen(n: number, k: number): number[] {
  return Array.from({ length: k }, (_, i) => Math.floor(((i + 0.5) * n) / k));
}

/**
 * Vary a flat per-day spread day to day without moving the total or any cap.
 *
 * `spreadMinutes` water-fills, so every worked day comes out with nearly the
 * same minutes - which reads as the same shift repeated across the month. This
 * redistributes minutes between the planned days (those at or above `floor`)
 * with seeded pairwise transfers: each takes minutes off one day, never below
 * `floor`, and puts them on another, never above that day's ceiling: its
 * `caps[i]`, but not over a single shift's 360-minute part cap for a day that
 * is not already a split duty, so no worked day gains a new mid-shift break.
 * So the planned set and its sum are conserved to the minute, the day cap (480)
 * and the 60-minute floor hold by construction, and the week cap holds too: a
 * transfer only ever moves minutes between two days of the SAME ISO week (per
 * `weekKeys`), so every week keeps the sum `spreadMinutes` gave it. That is why
 * the caller may pass each day's OWN capacity (up to 480) as `caps` rather than
 * its week-divided share: a 48-hour week spread flat over seven equal ~411-min
 * days can then become 8 h + 7 h + 6 h …, which is the variance the month was
 * missing — the week-divided cap left a capacity-bound driver no headroom, so
 * every day sat at its cap and `varyDurations` was a guaranteed no-op. With no
 * `weekKeys` every day is one group (the old global behaviour, kept for the
 * direct unit tests). A day below `floor` (the capacity-bound fallback) is left
 * out and untouched. A week with fewer than two planned days, or no headroom in
 * it, is a no-op for that week. Deterministic in `rng`: the same seed gives the
 * same month.
 */
export function varyDurations(
  minutes: readonly number[],
  caps: readonly number[],
  floor: number,
  rng: Rng,
  weekKeys?: readonly string[],
): number[] {
  const out = [...minutes];
  // Group the planned days (>= floor) by ISO week; a transfer stays inside one
  // group, so each week's sum — hence its 2880-minute cap — is left exactly as
  // `spreadMinutes` set it. No keys => a single group = the old global pass.
  const keys = weekKeys ?? out.map(() => '*');
  const byWeek = new Map<string, number[]>();
  out.forEach((m, i) => {
    if (m < floor) return;
    const g = byWeek.get(keys[i]);
    if (g) g.push(i);
    else byWeek.set(keys[i], [i]);
  });
  // Each worked day drifts by at most VARY_BAND_FRACTION of its own share, so a
  // month reads as genuinely different days without a driver swinging from a full
  // shift to a sliver — a modest, realistic spread, not floor-to-cap. A day's
  // receiving ceiling is the band, its own cap, and — for a single-shift day (at
  // or under the 360-minute part cap) — the part cap, so varying never adds a
  // mid-shift break; a day already over the part cap (an inherent split for a
  // high-hour driver) keeps its full cap. Giving is bounded by the floor and the
  // band. Giving and taking are balanced within each week, so the month's total
  // and every week cap are preserved to the minute while only the day-to-day
  // shape changes. Deterministic in `rng`.
  const bandOf = (i: number) => Math.round(minutes[i] * VARY_BAND_FRACTION);
  const lowOf = (i: number) => Math.max(floor, minutes[i] - bandOf(i));
  const highOf = (i: number) =>
    Math.min(
      caps[i],
      minutes[i] + bandOf(i),
      out[i] > MAX_PART_MINUTES ? caps[i] : MAX_PART_MINUTES,
    );
  for (const active of byWeek.values()) {
    const n = active.length;
    if (n < 2) continue;
    for (let r = 0; r < n * 8; r++) {
      const pa = rng.int(0, n - 1);
      let pb = rng.int(0, n - 1);
      if (pb === pa) pb = (pb + 1) % n;
      const a = active[pa];
      const b = active[pb];
      const room = Math.min(out[a] - lowOf(a), highOf(b) - out[b]);
      if (room <= 0) continue;
      const amount = rng.int(1, room);
      out[a] -= amount;
      out[b] += amount;
    }
  }
  return out;
}

function notPlannedPlan(
  base: Omit<DriverMonthPlan, 'planned' | 'notPlannedReason' | 'plannedMinutes' | 'assessment'>,
  reason: NotPlannedReason,
  isOwner: boolean,
): DriverMonthPlan {
  const days = base.days.map(d => ({ ...d, plannedMinutes: 0, status: d.status === 'planned' ? ('driver_not_planned' as const) : d.status }));
  const active = days.filter(d => d.uberActive === true).length;
  const discrepancies = active > 0 ? [...base.discrepancies, { kind: 'uber_activity_driver_not_planned' as const, reason, days: active }] : base.discrepancies;
  return { ...base, days, discrepancies, planned: false, notPlannedReason: reason, plannedMinutes: 0, assessment: assessAgainstRange(0, base.range, isOwner) };
}

/** The salary bounds the hours are planned from: the stored range, or the full salary twice. */
function salaryBounds(config: DriverPlanConfig): { minSalary: number | null; maxSalary: number | null } {
  if (!config.fullSalary) return { minSalary: config.minSalary, maxSalary: config.maxSalary };
  return { minSalary: config.fullSalary.amount, maxSalary: config.fullSalary.amount };
}

/** A full salary that cannot be computed is its own problem, not two missing fields the Drivers page disables. */
function planningRange(config: DriverPlanConfig, isOwner: boolean): { range: HoursRange; unavailable: boolean } {
  const range = computeHoursRange({ ...salaryBounds(config), hourlyRate: config.hourlyRate, isOwner });
  const unavailable = config.fullSalary !== undefined && config.fullSalary.amount == null;
  if (!unavailable) return { range, unavailable };
  const problems = range.problems.filter(p => p !== 'missing_min_salary' && p !== 'missing_max_salary');
  return { range: { ...range, problems }, unavailable };
}

/** Floating-point noise on salary / rate × 60; the tolerance `checkDriverShifts` gives its maximum. */
const MINUTE_EPSILON = 1e-6;

/**
 * The whole minutes a month is planned on. A range at least one whole minute
 * wide is planned, as it always was, on the minute nearest its middle, which
 * lies inside it (the owner, or a range without a ceiling, on its minimum
 * rounded up). A range that holds no whole minute is usually Min = Max, from
 * the full salary or from the income of chosen days (24.12.2026): one point
 * such as 1.296,29 € / 14 €/h = 5555,53 minutes. (A narrow range that does
 * hold a whole minute keeps the old rule: its middle rounds to that minute.)
 * Its middle rounded up to 5556, over the maximum, and `checkDriverShifts`
 * refused the month for a minute. Such a range is planned on the largest whole
 * minute not above its maximum, and that minute is its minimum too: less than
 * a minute under the point is no shortfall. The maximum is never moved.
 */
export function wholeMinuteBounds(minHours: number, maxHours: number | null): { minMinutes: number; targetMinutes: number; narrow: boolean } {
  const minMinutes = Math.ceil(minHours * 60);
  if (maxHours == null) return { minMinutes, targetMinutes: minMinutes, narrow: false };
  // 900,90 € / 14 €/h is 3861 minutes, but 3860,9999999999995 in floating point.
  const largest = Math.floor(maxHours * 60 + MINUTE_EPSILON);
  if (minMinutes > largest) return { minMinutes: largest, targetMinutes: largest, narrow: true };
  return { minMinutes, targetMinutes: Math.round(((minHours + maxHours) / 2) * 60), narrow: false };
}

/**
 * Minutes against a range as `assessAgainstRange` judges them, except that a
 * range narrower than one whole minute is met by its largest whole minute
 * (`wholeMinuteBounds`), which lies under its minimum by a fraction of a minute.
 * The standard monthly plan keeps its own judgement.
 */
export function assessPlanMinutes(minutes: number, range: HoursRange, isOwner: boolean): RangeAssessment {
  const assessment = assessAgainstRange(minutes, range, isOwner);
  if (assessment.position !== 'below' && assessment.position !== 'above_cap') return assessment;
  const { minHours, effectiveMaxHours: maxHours } = range;
  if (minHours == null || maxHours == null || (maxHours - minHours) * 60 >= 1) return assessment;
  const meets = minutes >= wholeMinuteBounds(minHours, maxHours).minMinutes && minutes <= maxHours * 60 + MINUTE_EPSILON;
  return meets ? { position: 'in_range', deviationHours: 0 } : assessment;
}

export function planDriverMonth(config: DriverPlanConfig, inputs: DriverMonthInputs): DriverMonthPlan {
  const isOwner = config.employmentType === 'company_owner';
  const { range, unavailable } = planningRange(config, isOwner);
  const explicitHours = inputs.settings.monthlyHoursByDriver?.[config.id];
  const hasExplicitHours = explicitHours !== undefined && Number.isFinite(explicitHours) && explicitHours >= 0;
  const salaryProblems = new Set(['missing_min_salary', 'missing_max_salary', 'min_salary_above_max']);
  const targetRange = hasExplicitHours
    ? {
        ...range,
        minHours: explicitHours!, maxHours: explicitHours!, effectiveMaxHours: explicitHours!,
        problems: range.problems.filter(problem => !salaryProblems.has(problem)),
        usable: range.problems.filter(problem => !salaryProblems.has(problem)).length === 0,
      }
    : (() => {
        const bounds = salaryBounds(config);
        return inputs.settings.monthlyHourTargets
          ? {
              ...range,
              minHours: salaryHoursAfterPremiumDeduction(bounds.minSalary!, config.hourlyRate!, inputs.settings.monthlyHourTargets),
              maxHours: salaryHoursAfterPremiumDeduction(bounds.maxSalary!, config.hourlyRate!, inputs.settings.monthlyHourTargets),
              effectiveMaxHours: isOwner ? null : salaryHoursAfterPremiumDeduction(bounds.maxSalary!, config.hourlyRate!, inputs.settings.monthlyHourTargets),
            }
          : range;
      })();
  // Uber/Reidey earnings are financial input only. They must never decide whether a
  // contracted driver gets planned hours: salary, work windows and confirmed notes
  // decide that. A zero-earning day is still a valid work day for simulation.
  const { window, problem: windowProblem } = resolveWindow(config);
  const activeDays = inputs.uberActiveDays.get(config.id);
  const uberDetail: UberDriverDetail = activeDays ? 'daily' : inputs.uberWeeklyOnly.has(config.id) ? 'weekly_only' : 'none';
  const realDays = inputs.realTripDays?.get(config.id);
  const required = inputs.requiredDays?.get(config.id) ?? [];
  const notes = inputs.notes.get(config.id) ?? [];
  // One predicate for what blocks, shared with the placement check
  // (`noteVerdict`): confirmed and not rejected. The rest of the blocking notes
  // are review only.
  const confirmed = notes.filter(blocksInSimulation);
  const unconfirmed = notes.filter(n => n.note_planning_behavior === 'exclude_from_plan' && !blocksInSimulation(n));
  const ref = (n: StructuredNote): PlanNoteRef => ({ id: n.id, type: n.note_type });
  const exclusionsOf = (n: StructuredNote) => noteExclusions(n, inputs.settings);

  // Cut to the chosen days: the hours range is spread, and the week cap counted, over them alone.
  const calendar = calendarDaysOfMonth(inputs.year, inputs.month).filter(day => dayInRange(day, inputs.range));
  const windows = window
    ? windowsOfMonth(window, inputs).filter(w => dayInRange(w.date, inputs.range))
    : calendar.map(date => ({ date, startMs: null, endMs: null }));

  const discrepancies: DriverDiscrepancy[] = noteConflicts(confirmed, notes.filter(n => n.note_planning_behavior === 'must_include_in_plan'), calendar, inputs.settings);
  // This driver's own real trips' busy instants, per operating day, each cut by his rest. Another driver's trip cuts nothing here.
  const realBusyByDay = realTripBusyByDay((inputs.realTrips ?? []).filter(t => t.driverId === config.id), inputs.minDriverRestMinutes ?? 0);
  const days: DriverDayPlan[] = windows.map(w => {
    const isoWeekday = isoWeekdayOf(w.date);
    const day: DriverDayPlan = {
      date: w.date, isoWeekday, status: 'planned', windowStartMs: w.startMs, windowEndMs: w.endMs,
      capacityMinutes: 0, plannedMinutes: 0, uberActive: activeDays ? activeDays.has(w.date) : null,
      blockingNote: null, reviewNotes: [],
    };
    const allowed = config.allowedWeekdays;
    const requiredHere = required.filter(r => r.days.length === 1 && isOneDay(r) && r.days[0] === w.date);
    // A one-day must-include note opens its weekday (owner, 26.12.2026); a range opens none.
    if (allowed && allowed.length > 0 && !allowed.includes(isoWeekday) && requiredHere.length === 0) return { ...day, status: 'weekday_not_allowed' };
    if (realDays?.has(w.date) && !realBusyByDay.has(w.date)) {
      // We only know this day holds real trips, not when: block it entirely.
      const blocker = confirmed.find(n => intervalsOverlapDay(exclusionsOf(n), w.date, inputs.settings));
      if (blocker) {
        discrepancies.push({ kind: 'real_trips_on_unavailable_day', date: w.date, noteId: blocker.id ?? null, noteType: blocker.note_type });
      }
      return { ...day, status: 'real_trips' };
    }
    if (w.startMs == null || w.endMs == null) return { ...day, status: 'clock_unreadable' };

    // When the day's real trips have readable instants they cut the window instead (below).
    // Real trips cut the window: the shift must lie in a free stretch between
    // them, each cut by the driver's rest (§4, owner 28.12.2026). The largest
    // free stretch wins, so the driver still gets one shift around the real
    // trips; with no readable instants the day is not cut and is not blocked.
    let start = w.startMs;
    let end = w.endMs;
    const busy = realBusyByDay.get(w.date) ?? [];
    if (busy.length > 0) {
      // Segments: before the first, between each pair, after the last.
      const segments: { start: number; end: number }[] = [];
      let segStart = w.startMs;
      for (const b of [...busy].sort((a, b2) => a.start - b2.start)) {
        if (b.start > segStart) segments.push({ start: segStart, end: b.start });
        segStart = Math.max(segStart, b.end);
      }
      if (segStart < w.endMs) segments.push({ start: segStart, end: w.endMs });
      if (segments.length > 0) {
        const requiredFrom = Math.min(...requiredHere.filter(r => r.fromMs !== null).map(r => r.fromMs as number), Infinity);
        const requiredTo = Math.max(...requiredHere.filter(r => r.toMs !== null).map(r => r.toMs as number), -Infinity);
        const overlapsRequiredReal = requiredFrom !== Infinity
          && busy.some(b => b.start < requiredTo && b.end > requiredFrom);
        // Keep the whole window when the required control window contains a
        // real ride. The scheduler will create simulated rides on both sides.
        if (overlapsRequiredReal) {
          start = w.startMs;
          end = w.endMs;
        } else {
          const covering = requiredFrom !== Infinity
            ? segments.filter(s => s.start <= requiredFrom && requiredTo <= s.end)
            : [];
          const best = covering[0] ?? segments.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
          start = best.start;
          end = best.end;
        }
      }
    }
    // A blocking note still cuts the window; the block wins over the real trip
    // when they overlap, and the discrepancy says so for a person to settle.
    if (requiredHere.length > 0) ({ start, end } = widenForRequired(start, end, requiredHere, w.date, inputs.settings));
    // A real imported ride inside a valid control window is evidence that the
    // driver was present there. Do not remove that window as an absence before
    // the full-month builder gets a chance to build the simulated parts around
    // the imported ride; otherwise the planner silently moves the duty to a
    // later work-window slot.
    const blockingHere = confirmed.filter(n => exclusionsOf(n).some(iv => iv.start < end && iv.end > start &&
      !busy.some(real => real.start < iv.end && real.end > iv.start)));
    day.reviewNotes = unconfirmed.filter(n => exclusionsOf(n).some(iv => iv.start < end && iv.end > start)).map(ref);
    if (blockingHere.length > 0) {
      day.blockingNote = ref(blockingHere[0]);
      const free = freeStretch(start, end, blockingHere.flatMap(n => exclusionsOf(n)));
      if (!free) return { ...day, status: 'absent', windowStartMs: null, windowEndMs: null };
      start = free.start;
      end = free.end;
      // A blocking note that also covers real trips: a person has to look.
      if (busy.some(b => b.start < end && b.end > start)) {
        discrepancies.push({ kind: 'real_trips_on_unavailable_day', date: w.date, noteId: day.blockingNote.id, noteType: day.blockingNote.type });
      }
    }
    // A stop over two hours leaves the day on either side of it; when that leaves less than a
    // shift the window stays whole and the placement reports it (a note never empties its day).
    // A stop that began on another operating day is cut out of this one whatever its length: it is kept free here too (review 26.12.2026, point 16).
    // A long stop of this day is read from the stops too, so a range note's long stop is cut out as well (point 18);
    // `requiredHere` holds one-day notes only, and the join below then only removes doubles.
    const reaching = [...(inputs.stopSpans?.entries() ?? [])]
      .flatMap(([startDay, list]) => list.filter(x => startDay !== w.date || x.endMs - x.startMs > LONG_STOP_MINUTES * 60_000))
      .filter(x => x.startMs < end && x.endMs > start).map(x => ({ start: x.startMs, end: x.endMs }));
    const longStops = [...requiredHere.filter(isLongStop).map(r => ({ start: r.fromMs!, end: r.toMs! })), ...reaching]
      // A real ride inside a control window is the evidence for that window;
      // cutting the long stop out here would discard the bridge we just kept
      // and move the simulated duty to the next available hours.
      .filter(x => !busy.some(real => real.start < x.end && real.end > x.start))
      .filter((x, i, all) => all.findIndex(y => y.start === x.start && y.end === x.end) === i);
    if (longStops.length > 0) {
      const free = freeStretch(start, end, longStops);
      if (free && Math.floor((free.end - free.start) / 60_000) >= MIN_DAY_MINUTES) ({ start, end } = free);
    }
    const length = Math.floor((end - start) / 60_000);
    if (length < MIN_DAY_MINUTES) {
      return { ...day, status: day.blockingNote ? 'absent' : 'window_too_short', windowStartMs: start, windowEndMs: end };
    }
    return { ...day, windowStartMs: start, windowEndMs: end, capacityMinutes: dayCapacityMinutes(length) };
  });

  // The week cap is part of what the days can hold, so a cut it forces is a
  // discrepancy row and never a silent shortfall.
  const weekCaps = capByWeek(days.map(d => d.date), days.map(d => d.capacityMinutes));
  const capacityMinutes = weekCaps.reduce((s, c) => s + c, 0);
  const base = {
    driverId: config.id, driverName: config.name, employmentType: config.employmentType, isOwner, range, window, uberDetail,
    days, targetMinutes: null as number | null, capacityMinutes, discrepancies,
    ...(config.fullSalary ? { fullSalary: unavailable ? 'unavailable' as const : 'computed' as const } : {}),
    printed: {
      salaryRatio: config.salaryRatio, targetSalary: config.targetSalary, targetMonthlyHours: config.targetMonthlyHours,
      maxMonthlyHours: config.maxMonthlyHours, hourlyRate: config.hourlyRate, ...salaryBounds(config),
    },
  };

  if (config.status !== 'active') return notPlannedPlan(base, 'inactive', isOwner);
  if (config.planningEnabled === false) return notPlannedPlan(base, 'planning_disabled', isOwner);
  // Ahead of the configuration: no income, no hours to plan, whatever the rate or window say.
  const problems = [
    ...(!hasExplicitHours && unavailable ? ['full_salary_unavailable' as const] : []),
    ...targetRange.problems,
    ...(windowProblem ? [windowProblem] : []),
  ];
  if (!targetRange.usable || problems.length > 0 || targetRange.minHours == null) {
    return notPlannedPlan({ ...base, discrepancies: [{ kind: 'configuration_required', problems }, ...discrepancies] }, 'configuration_required', isOwner);
  }

  base.range = targetRange;
  const { minMinutes, targetMinutes } = wholeMinuteBounds(targetRange.minHours!, isOwner ? null : targetRange.effectiveMaxHours);
  base.targetMinutes = targetMinutes;
  const open = days.map((d, i) => ({ d, i })).filter(x => x.d.status === 'planned');
  if (open.length === 0) return notPlannedPlan(base, 'no_eligible_day', isOwner);

  // Uber says the driver drove on a day the Drivers page or a note takes away.
  // Reported, never planned over: the day's money stays with the import.
  for (const day of days) {
    if (day.uberActive && day.status !== 'planned') {
      discrepancies.push({ kind: 'uber_activity_on_unavailable_day', date: day.date, dayStatus: day.status });
    }
  }

  if (capacityMinutes < minMinutes) discrepancies.push({ kind: 'capacity_below_minimum', minMinutes, capacityMinutes });
  else if (capacityMinutes < targetMinutes) discrepancies.push({ kind: 'target_cut_to_capacity', targetMinutes, capacityMinutes });
  const goal = Math.min(targetMinutes, capacityMinutes);
  if (goal < MIN_DAY_MINUTES) discrepancies.push({ kind: 'target_below_one_shift', targetMinutes: goal });

  // Even spread; when that would leave a day under the floor, fewer days, spread over the month.
  const caps = open.map(x => weekCaps[x.i]);
  let chosen = open.map((_, k) => k);
  let minutes = spreadMinutes(caps, goal);
  if (minutes.some(m => m < MIN_DAY_MINUTES)) {
    const k = Math.floor(goal / MIN_DAY_MINUTES);
    const kk = Math.min(k, open.length);
    chosen = k > 0 ? evenlyChosen(open.length, kk) : [];
    minutes = spreadMinutes(chosen.map(k2 => caps[k2]), goal);
    const groups = requiredGroups(required, open.map(x => x.d.date));
    if (k > 0 && groups.length > 0) {
      const wanted = chooseDays(open.length, kk, groups);
      const wantedMinutes = spreadMinutes(wanted.map(k2 => caps[k2]), goal);
      // Never trade the month's minutes for a note: a choice that leaves a day under the floor is not taken.
      if (!wantedMinutes.some(m => m < MIN_DAY_MINUTES) && sum(wantedMinutes) === sum(minutes)) { chosen = wanted; minutes = wantedMinutes; }
    }
  }
  const reserve = windowReserve(required, open.map(x => x.d.date), caps);
  if (reserve > 0 && goal - reserve < chosen.length * MIN_DAY_MINUTES) {
    const groups = requiredGroups(required, open.map(x => x.d.date));
    // Never fewer days than notes: then `chooseDays` always finds a day to give up, and no note loses its own.
    const k = Math.max(Math.floor((goal - reserve) / MIN_DAY_MINUTES), Math.min(groups.length, chosen.length));
    const fewer = k < chosen.length ? chooseDays(open.length, k, groups) : chosen;
    const longer = spreadMinutes(fewer.map(k2 => caps[k2]), goal);
    // The month's minutes come first here too: fewer days that cannot hold them all are not taken.
    if (!longer.some(m => m < MIN_DAY_MINUTES) && sum(longer) === sum(minutes)) { chosen = fewer; minutes = longer; }
  }
  // The base spread water-fills, so every worked day came out with nearly the
  // same minutes. When the run gives a seed, vary the minutes day to day - same
  // monthly total, same floor, same week cap - so a month is not the same shift
  // repeated. No seed (the pure plan tests) keeps the flat base. The ceiling is
  // each day's OWN capacity (its raw window cap, up to 480), not the ~411/day
  // share capByWeek divided the week cap into: with the share as the ceiling a
  // capacity-bound driver had no headroom and every day stayed flat. The week
  // keys keep every transfer inside one ISO week, so the 2880-minute week cap
  // holds even though the ceiling is now the full day cap.
  if (inputs.seed !== undefined) {
    const ceilings = chosen.map(k2 => open[k2].d.capacityMinutes);
    const weekKeys = chosen.map(k2 => isoWeekStart(open[k2].d.date));
    const rng = createRng(fnv1a32(`${inputs.seed}:driver-duration:${config.id}`));
    minutes = varyDurations(minutes, ceilings, MIN_DAY_MINUTES, rng, weekKeys);
  }
  // A range note's short stop counts on a chosen day only when it begins there and lies inside that day's window.
  const shortStopsInWindow = new Map(chosen.map(k2 => open[k2].d).map(d => [d.date, (inputs.stopSpans?.get(d.date) ?? []).filter(x =>
    x.endMs - x.startMs <= LONG_STOP_MINUTES * 60_000 && d.windowStartMs !== null && d.windowEndMs !== null
    && x.startMs >= d.windowStartMs && x.endMs <= d.windowEndMs)]));
  minutes = raiseStopDays(minutes, chosen.map(k2 => open[k2].d.date), chosen.map(k2 => caps[k2]), required, shortStopsInWindow, chosen.map(k2 => isoWeekStart(open[k2].d.date)));
  const plannedByIndex = new Map(chosen.map((k2, j) => [open[k2].i, minutes[j]]));
  const plannedDays = days.map((d, i) => {
    if (d.status !== 'planned') return d;
    const m = plannedByIndex.get(i) ?? 0;
    return m >= MIN_DAY_MINUTES ? { ...d, plannedMinutes: m } : { ...d, status: 'not_needed' as const, plannedMinutes: 0 };
  });
  const plannedMinutes = plannedDays.reduce((s, d) => s + d.plannedMinutes, 0);
  return {
    ...base, days: plannedDays, targetMinutes, planned: true, notPlannedReason: null, plannedMinutes,
    assessment: assessPlanMinutes(plannedMinutes, targetRange, isOwner),
  };
}

/**
 * The two Uber inputs of the plan, read off `readUberMonth`.
 *
 * A day counts as active when Uber reported a fare (`umsatz`) or a trip on it.
 * A driver Uber reported per day is held to those days, except inside a period
 * Uber reported only as a total: the total says he drove some days of that
 * period and not which, so none of them is taken away. A driver Uber reported
 * only as period totals is `weekly_only`, and his days are not restricted.
 */
export function uberActivity(uber: Pick<UberMonthImport, 'days' | 'periods'>): {
  activeDays: Map<string, Set<string>>;
  weeklyOnly: Set<string>;
} {
  const activeDays = new Map<string, Set<string>>();
  for (const day of uber.days) {
    const set = activeDays.get(day.driverId) ?? new Set<string>();
    if (day.figures.umsatzCents > 0 || (day.figures.tripCount ?? 0) > 0) set.add(day.date);
    activeDays.set(day.driverId, set);
  }
  const weeklyOnly = new Set<string>();
  for (const period of uber.periods) {
    const set = activeDays.get(period.driverId);
    if (!set) {
      weeklyOnly.add(period.driverId);
      continue;
    }
    for (let day = period.periodStart; day <= period.periodEnd; day = shiftDate(day, 1)) set.add(day);
  }
  return { activeDays, weeklyOnly };
}
