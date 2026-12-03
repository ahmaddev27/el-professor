/**
 * The Deno half of the morning Uber pull: list the companies, decide with
 * uber-pull-core.ts, claim, ask Reidey, sync through the database's writer,
 * settle.
 *
 * The decision is not here. It is in uber-pull-core.ts, which imports nothing
 * from Deno, npm: or jsr: and is unit-tested in Node, the way
 * abrechnung-delivery.ts is the I/O around abrechnung-schedule-core.ts. The job
 * shares `notify-expiries` with the others because that function already is the
 * one door a cron line holding the service key may use.
 *
 * ─── Every company, every morning (owner, 30.11.2026) ────────────────────────
 *
 * No switch: `uber_pull_daily_candidates` lists every approved, active company
 * with a live subscription and a live Reidey connection that the platform has
 * not paused. Each morning (06:00 Europe/Berlin) pulls the seven completed
 * operating days before it, and `income_uber_day_sync` replaces a driver's day
 * only when its figures changed, so Uber's later corrections are taken in and
 * an unchanged day is left exactly as it is.
 *
 * ─── The order of the work, and the time it may take ─────────────────────────
 *
 * The day before the morning is pulled for EVERY company before the second day
 * of any, and so on to the seventh. A run stops claiming after `BUDGET_MS`; the
 * days it did not reach stay unclaimed and the next tick (ten minutes later)
 * plans them again, because the plan is the morning's, not the tick's.
 *
 * ─── The order of the steps is the dedupe rule ───────────────────────────────
 *
 *   1. claim    INSERT ... ON CONFLICT DO NOTHING. NULL means somebody holds this
 *               (company, operating day, morning): an earlier tick, or one
 *               started meanwhile.
 *   2. act      open the sealed token, ask Reidey once, check, write.
 *   3. settle   the writer settles in the transaction that wrote (or found
 *               unchanged) the rows; every other outcome goes through
 *               uber_pull_settle.
 *
 * Claim BEFORE acting, never retry within a morning: a crash between the two
 * loses one pull (visible as a row with no outcome), and the next morning pulls
 * that day again.
 *
 * ─── The token ───────────────────────────────────────────────────────────────
 *
 * Opened here exactly as uber-earnings-pull opens it: `partner_sealed_token` is
 * service_role's alone, the opened value goes to the one validated destination
 * and nowhere else, and it is never logged, never returned and never part of an
 * error. Failures here log the step and the company, not the thrown value. It
 * is opened once per company per run. A connection that cannot be used (no
 * token, an unreadable seal, a token Reidey rejects) settles that company's
 * remaining days of the run with the same outcome and asks Reidey nothing more;
 * Reidey not answering stops that company for the run and leaves its other days
 * to the next tick, and three such answers stop the run.
 *
 * ─── The dry run ─────────────────────────────────────────────────────────────
 *
 * Lists the companies, decides what is due and what is already claimed, and
 * checks the connection (is a sealed token stored, how many drivers are linked).
 * It does NOT call Reidey, claims nothing and writes nothing, and its report
 * carries no name and no amount.
 *
 * ─── Never a partial day ─────────────────────────────────────────────────────
 *
 * One operating day is one Reidey call and one `income_uber_day_sync` call,
 * which is one transaction. Any failure before it writes nothing; a refusal in
 * it rolls the whole day back.
 *
 * An earner Reidey could not place is not a reason to write nothing: Reidey sends
 * no money for them. The day is written for the rest, the earners are recorded on
 * the run first (`uber_pull_note_unmatched`) and the run settles
 * `imported_with_gap`.
 *
 * Nor, since 30.11.2026, is an earner with money and no confirmed link. The job
 * first lets the database place up to five of them (the one certain namesake is
 * linked, a driver we do not have is created from Uber's data); whoever is still
 * unlinked is recorded on the run by name and reason (`uber_pull_note_unlinked`)
 * BEFORE the linked drivers' rows are written, and the day settles
 * `imported_with_gap`. A later morning inside the window writes it again.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { logFailure } from './otp-core.ts';
import { PARTNER_ENDPOINT_VAR, partnerEndpoint } from './partner-endpoint.ts';
import { openPartnerToken } from './partner-token-seal.ts';
import { parseEarningsBody, type UberDriverEarnings, type UnmatchedEarner } from './uber-earnings-core.ts';
import { pullScopeSpec } from './partner-pull-scope.ts';
import {
  placementBatch,
  rosterDeadline,
  rosterPageCount,
  rosterRowsFor,
  rosterSearchIds,
  ROSTER_MAX_PAGES,
  ROSTER_PER_PAGE,
  unlinkedNotes,
  GAP_OUTCOME,
  outcomeOfRefusal,
  planDaily,
  planDay,
  WINDOW_DAYS,
  type EarnerToPlace,
  type UberDailyCompany,
  type UberDailyPlan,
  type UberPullOutcome,
} from './uber-pull-core.ts';

const FN = 'notify-expiries';
const LOG_CONTEXT = { purpose: 'uber_pull' };
const PARTNER = 'reidey';
export const CALL_TIMEOUT_MS = 15_000;
export const PAGE_SIZE = 100;
/** A stop, not a limit: a run that walks past this many pages is a bug. */
export const MAX_PAGES = 200;
/**
 * A run claims nothing more after this long. The worker is stopped at 60 s and
 * one Reidey call may take `CALL_TIMEOUT_MS`, so this leaves room for the last
 * claim to finish and settle.
 */
