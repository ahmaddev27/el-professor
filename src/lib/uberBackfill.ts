/**
 * The earnings leg of the one-button import: every day Uber holds for the fleet,
 * from its first earnings to the last completed operating day, one income row
 * set per driver per day.
 *
 * ## Why it runs in the browser, in small pieces
 *
 * The edge runtime ends a worker at 60 s (`workerTimeoutMs`, main/index.ts), and
 * roughly 190 days of Uber data is hundreds of calls. So no single request tries:
 * each asks `uber-earnings-pull` for at most three days (`MAX_DAY_MODE_DAYS`) and
 * writes them with `income_import_uber` in the caller's own session, exactly as
 * the Umsätze dialog does. Pieces are sequential, with a pause between them.
 *
 * ## Resume without a progress table: the days Uber rows cover, holes included
 *
 * Every piece is one all-or-nothing transaction, so the income table itself is
 * the progress record. It is read as the SET OF DAYS the `uber` rows cover
 * (a weekly row covers seven, a daily one a single day), never as "the newest
 * row". Since 30.11.2026 a morning job writes the last seven completed days for
 * every connected company, so the newest row says nothing about what lies
 * before it: a company that never ran this import has a week of rows and
 * years of nothing, and one that ran it once has a hole between its last
 * import and the job's first day. The run therefore imports every day, from the
 * found beginning to the last completed one, that no row covers, and nothing
 * else. A day with no earnings writes no row, so it stays a hole and is asked
 * about again on the next click; that costs a call and never a duplicate row.
 *
 * The business weeks of a hole that hold hand-typed income are not imported,
 * for the reason below, and are reported (`manualSkipped`) so the operator
 * sees the stretch instead of a false "up to date"; the rest of the hole is.
 * Judged week by week, so one typed row does not keep years out.
 *
 * ## Where "the beginning" comes from
 *
 * It is found, not assumed: whole weeks are probed backwards from the last
 * completed day until `PROBE_EMPTY_WEEKS` weeks in a row hold nothing, and the
 * Monday of the oldest week that held something is the start. Data older than a
 * gap that long is not found; the limit is stated so it can be changed.
 *
 * ## What it never does
 *
 * It never replaces (`p_replace` is not sent), so the unique index and the
 * overlap check stay the only judges of a duplicate. It does not start when the
 * company has no Uber row yet and already has hand-typed income, because the
 * import does not refuse those and both sets would then stand, doubling the
 * salary basis; once Uber rows exist, the same rule is applied per business
 * week of each hole.
 *
 * ## An earner nobody linked gets a named home; an earner Reidey cannot place does not
 *
 * Two causes used to stop the import alike, and they are different things:
 *
 * - `unlinked_here`: Reidey sent the earner's money under its own driver id and
 *   we hold no link for that id (typically a driver who left the fleet and so is
 *   not in the roster the driver import reads, which can therefore never link
 *   them). The money exists and has an address. `deps.resolve` links the driver
 *   of the company with the same name, or creates an INACTIVE one, and the
 *   import goes on; every driver it created is reported on the outcome.
 * - `unmatched_at_reidey`: Reidey could not resolve the Uber earner to any
 *   driver of its own, so it sends NO money and no id for them. There is
 *   nothing to attach to a driver, and creating one would only hide that the
 *   earnings are missing. They used to stop the run, which protected nothing
 *   (no money was ever in play for them) and withheld every matched driver's
 *   history for good when the earner had left the fleet. Owner, 16.10.2026:
 *   the earnings must be pulled. So the run imports what Reidey sent and the
 *   outcome carries these earners (`unmatched`, with their trip counts) and the
 *   status `gap`, which is never a clean success: the money for them did not
 *   arrive and the operator is told so by name. Like the created drivers, the
 *   list survives a later piece failing.
 *
 * A figure BELOW ZERO is read. A refunded fare, a clawed-back promotion and a
 * reversed tip are rows with their sign (20261016170000), so the weekly totals
 * and the salary follow them. A negative CASH adjustment is not a row: it would
 * move the till, and whether it left the till is not known. It is listed on the
 * outcome (`skipped`, with the day) and makes the status `gap`, so it is never
 * dropped quietly.
 *
 * A gap is reported by the run that met it. Resume has no state, so a later
 * click that starts after those days does not see the earner again.
 */
