/**
 * The scheduled Uber trips pull, the Deno half (the pure half is
 * `uber-trips-core.ts`; this file has no test of its own, like
 * `uber-pull-delivery.ts`).
 *
 * One run: candidates from `uber_pull_daily_candidates`, the seven days claimed
 * per company (yesterday first for every company before any older day), ONE
 * Reidey GET per company over the claimed range, ONE `fahrtenbuch_uber_trips_apply`
 * call, then every claimed day settled from the writer's day entry. A failure of
 * a company settles every claimed day of that company with that outcome.
 *
 * The report is counts and codes only: never a name, address, amount or trip
 * uuid. The token is never logged.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { logFailure } from './otp-core.ts';
import {
  CALL_TIMEOUT_MS, MAX_PAGES, PAGE_SIZE, loadCandidates, openToken, partnerContextOf,
  type PartnerContext,
} from './uber-pull-delivery.ts';
import {
  dayReason, parseTripsBody, readyAmong, tripsOfDays, windowDays,
  type TripsBody,
} from './uber-trips-core.ts';

const FN = 'notify-expiries';
const LOG_CONTEXT = { purpose: 'uber_trips' };
const PARTNER = 'reidey';
/** A run claims nothing more after this long; the worker is stopped at 60 s. */
const BUDGET_MS = 35_000;
/** Reidey not answering this often in one run stops the run. */
const MAX_UNAVAILABLE = 3;

export type UberTripsRunMode = 'dry_run' | 'send';

export interface UberTripsRunItem {
  company_id: string;
  /** Days the run would claim (dry run) or did claim (send). */
  days: number;
  /** Outcome code to count of days. Send mode only. */
  outcomes?: Record<string, number>;
}

export interface UberTripsRunReport {
  mode: UberTripsRunMode;
  today: string;
  companies_scanned: number;
  claimed: number;
  already_held: number;
  claim_failed: number;
  failed: number;
  deferred: number;
  /** Outcome code to count of days, over every company. */
  outcomes: Record<string, number>;
  items: UberTripsRunItem[];
}

type Fetched =
  | { ok: true; body: TripsBody }
  | { ok: false; outcome: string; detail: string | null };

interface Claimed { day: string; runId: string }

interface Settlement {
  outcome: string; detail: string | null; inserted: number; changed: number; unchanged: number;
  held_back: unknown;
}

export async function runUberTripsJob(
  admin: SupabaseClient, mode: UberTripsRunMode, now: Date = new Date(),
): Promise<UberTripsRunReport> {
  const startedAt = Date.now();
  const { today, days } = windowDays(now);
  const report: UberTripsRunReport = {
    mode, today, companies_scanned: 0, claimed: 0, already_held: 0, claim_failed: 0,
    failed: 0, deferred: 0, outcomes: {}, items: [],
  };
  const companies = await listCompanies(admin, report);
  if (mode === 'dry_run') {
    for (const id of companies) report.items.push({ company_id: id, days: days.length });
    return report;
  }

  const claimed = await claimAll(admin, companies, days, today, report);
  const ctx = partnerContextOf(admin);
  let unavailable = 0;
  for (const [companyId, list] of claimed) {
    const item: UberTripsRunItem = { company_id: companyId, days: list.length, outcomes: {} };
    report.items.push(item);
    if (unavailable >= MAX_UNAVAILABLE || Date.now() - startedAt > BUDGET_MS) {
      report.deferred += list.length;
      await settleAll(admin, list, simple('partner_unavailable', 'deferred'), report, item);
      continue;
    }
    try {
      const outcome = await runCompany(ctx, companyId, list, report, item);
      if (outcome === 'partner_unavailable') unavailable += 1;
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'company', { ...LOG_CONTEXT, company_id: companyId }, err);
      await settleAll(admin, list, simple('failed', 'exception'), report, item);
    }
  }
  return report;
}

async function listCompanies(admin: SupabaseClient, report: UberTripsRunReport): Promise<string[]> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await loadCandidates(admin, after);
    if (rows.length === 0) break;
    report.companies_scanned += rows.length;
    after = rows[rows.length - 1].company_id;
    for (const row of rows) ids.push(row.company_id);
    if (rows.length < PAGE_SIZE) break;
  }
  return ids;
}

/** Yesterday for every company first, then the day before, and so on. */
async function claimAll(
  admin: SupabaseClient, companies: string[], days: string[], today: string, report: UberTripsRunReport,
): Promise<Map<string, Claimed[]>> {
  const claimed = new Map<string, Claimed[]>();
  for (const day of days) {
    for (const companyId of companies) {
      const { data, error } = await admin.rpc('uber_trip_pull_claim', {
        p_company_id: companyId, p_day: day, p_occurrence: today,
      });
      if (error) {
        report.claim_failed += 1;
        logFailure(FN, 'claim', { ...LOG_CONTEXT, company_id: companyId }, error);
        continue;
      }
      if (typeof data !== 'string') { report.already_held += 1; continue; }
      report.claimed += 1;
      const list = claimed.get(companyId) ?? [];
      list.push({ day, runId: data });
      claimed.set(companyId, list);
    }
  }
  return claimed;
}