const BUDGET_MS = 35_000;
/** Reidey not answering this often in one run stops the run: it is down, not one company. */
const MAX_UNAVAILABLE = 3;
/** The connection problems that are the same for every day of a company. */
const CONNECTION_OUTCOMES: ReadonlySet<UberPullOutcome> = new Set(['not_connected', 'seal_unreadable', 'token_rejected']);

export type UberPullRunMode = 'dry_run' | 'send';

/** One claim's line of the report. No name and no amount appears in it. */
export interface UberPullRunItem {
  company_id: string;
  day: string;
  morning: string;
  /** An outcome, `would_pull` (dry run), `already_claimed` or `claim_failed`. */
  result: string;
  rows?: number;
  deleted?: number;
  drivers?: number;
  /** Drivers the writer left alone on purpose (hand-typed week, week imported). */
  held_back?: number;
  /** Dry run only: a sealed token is stored for the company. */
  connected?: boolean;
  /** Dry run only: confirmed driver links. */
  linked_drivers?: number;
}

export interface UberPullRunReport {
  mode: UberPullRunMode;
  companies_scanned: number;
  /** Companies with at least one day of this morning still unclaimed. */
  companies_due: number;
  claimed: number;
  /** Days on which at least one row was written or removed. */
  imported: number;
  /** Days pulled again and found exactly as stored. */
  unchanged: number;
  already_claimed: number;
  /** Days written with an earner Reidey could not place or a figure it could not store. */
  gaps: number;
  failed: number;
  /** Driver-days left alone on purpose, summed over the run. */
  held_back: number;
  /** Days of this morning left for a later tick: the run ran out of time or Reidey was down. */
  deferred: number;
  items: UberPullRunItem[];
}

interface Context {
  admin: SupabaseClient;
  mode: UberPullRunMode;
  endpointOrigin: string;
  sealKey: string;
  report: UberPullRunReport;
  /** When the run began, for the roster lookup's own deadline. */
  startedAt: number;
}

/** What one company holds across the run: its opened token, or why it stopped. */
interface CompanyState {
  token: OpenedToken | null;
  /** A connection outcome every later day of the run settles with, without a call. */
  connection: UberPullOutcome | null;
  /** Reidey did not answer: no more of this company's days in this run. */
  paused: boolean;
  /** Reidey ids already looked up in the roster in this run, found or not. */
  rosterSearched: Set<string>;
}