import type { TranslationKey } from '../i18n';
import {
  addDaysIso,
  mondayOf,
  type UnmatchedEarner,
} from '../../supabase/functions/_shared/uber-earnings-core';
import { completedOperatingDay } from '../../supabase/functions/_shared/uber-pull-core';
import {
  buildImportRows,
  findUnlinked,
  skippedFigures,
  type SkippedFigure,
  type DriverLinks,
  type IncomeImportRow,
  type UnlinkedDriver,
  type WeekEarnings,
} from '../utils/uberEarningsImport';
import {
  coveredDays, findHoles, oldestDay, splitByManual,
  type DayRange, type PeriodRow,
} from './uberBackfillHoles';
import {
  driversWithoutDays, emptySplitReport, planSpans, rowsForSpan, sameCents,
  type SplitReport, type SplitResult, type WeekSpan, type WeeklyRow,
} from './uberBackfillSplit';

/** Weeks in a row with no earnings that end the backward search. */
export const PROBE_EMPTY_WEEKS = 8;
/** A stop, not a limit anyone should reach: ten years of weeks. */
export const MAX_PROBE_WEEKS = 520;
/** Days asked per request; equals `MAX_DAY_MODE_DAYS` in the shared core. */
export const DAYS_PER_PIECE = 3;

export type PullResult =
  | { ok: true; weeks: WeekEarnings[]; links: DriverLinks; unmatched: UnmatchedEarner[] }
  | { ok: false; reason: TranslationKey; detail?: string };

export type WriteResult =
  | { ok: true; inserted: number }
  | { ok: false; reason: TranslationKey; detail?: string };

/** What `partner_earners_resolve` did for the earners it was given. */
export type ResolveResult =
  | {
    ok: true;
    /** Drivers the call created (inactive), by the name now stored. */
    created: string[];
    /** Drivers of the company the earners were linked to by name. */
    linked: string[];
    /** Earners it could not place, with the name the partner gave. */
    skipped: string[];
  }
  | { ok: false; reason: TranslationKey; detail?: string };

/** The drivers an import made or matched on its own, for the operator to check. */
/** An Uber earner Reidey could not place: no earnings arrived for them. */
export interface UnmatchedGap {
  name: string;
  uberDriverUuid: string | null;
  /** Summed over the pieces that named them; null when Reidey sent no count. */
  trips: number | null;
}

export interface Findings {
  /** Weekly rows swapped for day rows, kept as they were, or corrected by Uber since. */
  split: SplitReport;
  /** Figures below zero that were not imported: `income.amount` cannot hold them. */
  skipped: SkippedFigure[];
  /** Earners for whom no earnings were imported. */
  unmatched: UnmatchedGap[];
  created: string[];
  linked: string[];
}

export interface BackfillState {
  /** The period of every Uber income row; empty when the company has none. */
  uberPeriods: PeriodRow[];
  /** The `date` of every income row somebody typed (`source IS NULL`). */
  manualDates: string[];
  /** The multi-day Uber rows, with the partner's driver id: the weeks still to be cut into days. */
  weeklyRows: WeeklyRow[];
}

export interface BackfillDeps {
  now(): Date;
  /** null when the income table could not be read: never treated as "empty". */
  readState(): Promise<BackfillState | null>;
  pull(from: string, to: string, granularity: 'week' | 'day'): Promise<PullResult>;
  write(rows: IncomeImportRow[]): Promise<WriteResult>;
  /** Swaps one business-week stretch's multi-day rows for these day rows, all or nothing. */
  splitWeek(from: string, to: string, rows: IncomeImportRow[]): Promise<SplitResult>;
  resolve(earners: UnlinkedDriver[]): Promise<ResolveResult>;
  sleep(ms: number): Promise<void>;
  shouldStop(): boolean;
}

