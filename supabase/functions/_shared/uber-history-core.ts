/**
 * The decisions of "Uber history rebuilt by day", with no I/O.
 *
 * Imports nothing from Deno, npm: or jsr:, so vitest runs it in Node; the Deno
 * half is uber-history-delivery.ts.
 *
 * ─── What is measured ────────────────────────────────────────────────────────
 *
 * How far back Reidey still answers for a company. The walk goes from the
 * newest week backwards, one Reidey call per week, and is resumable: the state
 * is a small JSON object the database keeps after every probe, so a tick that
 * runs out of time loses nothing.
 *
 * It stops after `MEASURE_EMPTY_WEEKS` weeks without data in a row, or at the
 * floor of `MEASURE_FLOOR_WEEKS` weeks. Weeks at or newer than the oldest week
 * the company already stores do not count as empty: a gap inside what we hold
 * proves nothing about how far Uber reaches, while an empty stretch older than
 * everything we hold is the best evidence there is that the history ended.
 *
 * ─── What a probe says ───────────────────────────────────────────────────────
 *
 * `data` and `empty` are answers. `refused` is Reidey saying it could not read
 * Uber for that stretch: it counts as not-data and the walk goes on. `abort` is
 * a problem with the connection or with Reidey itself: nothing is recorded and
 * the company is tried again on a later tick, because recording it would turn
 * an outage into "Uber has no history".
 */
import { addDaysIso, isIsoDate, mondayOf, type UberDriverEarnings, type UnmatchedEarner } from './uber-earnings-core.ts';

export const MEASURE_EMPTY_WEEKS = 8;
export const MEASURE_FLOOR_WEEKS = 104;
export const MAX_PROBES_KEPT = 120;
/** The database refuses a measure state above 65536 bytes; 120 probes are a few KiB. */
export const MAX_STATE_BYTES = 65_536;

export type ProbeResult = 'data' | 'empty' | 'refused';

export interface MeasureProbe { monday: string; result: ProbeResult; drivers: number }

export interface MeasureState {
  v: 1;
  /** The next Monday to probe. */
  cursor: string;
  floor: string;
  oldestStored: string | null;
  emptyRun: number;
  oldestData: string | null;
  probes: MeasureProbe[];
}

export function startMeasure(stageEndNow: string, oldestStoredMonday: string | null): MeasureState {
  const cursor = mondayOf(stageEndNow);
  return {
    v: 1,
    cursor,
    floor: addDaysIso(cursor, -7 * MEASURE_FLOOR_WEEKS),
    oldestStored: oldestStoredMonday,
    emptyRun: 0,
    oldestData: null,
    probes: [],
  };
}

export function isMeasureDone(state: MeasureState): boolean {
  return state.cursor < state.floor || state.emptyRun >= MEASURE_EMPTY_WEEKS;
}

export interface ProbeRange { monday: string; from: string; to: string }

/** The next week to ask for, clipped to the last day that is staged; null when done. */
export function nextProbe(state: MeasureState, stageEnd: string): ProbeRange | null {
  if (isMeasureDone(state)) return null;
  const monday = state.cursor;
  const sunday = addDaysIso(monday, 6);
  return { monday, from: monday, to: sunday < stageEnd ? sunday : stageEnd };
}

/** The state after one answered probe. A Monday that is not the cursor changes nothing. */
export function recordProbe(state: MeasureState, monday: string, result: ProbeResult, drivers: number): MeasureState {
  if (monday !== state.cursor) return state;
  const isData = result === 'data';
  const olderThanStored = state.oldestStored === null || monday < state.oldestStored;
  const probes = [...state.probes, { monday, result, drivers }].slice(-MAX_PROBES_KEPT);
  return {
    ...state,
    cursor: addDaysIso(monday, -7),
    emptyRun: isData ? 0 : state.emptyRun + (olderThanStored ? 1 : 0),
    oldestData: isData ? monday : state.oldestData,
    probes,
  };
}

/** The oldest Monday with data, or null: Uber returned nothing. */
export function measureOutcome(state: MeasureState): string | null {
  return state.oldestData;
}