export async function runUberPullJob(
  admin: SupabaseClient,
  mode: UberPullRunMode,
  now: Date = new Date(),
): Promise<UberPullRunReport> {
  const startedAt = Date.now();
  const report: UberPullRunReport = {
    mode, companies_scanned: 0, companies_due: 0, claimed: 0, imported: 0, unchanged: 0,
    already_claimed: 0, gaps: 0, failed: 0, held_back: 0, deferred: 0, items: [],
  };

  const endpoint = partnerEndpoint(Deno.env.get(PARTNER_ENDPOINT_VAR));
  const ctx: Context = {
    admin, mode, report, startedAt,
    endpointOrigin: endpoint.ok ? endpoint.origin : '',
    sealKey: Deno.env.get('PARTNER_SEAL_KEY') ?? '',
  };

  const plans: UberDailyPlan[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const companies = await loadCandidates(admin, after);
    if (companies.length === 0) break;
    report.companies_scanned += companies.length;
    after = companies[companies.length - 1].company_id;
    for (const company of companies) {
      const plan = planDaily(company, now);
      if (plan) plans.push(plan);
    }
    if (companies.length < PAGE_SIZE) break;
  }
  report.companies_due = plans.length;

  if (mode === 'dry_run') {
    for (const plan of plans) await dryRunCompany(ctx, plan);
    return report;
  }

  // Yesterday for every company first, then the day before for every company,
  // and so on: a run that runs out of time has still pulled the newest day.
  const states = new Map<string, CompanyState>();
  let unavailable = 0;
  for (let offset = 1; offset <= WINDOW_DAYS; offset++) {
    for (const plan of plans) {
      const task = plan.tasks.find((t) => t.offset === offset);
      if (!task) continue;
      const state = states.get(plan.companyId) ?? { token: null, connection: null, paused: false, rosterSearched: new Set<string>() };
      states.set(plan.companyId, state);
      if (state.paused || unavailable >= MAX_UNAVAILABLE || Date.now() - startedAt > BUDGET_MS) {
        report.deferred += 1;
        continue;
      }
      // One company's failure is not the run's: the others still get their pull.
      try {
        const item = await runDay(ctx, plan, task.day, state);
        if (item?.result === 'partner_unavailable') {
          state.paused = true;
          unavailable += 1;
        }
      } catch (err) {
        report.failed += 1;
        logFailure(FN, 'company', { ...LOG_CONTEXT, company_id: plan.companyId }, err);
      }
    }
  }
  return report;
}

export async function loadCandidates(admin: SupabaseClient, after: string | null): Promise<UberDailyCompany[]> {
  const { data, error } = await admin.rpc('uber_pull_daily_candidates', { p_limit: PAGE_SIZE, p_after: after });
  if (error) throw new Error('uber_pull_daily_candidates failed');
  return (data ?? []) as UberDailyCompany[];
}

async function dryRunCompany(ctx: Context, plan: UberDailyPlan): Promise<void> {
  const connection = await readConnection(ctx.admin, plan.companyId);
  for (const task of plan.tasks) {
    ctx.report.items.push({
      company_id: plan.companyId, day: task.day, morning: plan.morning, result: 'would_pull',
      connected: connection.connected, linked_drivers: connection.linked,
    });
  }
}

/** Claims one day, pulls it and counts it. Null when nothing was claimed. */
async function runDay(
  ctx: Context, plan: UberDailyPlan, day: string, state: CompanyState,
): Promise<UberPullRunItem | null> {
  const { report } = ctx;
  const companyId = plan.companyId;
  const runId = await claim(ctx, companyId, day, plan.morning);
  if (runId === 'held') {
    report.already_claimed += 1;
    report.items.push({ company_id: companyId, day, morning: plan.morning, result: 'already_claimed' });
    return null;
  }
  if (runId === 'failed') {
    report.failed += 1;
    report.items.push({ company_id: companyId, day, morning: plan.morning, result: 'claim_failed' });
    return null;
  }
  report.claimed += 1;

  let item: UberPullRunItem;
  if (state.connection !== null) {
    // The same connection problem as an earlier day of this run: recorded, not re-asked.
    await settle(ctx, runId, { outcome: state.connection });
    item = { company_id: companyId, day, morning: plan.morning, result: state.connection };
  } else {
    // The token is opened once per company and only after its first claim, so a
    // company whose every day is already held never has its seal touched.
    state.token ??= await openToken(ctx, companyId);
    item = await pullOneDay(ctx, companyId, runId, day, plan.morning, state.token, state.rosterSearched);
    if (CONNECTION_OUTCOMES.has(item.result as UberPullOutcome)) state.connection = item.result as UberPullOutcome;
  }

  if (item.result === 'imported' || (item.result === GAP_OUTCOME && ((item.rows ?? 0) + (item.deleted ?? 0)) > 0)) {
    report.imported += 1;
  }
  if (item.result === 'unchanged') report.unchanged += 1;
  if (item.result === GAP_OUTCOME) report.gaps += 1;
  if (!SUCCESS_RESULTS.has(item.result) && item.result !== GAP_OUTCOME) report.failed += 1;
  report.held_back += item.held_back ?? 0;
  report.items.push(item);
  return item;
}