export type BackfillProgress =
  | { phase: 'looking'; weeksChecked: number }
  | { phase: 'importing'; day: string; last: string; rows: number }
  | { phase: 'splitting'; from: string; to: string; done: number; total: number };

/** Missing stretches left alone because hand-typed income sits in their weeks. */
export interface ManualSkips {
  manualSkipped: DayRange[];
}

export type EarningsOutcome =
  | ({ status: 'done'; from: string; to: string; days: number; rows: number; resumed: boolean } & Findings & ManualSkips)
  /** Everything Reidey sent is imported, and at least one earner had nothing to import: not a clean success. */
  | ({ status: 'gap'; from: string; to: string; days: number; rows: number; resumed: boolean } & Findings & ManualSkips)
  | { status: 'nothing' }
  /** Not started, on purpose: the company has income of its own. */
  | { status: 'unavailable'; reason: TranslationKey }
  | ({ status: 'stopped'; through: string | null; rows: number } & Findings)
  | ({
    status: 'failed'; reason: TranslationKey; detail?: string;
    /** Last day this run imported, or null when nothing was written. */
    through: string | null; rows: number;
  } & Findings);

const NONE: Findings = { created: [], linked: [], unmatched: [], skipped: [], split: emptySplitReport() };
const freshFindings = (): Findings => ({ created: [], linked: [], unmatched: [], skipped: [], split: emptySplitReport() });

const sameEarner = (a: UnmatchedGap, b: UnmatchedEarner) =>
  a.uberDriverUuid !== null && b.uberDriverUuid !== null ? a.uberDriverUuid === b.uberDriverUuid : a.name === b.name;

/** Adds one piece's unmatched earners; an earner met again has their trips summed. */
function noteUnmatched(findings: Findings, earners: readonly UnmatchedEarner[]): void {
  for (const earner of earners) {
    const known = findings.unmatched.find(g => sameEarner(g, earner));
    if (!known) {
      findings.unmatched.push({ name: earner.name, uberDriverUuid: earner.uberDriverUuid, trips: earner.trips });
    } else if (earner.trips !== null) {
      known.trips = (known.trips ?? 0) + earner.trips;
    }
  }
}

const PAUSE_MS = 300;

const hasEarnings = (weeks: readonly WeekEarnings[], unmatched: readonly UnmatchedEarner[]) =>
  unmatched.length > 0 || buildImportRows(weeks).length > 0;

type Found = { ok: true; start: string | null } | { ok: false; outcome: EarningsOutcome };

/** Probes whole weeks backwards from `from`, a day known to be inside the first week asked. */
async function findStart(
  deps: BackfillDeps, from: string, report: (p: BackfillProgress) => void, findings: Findings = NONE,
): Promise<Found> {
  const through = from;
  let monday = mondayOf(from);
  let earliest: string | null = null;
  let empty = 0;
  for (let checked = 0; empty < PROBE_EMPTY_WEEKS && checked < MAX_PROBE_WEEKS; checked++) {
    if (deps.shouldStop()) return { ok: false, outcome: { status: 'stopped', through: null, rows: 0, ...findings } };
    report({ phase: 'looking', weeksChecked: checked });
    const sunday = addDaysIso(monday, 6);
    const pulled = await deps.pull(monday, sunday > through ? through : sunday, 'week');
    if (!pulled.ok) {
      return { ok: false, outcome: { status: 'failed', reason: pulled.reason, detail: pulled.detail, through: null, rows: 0, ...findings } };
    }
    if (hasEarnings(pulled.weeks, pulled.unmatched)) { earliest = monday; empty = 0; } else empty++;
    monday = addDaysIso(monday, -7);
    await deps.sleep(PAUSE_MS);
  }
  return { ok: true, start: earliest };
}