async function runCompany(
  ctx: PartnerContext, companyId: string, list: Claimed[], report: UberTripsRunReport, item: UberTripsRunItem,
): Promise<string> {
  const sorted = list.map((c) => c.day).sort();
  const from = sorted[0];
  const to = sorted[sorted.length - 1];
  const opened = await openToken(ctx, companyId);
  if (opened.value === null) {
    const outcome = opened.problem ?? 'failed';
    await settleAll(ctx.admin, list, simple(outcome, null), report, item);
    return outcome;
  }
  const fetched = await fetchTrips(ctx, companyId, opened.value, from, to);
  if (!fetched.ok) {
    await settleAll(ctx.admin, list, simple(fetched.outcome, fetched.detail), report, item);
    return fetched.outcome;
  }
  return await applyAndSettle(ctx, companyId, list, fetched.body, from, to, report, item);
}

async function applyAndSettle(
  ctx: PartnerContext, companyId: string, list: Claimed[], body: TripsBody, from: string, to: string,
  report: UberTripsRunReport, item: UberTripsRunItem,
): Promise<string> {
  const claimedDays = new Set(list.map((c) => c.day));
  const { data, error } = await ctx.admin.rpc('fahrtenbuch_uber_trips_apply', {
    p_company_id: companyId, p_from: from, p_to: to,
    p_ready_days: readyAmong(body, claimedDays), p_trips: tripsOfDays(body.trips, claimedDays),
  });
  if (error) {
    // Fixed detail: the error text could carry row content.
    logFailure(FN, 'apply', { ...LOG_CONTEXT, company_id: companyId }, error);
    await settleAll(ctx.admin, list, simple('failed', 'apply_failed'), report, item);
    return 'failed';
  }
  const answer = data as { ok?: boolean; reason?: string; days?: WriterDay[] } | null;
  if (answer?.ok !== true || !Array.isArray(answer.days)) {
    const outcome = answer?.reason === 'company_blocked' ? 'company_blocked' : 'refused';
    await settleAll(ctx.admin, list, simple(outcome, null), report, item);
    return outcome;
  }
  const byDay = new Map(answer.days.map((d) => [d.day, d]));
  for (const c of list) {
    await settleOne(ctx.admin, c, settlementOf(byDay.get(c.day), dayReason(body, c.day)), report, item);
  }
  return 'ok';
}

interface WriterDay {
  day: string; outcome: string; inserted?: number; changed_seen?: number; unchanged?: number;
  held_back?: unknown;
}

function settlementOf(day: WriterDay | undefined, reason: string | null): Settlement {
  if (!day || typeof day.outcome !== 'string') return simple('failed', 'day_missing_in_answer');
  return {
    outcome: day.outcome,
    detail: day.outcome === 'partner_not_ready' ? reason : null,
    inserted: day.inserted ?? 0, changed: day.changed_seen ?? 0, unchanged: day.unchanged ?? 0,
    held_back: day.held_back ?? null,
  };
}

function simple(outcome: string, detail: string | null): Settlement {
  return { outcome, detail, inserted: 0, changed: 0, unchanged: 0, held_back: null };
}

async function settleAll(
  admin: SupabaseClient, list: Claimed[], s: Settlement, report: UberTripsRunReport, item: UberTripsRunItem,
): Promise<void> {
  for (const c of list) await settleOne(admin, c, s, report, item);
}

async function settleOne(
  admin: SupabaseClient, c: Claimed, s: Settlement, report: UberTripsRunReport, item: UberTripsRunItem,
): Promise<void> {
  const { error } = await admin.rpc('uber_trip_pull_settle', {
    p_run_id: c.runId, p_outcome: s.outcome, p_detail: s.detail,
    p_inserted: s.inserted, p_seen_changed: s.changed, p_unchanged: s.unchanged, p_held_back: s.held_back,
  });
  if (error) {
    report.failed += 1;
    logFailure(FN, 'settle', LOG_CONTEXT, error);
    return;
  }
  report.outcomes[s.outcome] = (report.outcomes[s.outcome] ?? 0) + 1;
  if (item.outcomes) item.outcomes[s.outcome] = (item.outcomes[s.outcome] ?? 0) + 1;
}

/**
 * Reidey's trips for `from ... to`, one request. The same status handling as
 * `fetchEarnings`: 401/403 token_rejected, a refusal with a stable `reason`
 * partner_refused, an unreadable 200 partner_malformed, the rest unavailable.
 */
export async function fetchTrips(
  ctx: PartnerContext, companyId: string, token: string, from: string, to: string,
): Promise<Fetched> {
  const url = new URL(`${ctx.endpointOrigin}/api/v1/elprofessor/trips`);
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
    return { ok: false, outcome: 'partner_unavailable', detail: null };
  } finally {
    clearTimeout(timer);
  }

  if (answer.status === 401 || answer.status === 403) {
    await ctx.admin.rpc('partner_pull_record', {
      p_company_id: companyId, p_partner: PARTNER, p_error: 'token_rejected',
    });
    return { ok: false, outcome: 'token_rejected', detail: null };
  }
  if (!answer.ok) {
    const reason = await refusalReason(answer);
    return reason
      ? { ok: false, outcome: 'partner_refused', detail: reason }
      : { ok: false, outcome: 'partner_unavailable', detail: null };
  }
  let payload: unknown;
  try {
    payload = await answer.json();
  } catch {
    return { ok: false, outcome: 'partner_malformed', detail: 'malformed' };
  }
  const read = parseTripsBody(payload, from, to);
  if (!read.ok) return { ok: false, outcome: 'partner_malformed', detail: read.problem.slice(0, 200) };
  return { ok: true, body: read.value };
}

/** Reidey's stable refusal code, or null; the sentence beside it is not kept. */
async function refusalReason(answer: Response): Promise<string | null> {
  try {
    const body = (await answer.json()) as { reason?: unknown };
    return typeof body?.reason === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(body.reason) ? body.reason : null;
  } catch {
    return null;
  }
}