const SUCCESS_RESULTS: ReadonlySet<string> = new Set(['imported', 'unchanged', 'nothing_to_import']);

async function readConnection(
  admin: SupabaseClient, companyId: string,
): Promise<{ connected: boolean; linked: number }> {
  const sealed = await admin.rpc('partner_sealed_token', { p_company_id: companyId, p_partner: PARTNER });
  const links = await loadLinks(admin, companyId);
  return { connected: !sealed.error && Boolean(sealed.data), linked: links ? links.size : 0 };
}

async function loadLinks(admin: SupabaseClient, companyId: string): Promise<Set<string> | null> {
  const { data, error } = await admin.from('partner_driver_links')
    .select('external_driver_id')
    .eq('company_id', companyId).eq('partner', PARTNER).eq('status', 'linked');
  if (error) return null;
  return new Set((data ?? []).map((r: { external_driver_id: string }) => r.external_driver_id));
}

async function claim(
  ctx: Context, companyId: string, day: string, morning: string,
): Promise<string | 'held' | 'failed'> {
  const { data, error } = await ctx.admin.rpc('uber_pull_claim_daily', {
    p_company_id: companyId, p_day: day, p_occurrence: morning,
  });
  if (error) {
    logFailure(FN, 'claim', { ...LOG_CONTEXT, company_id: companyId }, error);
    return 'failed';
  }
  return typeof data === 'string' ? data : 'held';
}

export type OpenedToken = { value: string | null; problem?: UberPullOutcome };

/** What the partner calls need: the database, the one validated origin, the seal key. */
export interface PartnerContext {
  admin: SupabaseClient;
  endpointOrigin: string;
  sealKey: string;
}

/** The context the partner calls need, from this function's environment. */
export function partnerContextOf(admin: SupabaseClient): PartnerContext {
  const endpoint = partnerEndpoint(Deno.env.get(PARTNER_ENDPOINT_VAR));
  return {
    admin,
    endpointOrigin: endpoint.ok ? endpoint.origin : '',
    sealKey: Deno.env.get('PARTNER_SEAL_KEY') ?? '',
  };
}

/** Opens the sealed token. The value never leaves this module's call to fetch. */
export async function openToken(ctx: PartnerContext, companyId: string): Promise<OpenedToken> {
  if (ctx.endpointOrigin === '' || ctx.sealKey === '') return { value: null, problem: 'failed' };
  const sealed = await ctx.admin.rpc('partner_sealed_token', { p_company_id: companyId, p_partner: PARTNER });
  if (sealed.error) return { value: null, problem: 'failed' };
  if (!sealed.data) return { value: null, problem: 'not_connected' };
  try {
    const opened = await openPartnerToken(ctx.sealKey, sealed.data as string);
    if (opened) return { value: opened };
  } catch {
    return { value: null, problem: 'failed' };
  }
  await ctx.admin.rpc('partner_pull_record', {
    p_company_id: companyId, p_partner: PARTNER, p_error: 'seal_unreadable',
  });
  return { value: null, problem: 'seal_unreadable' };
}

interface Settled { outcome: UberPullOutcome; detail?: string | null; drivers?: number }