export async function runEarningsBackfill(
  deps: BackfillDeps, report: (p: BackfillProgress) => void = () => {},
): Promise<EarningsOutcome> {
  const state = await deps.readState();
  if (!state) return { status: 'failed', reason: 'import.earnings.stateUnreadable', through: null, rows: 0, ...NONE };
  const through = completedOperatingDay(deps.now());
  const covered = coveredDays(state.uberPeriods);
  const oldest = oldestDay(covered);
  if (oldest === null) return runFresh(deps, state, through, report);
  const findings = freshFindings();
  // Before the holes: a converted week is covered by its days, a kept one by its own row.
  if (await splitWeeklyRows(deps, state.weeklyRows, through, findings, report)) {
    return { status: 'stopped', through: null, rows: 0, ...findings };
  }
  const found = await findStart(deps, addDaysIso(oldest, -1), report, findings);
  if (!found.ok) return found.outcome;
  const holes = findHoles(covered, found.start ?? oldest, through);
  const { toImport, manualSkipped } = splitByManual(holes, state.manualDates);
  return importHoles(deps, toImport, through, true, manualSkipped, report, findings);
}

async function runFresh(
  deps: BackfillDeps, state: BackfillState, through: string, report: (p: BackfillProgress) => void,
): Promise<EarningsOutcome> {
  if (state.manualDates.length > 0) return { status: 'unavailable', reason: 'import.earnings.manualExists' };
  const found = await findStart(deps, through, report);
  if (!found.ok) return found.outcome;
  if (found.start === null) return { status: 'nothing' };
  return importHoles(deps, [{ from: found.start, to: through }], through, false, [], report, freshFindings());
}

async function importHoles(
  deps: BackfillDeps, holes: readonly DayRange[], through: string, resumed: boolean,
  manualSkipped: DayRange[], report: (p: BackfillProgress) => void, drivers: Findings,
): Promise<EarningsOutcome> {
  let done: string | null = null;
  let rowCount = 0;
  let days = 0;
  for (const hole of holes) {
    for (let day = hole.from; day <= hole.to; day = addDaysIso(day, DAYS_PER_PIECE)) {
      if (deps.shouldStop()) return { status: 'stopped', through: done, rows: rowCount, ...drivers };
      const reach = addDaysIso(day, DAYS_PER_PIECE - 1);
      const last = reach > hole.to ? hole.to : reach;
      report({ phase: 'importing', day, last, rows: rowCount });
      const piece = await importPiece(deps, day, last, drivers);
      if (!piece.ok) {
        return { status: 'failed', reason: piece.reason, detail: piece.detail, through: done, rows: rowCount, ...drivers };
      }
      rowCount += piece.rows;
      days += piece.days;
      done = last;
      await deps.sleep(PAUSE_MS);
    }
  }
  const clean = drivers.unmatched.length === 0 && drivers.skipped.length === 0 && manualSkipped.length === 0
    && drivers.split.kept.length === 0;
  const from = holes[0]?.from ?? through;
  return { status: clean ? 'done' : 'gap', from, to: through, days, rows: rowCount, resumed, ...drivers, manualSkipped };
}

type Piece =
  | { ok: true; rows: number; days: number }
  | { ok: false; reason: TranslationKey; detail?: string };

/**
 * Gives the earners with no link a driver and records what that made. A driver
 * created here stays created even when a later piece fails, so it is added to
 * `drivers` the moment the database answers.
 */
async function placeUnlinked(
  deps: BackfillDeps, unlinked: UnlinkedDriver[], drivers: Findings,
): Promise<Extract<Piece, { ok: false }> | null> {
  const resolved = await deps.resolve(unlinked);
  if (!resolved.ok) return resolved;
  drivers.created.push(...resolved.created);
  drivers.linked.push(...resolved.linked);
  if (resolved.skipped.length === 0) return null;
  return { ok: false, reason: 'import.earnings.unresolved', detail: resolved.skipped.join(', ') };
}

