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
 * A day Reidey refused is staged incomplete and asked again in a later run,
 * once it is an hour old (20261201120000): while the plan stages, while it
 * waits for the yes and while it applies, before the apply, and never in a way
 * that blocks the apply.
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
  applyProbeAnswer, canStartCall, classifyProbe, isMeasureDone, measureOutcome,
  measureStateFor, nextProbe, nextStep, parseHistoryState, planStageBatch, stageInOrder, type HistoryState,
  type MeasureState, type StageBatch, type StageBreaker, type StagedDay,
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
  /** Days staged incomplete in this run (refused twice), re-asks included. */
  days_incomplete: number;
  /** Incomplete days asked again in this run, whatever they came back as. */
  days_reasked: number;
  /** Days the database would not stage because their week was already applied (counted there too). */
  restaged_in_applied_week: number;
  weeks_applied: number;
  /** Weeks examined that move nothing: nothing written. */
  weeks_nothing_to_apply: number;
  /** Weeks that moved but not as approved: rolled back, held as changed_since_approval. */
  weeks_held_changed: number;
  /** Plans sent back to wait_approval because a week was held. */
  approvals_reopened: number;
  /**
   * Plans that need no yes and wait for a refused day to be asked again before
   * they finish (20261201140000). Every other week is applied; the plan comes
   * back on a later run.
   */
  waiting_reask: number;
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
    days_incomplete: 0, days_reasked: 0, restaged_in_applied_week: 0, weeks_applied: 0, weeks_nothing_to_apply: 0,
    weeks_held_changed: 0, approvals_reopened: 0, waiting_reask: 0, waiting_approval: 0, finished: 0, stopped: 0, breaker_tripped: 0,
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
/**
 * 20261201120000, kept apart from the list above (whose last block a test pins
 * key by key): the re-asks due now, the weeks applied and held, the re-stages
 * refused in an applied week, the earlier approvals.
 */
const REASK_REPORT_NUMBERS = [
  'days_reask_due', 'weeks_applied', 'weeks_changed_since_approval', 'days_restaged_in_applied_week',
  'approvals_before',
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
    ...numbersOf(a, REPORT_NUMBERS), ...numbersOf(a, REASK_REPORT_NUMBERS),
    preview: numbersOf(a.preview, PREVIEW_NUMBERS),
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
  /** Days asked in this run: a day is asked at most once a run, re-asks included. */
  asked: Set<string>;
  /** False once staging stopped for this company in this run; the apply goes on without it. */
  stagingOpen: boolean;
}

/** What one step tells the loop: carry on with a fresh state, or leave the company. */
type Step = 'continue' | 'stop';

async function advanceCompany(
  ctx: PartnerContext, companyId: string, deadlineMs: number, report: UberHistoryReport,
): Promise<void> {
  const run: Run = {
    ctx, companyId, deadlineMs, report, token: null, breaker: { refusedInARow: 0 }, asked: new Set(), stagingOpen: true,
  };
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
  const batch = planStageBatch(state, Date.now(), run.asked);
  const step = nextStep(state.phase, batch, run.stagingOpen);
  if (step === 'wait') { run.report.waiting_approval += 1; return 'stop'; }
  if (step === 'done') { run.report.finished += 1; return 'stop'; }
  if (!canStartCall(Date.now(), run.deadlineMs)) { run.report.deferred += 1; return 'stop'; }
  if (step === 'apply') return applyWeeks(run);
  if (!(await ensureToken(run))) { run.report.stopped += 1; return closeStaging(run, state); }
  return step === 'measure' ? measure(run, state) : stage(run, state, batch);
}

/**
 * Staging is over for this company in this run. A plan that is still staging
 * has nothing else to do; one that waits or applies goes on to that, because a
 * refused re-ask must never hold up an apply.
 */