async function settle(ctx: Context, runId: string, s: Settled): Promise<boolean> {
  const { error } = await ctx.admin.rpc('uber_pull_settle', {
    p_id: runId, p_outcome: s.outcome, p_detail: s.detail ?? null, p_driver_count: s.drivers ?? 0,
  });
  if (error) logFailure(FN, 'settle', LOG_CONTEXT, error);
  return !error;
}

/**
 * The earners a person has to decide on: a row they rejected or unlinked, or
 * one the certain-match rule held back with a reason. Only the order of a
 * placement call depends on it, so a failed read orders nobody first.
 */
async function loadHeld(admin: SupabaseClient, companyId: string): Promise<Set<string>> {
  const { data, error } = await admin.from('partner_driver_links')
    .select('external_driver_id')
    .eq('company_id', companyId).eq('partner', PARTNER).neq('status', 'linked')
    .or('status.eq.rejected,decision_reason.not.is.null');
  if (error) return new Set();
  return new Set((data ?? []).map((r: { external_driver_id: string }) => r.external_driver_id));
}

async function placeUnlinked(
  ctx: Context, companyId: string, runId: string, earners: readonly EarnerToPlace[],
): Promise<{ failed: true } | { failed: false; answer: unknown }> {
  // Names go to the database and nowhere else: never into a log line.
  const { data, error } = await ctx.admin.rpc('uber_pull_place_unlinked', { p_run_id: runId, p_earners: earners });
  if (!error) return { failed: false, answer: data };
  logFailure(FN, 'place_unlinked', { ...LOG_CONTEXT, company_id: companyId }, error);
  return { failed: true };
}

/**
 * Reads Reidey's roster for ONLY the earners about to be placed and writes just
 * their rows through the roster RPC, so a driver the placement creates carries
 * the address and phone Reidey holds (owner, 30.11.2026: a driver we do not have
 * is fetched from Reidey, added and linked at the moment of the earnings pull).
 * It never fails or stops the day: when it cannot run, the earner is still
 * placed, by name only. It does not stamp `partner_pull_record`, which belongs
 * to the roster button and to the earnings call's token check.
 */
async function lookUpRoster(ctx: Context, companyId: string, token: string, ids: readonly string[]): Promise<void> {
  const where = { ...LOG_CONTEXT, company_id: companyId };
  try {
    const deadline = rosterDeadline(ctx.startedAt, Date.now());
    if (deadline === null) return;
    const spec = pullScopeSpec({ scope: 'drivers' });
    const remaining = new Set(ids);
    let pages = 1;
    for (let page = 1; page <= Math.min(pages, ROSTER_MAX_PAGES); page++) {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const payload = await fetchRosterPage(ctx, token, spec.path, page, left, where);
      if (payload === null) return;
      if (page === 1) pages = rosterPageCount(payload);
      const { rows, found, pageSize } = rosterRowsFor(payload, remaining);
      if (rows.length > 0) {
        const applied = await ctx.admin.rpc(spec.rpc, {
          p_company_id: companyId, p_partner: PARTNER, [spec.rpcArgument]: rows,
        });
        if (applied.error) return logFailure(FN, 'roster_apply', where, applied.error);
      }
      for (const id of found) remaining.delete(id);
      if (remaining.size === 0 || pageSize === 0) return;
    }
  } catch {
    // A fixed word, never the thrown value: a network error names the destination.
    logFailure(FN, 'roster_lookup', where, 'unexpected');
  }
}