const PROBE_RESULTS: ReadonlySet<unknown> = new Set(['data', 'empty', 'refused']);

function isMonday(value: unknown): value is string {
  return isIsoDate(value) && mondayOf(value) === value;
}

function isProbe(raw: unknown): raw is MeasureProbe {
  const p = raw as MeasureProbe | null;
  return typeof p === 'object' && p !== null && isMonday(p.monday)
    && PROBE_RESULTS.has(p.result) && Number.isInteger(p.drivers) && p.drivers >= 0;
}

/** A state read back from the database, or null when it is not one this build wrote. */
export function parseMeasureState(raw: unknown): MeasureState | null {
  const s = raw as MeasureState | null;
  if (typeof s !== 'object' || s === null || s.v !== 1) return null;
  if (!isMonday(s.cursor) || !isMonday(s.floor)) return null;
  if (s.oldestStored !== null && !isMonday(s.oldestStored)) return null;
  if (s.oldestData !== null && !isMonday(s.oldestData)) return null;
  if (!Number.isInteger(s.emptyRun) || s.emptyRun < 0) return null;
  if (!Array.isArray(s.probes) || s.probes.length > MAX_PROBES_KEPT || !s.probes.every(isProbe)) return null;
  return s;
}

// ─── Classifying Reidey's answer ─────────────────────────────────────────────

/** What delivery hands over: the shape of uber-pull-delivery's Fetched, without its import. */
export type EarningsAnswer =
  | { ok: true; drivers: readonly UberDriverEarnings[]; unmatched: readonly UnmatchedEarner[] }
  | { ok: false; outcome: string; reason?: string; detail?: string | null };

export type ProbeClass =
  | { kind: 'data'; drivers: number }
  | { kind: 'empty' }
  | { kind: 'refused' }
  | { kind: 'abort' };

/**
 * The only Reidey refusals that mean "the content of this stretch": Uber
 * declined that stretch (`uber_error`), a figure in it could not be read
 * (`unreadable_amount`), or its answer passed the page cap (`too_many_pages`).
 *
 * It fails closed. A reason not named here, a missing reason, a connection
 * reason and every reason that could be systematic abort: `uber_graphql_error`,
 * `unexpected_response` and `bad_request` can come from a schema change or from
 * how we build the request, and then every day of a batch would come back the
 * same and be staged incomplete for good, exactly as `no_uber_session` did. An
 * abort costs one tick, because the next run asks again; a reason wrongly left
 * out delays a company and never moves money.
 */
const STRETCH_REFUSALS: ReadonlySet<string> = new Set([
  'uber_error', 'unreadable_amount', 'too_many_pages',
]);
/** A figure Reidey sent that we cannot read is Uber's problem with that stretch, not a broken link. */
const UNREADABLE_FIGURE = 'amount_invalid';

/**
 * An earner Reidey could not place still proves Uber had the week, so `data`
 * is "at least one driver or at least one unmatched earner".
 */
export function classifyProbe(answer: EarningsAnswer): ProbeClass {
  if (answer.ok) {
    const n = answer.drivers.length;
    return n > 0 || answer.unmatched.length > 0 ? { kind: 'data', drivers: n } : { kind: 'empty' };
  }
  if (answer.outcome === 'partner_refused') {
    return answer.reason !== undefined && STRETCH_REFUSALS.has(answer.reason) ? { kind: 'refused' } : { kind: 'abort' };
  }
  if (answer.outcome === 'partner_malformed') {
    return answer.detail === UNREADABLE_FIGURE ? { kind: 'refused' } : { kind: 'abort' };
  }
  return { kind: 'abort' };
}

// ─── Staging days, with a breaker ────────────────────────────────────────────

/**
 * Refused days in a row after which a company's run stages nothing more.
 * `uber_error` also carries Uber's rate limit (429), so even the allow-list
 * above can come back the same for every day of a batch.
 *
 * A day refused before the breaker opens is staged incomplete, and in this
 * release it stays incomplete: the database's `next_stage_days` offers only
 * days not yet staged, so it is never asked again, and every week holding it
 * stays held (an incomplete day moves nothing). The days after the breaker
 * opened are not staged and are asked on the next run. Re-asking incomplete
 * days is the next change, and it is the one that ends this.
 */
