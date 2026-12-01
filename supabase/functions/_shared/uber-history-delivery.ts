/**
 * The Deno half of "Uber history rebuilt by day": measure, stage, apply.
 *
 * The decisions are in uber-history-core.ts (pure, tested in Node); the rules
 * about which rows may be replaced are in the database (`uber_history_week`),
 * so the preview a dry run reports is what an apply does. Nothing here writes
 * income: staging stores what Reidey said for a day, apply is SQL.
 *
 * It rides the ten-minute tick that already runs the morning pull, after it,
 * with whatever is left of the request's time (`deadlineMs`). Every step is
 * resumable: a measure saves its state after every probe, a staged day is
 * stored on its own, an applied week is its own transaction. A company that
 * hits a connection problem stops for this run with nothing recorded and is
 * tried again next tick.
 *
 * History never creates or links a driver. The morning job runs first in every
 * tick and places today's earners; a person who left two years ago must not
 * become an active numbered driver. A key with no confirmed link is left alone
 * by the database and counted there.
 *
 * Logs and answers carry counts: no name, no key, no token.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { logFailure } from './otp-core.ts';
import {
  fetchEarnings, loadCandidates, MAX_PAGES, openToken, PAGE_SIZE, partnerContextOf,
  type Fetched, type PartnerContext,
} from './uber-pull-delivery.ts';
import { planDay } from './uber-pull-core.ts';
import {
  actionFor, applyProbeAnswer, canStartCall, classifyProbe, isMeasureDone, measureOutcome,
  measureStateFor, nextProbe, parseHistoryState, stageInOrder, type HistoryState, type MeasureState,
  type StageBreaker, type StagedDay,
} from './uber-history-core.ts';

const FN = 'notify-expiries';
const LOG_CONTEXT = { purpose: 'uber_history' };
/** A safety stop for the per-company loop, which each pass moves forward. */
const MAX_PASSES = 400;
const MAX_UNMATCHED = 100_000;

export type UberHistoryMode = 'dry_run' | 'send';

export interface UberHistoryReport {
  mode: UberHistoryMode;
  companies_scanned: number;
  /** Dry run: companies with a plan. Send: companies the run moved or looked at. */
  companies_planned: number;
  probes: number;
  measures_finished: number;
  days_staged: number;
  days_incomplete: number;
  weeks_applied: number;
  waiting_approval: number;
  finished: number;
  /** A company stopped for this run by a connection problem, nothing recorded. */
  stopped: number;
  /** A company whose staging stopped for this run after refused days in a row (REFUSED_DAYS_IN_A_ROW_LIMIT). */
  breaker_tripped: number;
  failed: number;
  /** Companies left for a later tick because the run's time was used. */
  deferred: number;
  /** Dry run only: one line of numbers per planned company. */
  items: Array<Record<string, unknown>>;
}

function emptyReport(mode: UberHistoryMode): UberHistoryReport {
  return {
    mode, companies_scanned: 0, companies_planned: 0, probes: 0, measures_finished: 0, days_staged: 0,
    days_incomplete: 0, weeks_applied: 0, waiting_approval: 0, finished: 0, stopped: 0, breaker_tripped: 0,
    failed: 0, deferred: 0, items: [],
  };
}

export async function runUberHistory(
  admin: SupabaseClient, mode: UberHistoryMode, deadlineMs: number,
): Promise<UberHistoryReport> {
  const report = emptyReport(mode);
  const ctx = partnerContextOf(admin);
  for (const companyId of await listCompanies(admin, report)) {
    if (mode === 'dry_run') { await reportCompany(admin, companyId, report); continue; }
    if (!canStartCall(Date.now(), deadlineMs)) { report.deferred += 1; continue; }
    try {
      await advanceCompany(ctx, companyId, deadlineMs, report);
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'history_company', { ...LOG_CONTEXT, company_id: companyId }, err);
    }
  }
  return report;
}

async function listCompanies(admin: SupabaseClient, report: UberHistoryReport): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const companies = await loadCandidates(admin, after);
    if (companies.length === 0) break;
    for (const c of companies) ids.push(c.company_id);
    after = companies[companies.length - 1].company_id;
    if (companies.length < PAGE_SIZE) break;
  }
  report.companies_scanned = ids.length;
  return ids;
}

// ─── Dry run: the database's own report, nothing written ─────────────────────