/** One roster page, or null (already logged) when it could not be read. */
async function fetchRosterPage(
  ctx: Context, token: string, path: string, page: number, timeoutMs: number,
  where: typeof LOG_CONTEXT & { company_id: string },
): Promise<unknown | null> {
  const url = new URL(`${ctx.endpointOrigin}${path}`);
  url.searchParams.set('per_page', String(ROSTER_PER_PAGE));
  url.searchParams.set('page', String(page));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    // A fixed string, never the URL or the body.
    if (!answer.ok) {
      await answer.body?.cancel();
      logFailure(FN, 'roster_lookup', where, `HTTP ${answer.status}`);
      return null;
    }
    return await answer.json();
  } catch {
    // Not the thrown value, as in fetchDay: it could name the destination.
    logFailure(FN, 'roster_lookup', where, controller.signal.aborted ? 'timeout' : 'unreachable');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function pullOneDay(
  ctx: Context, companyId: string, runId: string, day: string, morning: string, token: OpenedToken,
  searched: Set<string>,
): Promise<UberPullRunItem> {
  const item = (result: string, extra: Partial<UberPullRunItem> = {}): UberPullRunItem =>
    ({ company_id: companyId, day, morning, result, ...extra });
  const stop = async (s: Settled) => {
    await settle(ctx, runId, s);
    return item(s.outcome, { drivers: s.drivers });
  };

  if (token.value === null) return stop({ outcome: token.problem ?? 'failed' });

  const earnings = await fetchDay(ctx, companyId, token.value, day);
  if (!earnings.ok) return stop({ outcome: earnings.outcome, detail: earnings.detail });
  const links = await loadLinks(ctx.admin, companyId);
  if (links === null) return stop({ outcome: 'failed', detail: 'links_unreadable' });
  let plan = planDay(day, earnings.drivers, earnings.unmatched, links, { bookUnmatched: true });
  if (plan.unlinked.length > 0) {
    // A new hire must not cost the company the day: the database links the one
    // certain namesake or creates the driver from Uber's data, five per call
    // (it refuses a larger call as a whole); the rest wait for a later claim.
    const held = await loadHeld(ctx.admin, companyId);
    const batch = placementBatch(plan.unlinked, held);
    const ids = rosterSearchIds(batch, held, searched);
    if (ids.length > 0 && typeof token.value === 'string') {
      // Marked before the call so a lookup that failed is not repeated by the next day of this run.
      for (const id of ids) searched.add(id);
      await lookUpRoster(ctx, companyId, token.value, ids);
    }
    const placed = await placeUnlinked(ctx, companyId, runId, batch);
    if (placed.failed) return stop({ outcome: 'failed', detail: 'placement_failed' });
    const relinked = await loadLinks(ctx.admin, companyId);
    if (relinked === null) return stop({ outcome: 'failed', detail: 'links_unreadable' });
    plan = planDay(day, earnings.drivers, earnings.unmatched, relinked, { bookUnmatched: true });
    // Whoever is still unlinked is a gap, not a reason to write nothing: their
    // names go on the run BEFORE the linked drivers' rows, so the day settles
    // imported_with_gap and is never written with the gap forgotten.
    if (plan.unlinked.length > 0) {
      const noted = await ctx.admin.rpc('uber_pull_note_unlinked', {
        p_run_id: runId, p_unlinked: unlinkedNotes(plan.unlinked, batch, placed.answer),
      });
      if (noted.error || noted.data !== true) return stop({ outcome: 'failed', detail: 'unlinked_unrecorded' });
    }
  }

  // An earner Reidey could not place is either booked without a driver (it sent
  // the figures, 02.12.2026) or a gap (it did not). Either way the names go on
  // the run BEFORE the rows, the booked ones marked: if they cannot be recorded
  // the day is not written, rather than imported with its gap forgotten.
  if (plan.unmatched.length > 0) {
    const noted = await ctx.admin.rpc('uber_pull_note_unmatched', { p_run_id: runId, p_unmatched: plan.unmatched });
    if (noted.error || noted.data !== true) return stop({ outcome: 'failed', detail: 'unmatched_unrecorded' });
  }

  if (plan.skipped.length > 0) {
    const noted = await ctx.admin.rpc('uber_pull_note_skipped', { p_run_id: runId, p_skipped: plan.skipped });
    if (noted.error || noted.data !== true) return stop({ outcome: 'failed', detail: 'skipped_unrecorded' });
  }

  // Reidey listed nobody and booked nobody: nothing to compare and nothing to
  // correct. A driver it does not list is never touched, so an empty answer
  // removes nothing.
  if (plan.entries.length === 0) return stop({ outcome: plan.emptyOutcome });

  const written = await ctx.admin.rpc('income_uber_day_sync', {
    p_run_id: runId, p_rows: plan.rows, p_reported: plan.entries,
  });
  if (written.error) {
    logFailure(FN, 'sync', { ...LOG_CONTEXT, company_id: companyId }, written.error);
    return stop({ outcome: 'failed', detail: 'import_error' });
  }
  const answer = written.data as {
    ok?: boolean; reason?: string; outcome?: string; inserted?: number; deleted?: number;
    changed_drivers?: number; unchanged_drivers?: number; held_back?: number;
  };
  if (answer?.ok === true && typeof answer.outcome === 'string') {
    // Settled by the writer in the transaction that wrote the rows.
    return item(answer.outcome, {
      rows: answer.inserted ?? 0, deleted: answer.deleted ?? 0,
      drivers: (answer.changed_drivers ?? 0) + (answer.unchanged_drivers ?? 0),
      held_back: answer.held_back ?? 0,
    });
  }
  const reason = typeof answer?.reason === 'string' ? answer.reason : 'unknown';
  return stop({ outcome: outcomeOfRefusal(reason), detail: reason, drivers: new Set(plan.rows.map((r) => r.external_driver_id)).size });
}

export type Fetched =
  | { ok: true; drivers: UberDriverEarnings[]; unmatched: UnmatchedEarner[] }
  | { ok: false; outcome: UberPullOutcome; detail?: string | null; reason?: string };

/**
 * Reidey's earnings for ONE operating day. The same request, status handling
 * and strict parse as uber-earnings-pull; the difference is that a failure is
 * an outcome to record rather than a response to send.
 */
async function fetchDay(ctx: Context, companyId: string, token: string, day: string): Promise<Fetched> {
  return fetchEarnings(ctx, companyId, token, day, day);
}

/**
 * The same request for any range Reidey accepts (the history's week probes).
 * `reason` on a partner refusal is Reidey's stable code, which `detail` hides
 * behind the sentence beside it.
 */
export async function fetchEarnings(
  ctx: PartnerContext, companyId: string, token: string, from: string, to: string,
): Promise<Fetched> {
  const url = new URL(`${ctx.endpointOrigin}/api/v1/elprofessor/earnings`);
  url.searchParams.set('from', from);
  url.searchParams.set('to', to);

  let answer: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    answer = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch {
    // Not the thrown value: it could name the destination, never the token, but
    // there is nothing in it a person could act on.
    return { ok: false, outcome: 'partner_unavailable' };
  } finally {
    clearTimeout(timer);
  }

  if (answer.status === 401 || answer.status === 403) {
    await ctx.admin.rpc('partner_pull_record', {
      p_company_id: companyId, p_partner: PARTNER, p_error: 'token_rejected',
    });
    return { ok: false, outcome: 'token_rejected' };
  }
  if (!answer.ok) {
    const refusal = await refusalReason(answer);
    if (refusal.reason) return { ok: false, outcome: 'partner_refused', detail: refusal.detail ?? refusal.reason, reason: refusal.reason };
    return { ok: false, outcome: 'partner_unavailable' };
  }

  let payload: unknown;
  try {
    payload = await answer.json();
  } catch {
    return { ok: false, outcome: 'partner_malformed', detail: 'malformed' };
  }
  const read = parseEarningsBody(payload, from, to);
  if (!read.ok) return { ok: false, outcome: 'partner_malformed', detail: read.problem };
  return { ok: true, drivers: read.value.drivers, unmatched: read.value.unmatched };
}

/**
 * A partner refusal's stable reason and the sentence beside it, capped and
 * stripped of control characters: it is a sentence from another product and it
 * ends up on a screen. Same rule as uber-earnings-pull.
 */
async function refusalReason(
  answer: Response,
): Promise<{ reason: string | null; detail: string | null }> {
  try {
    const body = (await answer.json()) as { reason?: unknown; message?: unknown };
    const reason = typeof body?.reason === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(body.reason)
      ? body.reason : null;
    const detail = typeof body?.message === 'string'
      // eslint-disable-next-line no-control-regex
      ? body.message.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || null
      : null;
    return { reason, detail };
  } catch {
    return { reason: null, detail: null };
  }
}