function closeStaging(run: Run, state: HistoryState): Step {
  run.stagingOpen = false;
  return state.phase === 'wait_approval' || state.phase === 'apply' ? 'continue' : 'stop';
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

/**
 * The rows exactly as the morning job builds them: every reported driver counts
 * as linked here. Earners Reidey could not place are not booked without a
 * driver here yet (the morning job books them since 02.12.2026): the staging
 * and the week apply take Reidey ids only, and teaching them `uber:` keys is
 * a change of its own.
 */
function stagedPayload(day: string, fetched: Extract<Fetched, { ok: true }>) {
  const everyone = new Set(fetched.drivers.map((d) => d.externalDriverId));
  const plan = planDay(day, fetched.drivers, fetched.unmatched, everyone);
  return {
    rows: plan.rows, reported: plan.reported, unmatched: Math.min(fetched.unmatched.length, MAX_UNMATCHED),
  };
}

/** The database's answer to a staged day: stored, or the reason it was not. */
async function sendDay(
  run: Run, day: string, payload: { rows: unknown[]; reported: string[]; unmatched: number }, complete: boolean,
): Promise<{ ok: boolean; reason: string | null }> {
  const { data, error } = await run.ctx.admin.rpc('uber_history_day_stage', {
    p_company: run.companyId, p_day: day, p_rows: payload.rows, p_reported: payload.reported,
    p_unmatched: payload.unmatched, p_complete: complete,
  });
  if (error) throw new Error('uber_history_day_stage failed');
  const a = data as { ok?: boolean; reason?: unknown } | null;
  return { ok: a?.ok === true, reason: typeof a?.reason === 'string' ? a.reason : null };
}

/** Why a company's staging ended for this run, apart from the deadline. */
type StageStop = 'deadline' | 'abort' | 'refused';

async function stageOneDay(run: Run, day: string, reask: boolean, why: { stop: StageStop | null }): Promise<StagedDay> {
  const got = await fetchStageDay(run, day);
  if (got.kind === 'deadline') { run.report.deferred += 1; why.stop = 'deadline'; return 'stop'; }
  if (got.kind === 'abort') { run.report.stopped += 1; why.stop = 'abort'; return 'stop'; }
  run.asked.add(day);
  if (reask) run.report.days_reasked += 1;
  const incomplete = got.kind === 'incomplete';
  const payload = incomplete ? { rows: [], reported: [], unmatched: 0 } : stagedPayload(day, got.fetched);
  const sent = await sendDay(run, day, payload, !incomplete);
  if (!sent.ok && sent.reason === 'already_applied') { run.report.restaged_in_applied_week += 1; return 'skipped'; }
  if (!sent.ok) { why.stop = 'refused'; return 'stop'; }
  run.report.days_staged += 1;
  if (incomplete) run.report.days_incomplete += 1;
  return incomplete ? 'incomplete' : 'complete';
}

async function stage(run: Run, state: HistoryState, batch: StageBatch): Promise<Step> {
  if (batch.days.length === 0) return 'stop';
  const reasks = new Set(state.reaskDays.map((r) => r.day));
  const why: { stop: StageStop | null } = { stop: null };
  const end = await stageInOrder(batch.days, run.breaker, async (day) => {
    if (!canStartCall(Date.now(), run.deadlineMs)) { run.report.deferred += 1; why.stop = 'deadline'; return 'stop'; }
    return stageOneDay(run, day, reasks.has(day), why);
  });
  if (end === 'tripped') { run.report.breaker_tripped += 1; return closeStaging(run, state); }
  if (end === 'stop') return why.stop === 'deadline' ? 'stop' : closeStaging(run, state);
  return 'continue';
}

// ─── Apply ───────────────────────────────────────────────────────────────────

/**
 * One week per call, as the database chooses it: applied only as approved,
 * held otherwise (nothing written), or examined and moving nothing. The call
 * that leaves no week to examine finishes the plan, sends it back to
 * wait_approval when a week was held (the loop then reads the state again), or
 * says it waits for a re-ask (a plan that needs no yes, 20261201140000): that
 * ends this company's run, because every further call would answer the same.
 * So does an answer that examined no week and ended nothing, whatever it says,
 * rather than calling again until the deadline.
 */
async function applyWeeks(run: Run): Promise<Step> {
  while (canStartCall(Date.now(), run.deadlineMs)) {
    const { data, error } = await run.ctx.admin.rpc('uber_history_apply_week', { p_company: run.companyId });
    if (error) throw new Error('uber_history_apply_week failed');
    const a = data as {
      ok?: boolean; monday?: unknown; outcome?: unknown; finished?: boolean; reopened?: boolean; waiting?: boolean;
    } | null;
    if (a?.ok !== true) return 'stop';
    if (a.outcome === 'applied') run.report.weeks_applied += 1;
    else if (a.outcome === 'held') run.report.weeks_held_changed += 1;
    else if (a.outcome === 'nothing') run.report.weeks_nothing_to_apply += 1;
    if (a.finished === true) { run.report.finished += 1; return 'stop'; }
    if (a.reopened === true) { run.report.approvals_reopened += 1; return 'continue'; }
    if (a.waiting === true) { run.report.waiting_reask += 1; return 'stop'; }
    if (a.monday === null || a.monday === undefined) return 'stop';
  }
  run.report.deferred += 1;
  return 'stop';
}