const REPORT_NUMBERS = [
  'days_total', 'days_staged', 'days_with_data', 'days_incomplete', 'unmatched_total', 'hand_typed_in_range',
  // 20261130130000: the hand-typed copies the yes would remove, and what stays held.
  'hand_copy_rows', 'hand_copy_cents', 'hand_held_rows',
  // 20261201100000: weekly rows held because Uber's days do not sum to them, and the changed days.
  'multi_day_held_sum_differs', 'sum_differs_stored_cents', 'sum_differs_uber_cents',
  'changed_driver_days', 'changed_cents_before', 'changed_cents_after', 'largest_drop_cents',
  'driver_days_kept_reported_empty',
  'driver_days_kept_type_missing',
] as const;
const PREVIEW_NUMBERS = ['rows_deleted', 'rows_inserted', 'multi_day_converted'] as const;

function numbersOf(source: unknown, keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  const from = (source ?? {}) as Record<string, unknown>;
  for (const key of keys) if (typeof from[key] === 'number') out[key] = from[key] as number;
  return out;
}

async function reportCompany(admin: SupabaseClient, companyId: string, report: UberHistoryReport): Promise<void> {
  const { data, error } = await admin.rpc('uber_history_report', { p_company: companyId });
  if (error) { report.failed += 1; logFailure(FN, 'history_report', { ...LOG_CONTEXT, company_id: companyId }, error); return; }
  const a = data as Record<string, unknown> | null;
  if (a?.ok !== true || a.planned !== true) return;
  report.companies_planned += 1;
  report.items.push({
    company_id: companyId, phase: a.phase, had_uber_rows: a.had_uber_rows, approved: a.approved,
    oldest_day: a.oldest_day, stage_end: a.stage_end,
    ...numbersOf(a, REPORT_NUMBERS), preview: numbersOf(a.preview, PREVIEW_NUMBERS),
  });
}

// ─── Send: one company, as far as the time goes ──────────────────────────────

interface Run {
  ctx: PartnerContext;
  companyId: string;
  deadlineMs: number;
  report: UberHistoryReport;
  token: string | null;
  /** Refused days in a row for this company in this run; it lives as long as the run. */
  breaker: StageBreaker;
}

/** What one step tells the loop: carry on with a fresh state, or leave the company. */
type Step = 'continue' | 'stop';

async function advanceCompany(
  ctx: PartnerContext, companyId: string, deadlineMs: number, report: UberHistoryReport,
): Promise<void> {
  const run: Run = { ctx, companyId, deadlineMs, report, token: null, breaker: { refusedInARow: 0 } };
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const state = await readState(run);
    if (state === null) return;
    if (pass === 0) report.companies_planned += 1;
    const step = await stepFor(run, state);
    if (step === 'stop') return;
  }
}

async function readState(run: Run): Promise<HistoryState | null> {
  const { data, error } = await run.ctx.admin.rpc('uber_history_state', { p_company: run.companyId });
  if (error) throw new Error('uber_history_state failed');
  return parseHistoryState(data);
}

async function stepFor(run: Run, state: HistoryState): Promise<Step> {
  const action = actionFor(state.phase);
  if (action === 'nothing') {
    if (state.phase === 'wait_approval') run.report.waiting_approval += 1;
    else run.report.finished += 1;
    return 'stop';
  }
  if (!canStartCall(Date.now(), run.deadlineMs)) { run.report.deferred += 1; return 'stop'; }
  if (action === 'apply') return applyWeeks(run);
  if (!(await ensureToken(run))) { run.report.stopped += 1; return 'stop'; }
  return action === 'measure' ? measure(run, state) : stage(run, state);
}

async function ensureToken(run: Run): Promise<boolean> {
  if (run.token !== null) return true;
  const opened = await openToken(run.ctx, run.companyId);
  run.token = opened.value;
  return run.token !== null;
}

async function ask(run: Run, from: string, to: string): Promise<Fetched> {
  return fetchEarnings(run.ctx, run.companyId, run.token as string, from, to);
}

// ─── Measure ─────────────────────────────────────────────────────────────────

async function saveMeasure(run: Run, state: MeasureState): Promise<{ ok: boolean; done: boolean }> {
  const done = isMeasureDone(state);
  const { data, error } = await run.ctx.admin.rpc('uber_history_measure_save', {
    p_company: run.companyId, p_state: state, p_done: done, p_oldest_monday: done ? measureOutcome(state) : null,
  });
  if (error) throw new Error('uber_history_measure_save failed');
  return { ok: (data as { ok?: boolean } | null)?.ok === true, done };
}