async function importPiece(
  deps: BackfillDeps, from: string, to: string, drivers: Findings,
): Promise<Piece> {
  const pulled = await deps.pull(from, to, 'day');
  if (!pulled.ok) return pulled;
  noteUnmatched(drivers, pulled.unmatched);
  drivers.skipped.push(...skippedFigures(pulled.weeks));
  const unlinked = findUnlinked(pulled.weeks, pulled.links);
  if (unlinked.length > 0) {
    const refused = await placeUnlinked(deps, unlinked, drivers);
    if (refused) return refused;
  }
  const rows = buildImportRows(pulled.weeks);
  const days = pulled.weeks.length;
  if (rows.length === 0) return { ok: true, rows: 0, days };
  const written = await deps.write(rows);
  return written.ok ? { ok: true, rows: written.inserted, days } : written;
}

type SpanPull =
  | { ok: true; rows: IncomeImportRow[]; skipped: SkippedFigure[] }
  | { ok: false; reason: TranslationKey; detail?: string }
  | 'stopped';

/** The span's days, asked for in pieces of at most `DAYS_PER_PIECE`, the way the hole filler asks. */
async function pullSpanRows(deps: BackfillDeps, span: WeekSpan): Promise<SpanPull> {
  const rows: IncomeImportRow[] = [];
  const skipped: SkippedFigure[] = [];
  for (let day = span.from; day <= span.to; day = addDaysIso(day, DAYS_PER_PIECE)) {
    if (deps.shouldStop()) return 'stopped';
    const reach = addDaysIso(day, DAYS_PER_PIECE - 1);
    const pulled = await deps.pull(day, reach > span.to ? span.to : reach, 'day');
    if (!pulled.ok) return pulled;
    rows.push(...buildImportRows(pulled.weeks));
    skipped.push(...skippedFigures(pulled.weeks));
  }
  return { ok: true, rows, skipped };
}

/**
 * One stretch: pull its days, then one all-or-nothing call. A stretch that
 * cannot be converted is kept as it is and reported; the run goes on.
 */
async function splitSpan(deps: BackfillDeps, span: WeekSpan, findings: Findings): Promise<'stopped' | 'next'> {
  const { from, to } = span;
  const keep = (reason: TranslationKey, detail?: string) => {
    findings.split.kept.push({ from, to, reason, ...(detail ? { detail } : {}) });
    return 'next' as const;
  };
  const pulled = await pullSpanRows(deps, span);
  if (pulled === 'stopped') return 'stopped';
  if (!pulled.ok) return keep(pulled.reason, pulled.detail);
  const rows = rowsForSpan(pulled.rows, span);
  if (rows.length === 0) return keep('import.earnings.split.noDays');
  const result = await deps.splitWeek(from, to, rows);
  if (!result.ok) return keep(result.reason, result.detail);
  findings.split.converted++;
  findings.skipped.push(...pulled.skipped);
  if (!sameCents(result.before, result.after)) findings.split.changed.push({ from, to, before: result.before, after: result.after });
  const left = driversWithoutDays(rows, span);
  if (left > 0) keep('import.earnings.split.someDrivers', String(left));
  return 'next';
}

/** True when the run was stopped. Oldest stretch first, so a stop leaves the newest as it was. */
async function splitWeeklyRows(
  deps: BackfillDeps, weekly: readonly WeeklyRow[], through: string,
  findings: Findings, report: (p: BackfillProgress) => void,
): Promise<boolean> {
  const { spans, kept } = planSpans(weekly, through);
  findings.split.kept.push(...kept);
  for (const [done, span] of spans.entries()) {
    if (deps.shouldStop()) return true;
    report({ phase: 'splitting', from: span.from, to: span.to, done, total: spans.length });
    if (await splitSpan(deps, span, findings) === 'stopped') return true;
    await deps.sleep(PAUSE_MS);
  }
  return false;
}