export const REFUSED_DAYS_IN_A_ROW_LIMIT = 3;

/** One company's count within one run. A day with data or an empty day resets it. */
export interface StageBreaker { refusedInARow: number }

/** What staging one day ended in: stored complete, stored incomplete (refused), or the run stops. */
export type StagedDay = 'complete' | 'incomplete' | 'stop';

/**
 * Stages `days` in order through `stageDay`. `tripped` means the breaker
 * opened: the last `REFUSED_DAYS_IN_A_ROW_LIMIT` days were all refused, and
 * the caller stages nothing more for this company in this run.
 */
export async function stageInOrder(
  days: readonly string[], breaker: StageBreaker, stageDay: (day: string) => Promise<StagedDay>,
): Promise<'continue' | 'stop' | 'tripped'> {
  for (const day of days) {
    const got = await stageDay(day);
    if (got === 'stop') return 'stop';
    breaker.refusedInARow = got === 'incomplete' ? breaker.refusedInARow + 1 : 0;
    if (breaker.refusedInARow >= REFUSED_DAYS_IN_A_ROW_LIMIT) return 'tripped';
  }
  return 'continue';
}

// ─── The run's clock ─────────────────────────────────────────────────────────

/** No new Reidey call starts at or after the deadline; a call already running may finish. */
export function canStartCall(nowMs: number, deadlineMs: number): boolean {
  return nowMs < deadlineMs;
}

// ─── What to do with a company ───────────────────────────────────────────────

export type HistoryPhase = 'measure' | 'stage' | 'wait_approval' | 'apply' | 'done';
export type HistoryAction = 'measure' | 'stage' | 'apply' | 'nothing' | 'skip';

export interface HistoryState {
  phase: HistoryPhase;
  stageEndNow: string;
  oldestStoredMonday: string | null;
  measureState: unknown;
  nextStageDays: string[];
}

const PHASES: ReadonlySet<unknown> = new Set(['measure', 'stage', 'wait_approval', 'apply', 'done']);

function dateOrNull(value: unknown): string | null {
  return isIsoDate(value) ? value : null;
}

/** The answer of public.uber_history_state, or null for a refusal or a shape this build does not know. */
export function parseHistoryState(raw: unknown): HistoryState | null {
  const a = raw as Record<string, unknown> | null;
  if (typeof a !== 'object' || a === null || a.ok !== true || !PHASES.has(a.phase)) return null;
  const stageEndNow = dateOrNull(a.stage_end_now);
  if (stageEndNow === null) return null;
  const days = Array.isArray(a.next_stage_days) ? a.next_stage_days.filter(isIsoDate) : [];
  return {
    phase: a.phase as HistoryPhase,
    stageEndNow,
    oldestStoredMonday: dateOrNull(a.oldest_stored_monday),
    measureState: a.measure_state ?? null,
    nextStageDays: days,
  };
}

/** wait_approval and done are the owner's and root's to move, never this job's. */
export function actionFor(phase: HistoryPhase): HistoryAction {
  switch (phase) {
    case 'measure': return 'measure';
    case 'stage': return 'stage';
    case 'apply': return 'apply';
    default: return 'nothing';
  }
}

/** The state a measure resumes from: the stored one, or a fresh walk when there is none or it is unreadable. */
export function measureStateFor(state: HistoryState): MeasureState {
  return parseMeasureState(state.measureState) ?? startMeasure(state.stageEndNow, state.oldestStoredMonday);
}

/** The state after Reidey's answer for `monday`, or null for an abort: nothing is recorded then. */
export function applyProbeAnswer(state: MeasureState, monday: string, answer: EarningsAnswer): MeasureState | null {
  const c = classifyProbe(answer);
  if (c.kind === 'abort') return null;
  return recordProbe(state, monday, c.kind, c.kind === 'data' ? c.drivers : 0);
}