async function measure(run: Run, state: HistoryState): Promise<Step> {
  let current = measureStateFor(state);
  // A state that was already complete is saved once more so the plan closes.
  while (true) {
    const range = nextProbe(current, state.stageEndNow);
    if (range === null) break;
    if (!canStartCall(Date.now(), run.deadlineMs)) { run.report.deferred += 1; return 'stop'; }
    const answer = await ask(run, range.from, range.to);
    const next = applyProbeAnswer(current, range.monday, answer);
    if (next === null) { run.report.stopped += 1; return 'stop'; }
    run.report.probes += 1;
    current = next;
    const saved = await saveMeasure(run, current);
    if (!saved.ok) return 'stop';
    if (saved.done) { run.report.measures_finished += 1; return 'continue'; }
  }
  const saved = await saveMeasure(run, current);
  if (saved.ok) run.report.measures_finished += 1;
  return saved.ok ? 'continue' : 'stop';
}

// ─── Stage ───────────────────────────────────────────────────────────────────

type DayFetch = { kind: 'staged'; fetched: Extract<Fetched, { ok: true }> } | { kind: 'incomplete' } | { kind: 'abort' } | { kind: 'deadline' };

/** One day from Reidey; a refusal is asked once more, and a second one stages the day incomplete. */
async function fetchStageDay(run: Run, day: string): Promise<DayFetch> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!canStartCall(Date.now(), run.deadlineMs)) return { kind: 'deadline' };
    const answer = await ask(run, day, day);
    const c = classifyProbe(answer);
    if (c.kind === 'abort') return { kind: 'abort' };
    if (answer.ok) return { kind: 'staged', fetched: answer };
  }
  return { kind: 'incomplete' };
}

/** The rows exactly as the morning job builds them: every reported driver counts as linked here. */
function stagedPayload(day: string, fetched: Extract<Fetched, { ok: true }>) {
  const everyone = new Set(fetched.drivers.map((d) => d.externalDriverId));
  const plan = planDay(day, fetched.drivers, fetched.unmatched, everyone);
  return {
    rows: plan.rows, reported: plan.reported, unmatched: Math.min(fetched.unmatched.length, MAX_UNMATCHED),
  };
}

async function sendDay(
  run: Run, day: string, payload: { rows: unknown[]; reported: string[]; unmatched: number }, complete: boolean,
): Promise<boolean> {
  const { data, error } = await run.ctx.admin.rpc('uber_history_day_stage', {
    p_company: run.companyId, p_day: day, p_rows: payload.rows, p_reported: payload.reported,
    p_unmatched: payload.unmatched, p_complete: complete,
  });
  if (error) throw new Error('uber_history_day_stage failed');
  return (data as { ok?: boolean } | null)?.ok === true;
}

async function stageOneDay(run: Run, day: string): Promise<StagedDay> {
  const got = await fetchStageDay(run, day);
  if (got.kind === 'deadline') { run.report.deferred += 1; return 'stop'; }
  if (got.kind === 'abort') { run.report.stopped += 1; return 'stop'; }
  const incomplete = got.kind === 'incomplete';
  const payload = incomplete ? { rows: [], reported: [], unmatched: 0 } : stagedPayload(day, got.fetched);
  if (!(await sendDay(run, day, payload, !incomplete))) return 'stop';
  run.report.days_staged += 1;
  if (incomplete) run.report.days_incomplete += 1;
  return incomplete ? 'incomplete' : 'complete';
}

async function stage(run: Run, state: HistoryState): Promise<Step> {
  if (state.nextStageDays.length === 0) return 'stop';
  const end = await stageInOrder(state.nextStageDays, run.breaker, async (day) => {
    if (!canStartCall(Date.now(), run.deadlineMs)) { run.report.deferred += 1; return 'stop'; }
    return stageOneDay(run, day);
  });
  if (end === 'tripped') { run.report.breaker_tripped += 1; return 'stop'; }
  return end;
}

// ─── Apply ───────────────────────────────────────────────────────────────────

async function applyWeeks(run: Run): Promise<Step> {
  while (canStartCall(Date.now(), run.deadlineMs)) {
    const { data, error } = await run.ctx.admin.rpc('uber_history_apply_week', { p_company: run.companyId });
    if (error) throw new Error('uber_history_apply_week failed');
    const a = data as { ok?: boolean; finished?: boolean } | null;
    if (a?.ok !== true) return 'stop';
    run.report.weeks_applied += 1;
    if (a.finished === true) { run.report.finished += 1; return 'stop'; }
  }
  run.report.deferred += 1;
  return 'stop';
}
