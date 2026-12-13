/**
 * The scheduled Uber trips pull, the Deno half (the pure half is
 * `uber-trips-core.ts`; this file has no test of its own, like
 * `uber-pull-delivery.ts`).
 *
 * One run: candidates from `uber_pull_daily_candidates`; per company, in turn,
 * the seven days claimed immediately before its ONE Reidey GET over the claimed
 * range, ONE `fahrtenbuch_uber_trips_apply` call, then every claimed day settled
 * from the writer's day entry. A failure of a company settles every claimed day
 * of that company with that outcome. The budget and the Reidey-unavailable stop
 * are checked before each company's claim, so a company the run does not reach
 * is never claimed and the next tick takes it.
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
  applyErrorOutcome, dayReason, getWithinTimeout, mayReachNextCompany, parseTripsBody, partitionClaim,
  refusalReasonOf, unknownStatusDetail, windowDays,
  type TripsBody,
} from './uber-trips-core.ts';

const FN = 'notify-expiries';
const LOG_CONTEXT = { purpose: 'uber_trips' };
const PARTNER = 'reidey';
export type UberTripsRunMode = 'dry_run' | 'send';

export interface UberTripsRunItem {
  company_id: string;
  /** Which pass claimed the days: the window (default) or the backfill. */
  pass?: 'window' | 'backfill';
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
  /** Companies the run did not reach (budget or Reidey unavailable): never claimed, so the next tick takes them. */
  deferred: number;
  /** The backfill pass over older empty days (20261213160000), on the same run and budget. */
  backfill_claimed: number;
  backfill_already_held: number;
  backfill_claim_failed: number;
  backfill_deferred: number;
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
  held_back: unknown; needsReview: number;
}

export async function runUberTripsJob(
  admin: SupabaseClient, mode: UberTripsRunMode, now: Date = new Date(),
): Promise<UberTripsRunReport> {
  const startedAt = Date.now();
  const { today, days } = windowDays(now);
  const report: UberTripsRunReport = {
    mode, today, companies_scanned: 0, claimed: 0, already_held: 0, claim_failed: 0,
    failed: 0, deferred: 0, backfill_claimed: 0, backfill_already_held: 0,
    backfill_claim_failed: 0, backfill_deferred: 0, outcomes: {}, items: [],
  };
  const companies = await listCompanies(admin, report);
  if (mode === 'dry_run') {
    for (const id of companies) {
      report.items.push({ company_id: id, pass: 'window', days: days.length });
      const { data: pick } = await admin.rpc('uber_trip_backfill_days', { p_company_id: id });
      const n = Array.isArray(pick) ? pick.length : 0;
      if (n > 0) report.items.push({ company_id: id, pass: 'backfill', days: n });
    }
    return report;
  }

  const ctx = partnerContextOf(admin);
  let unavailable = 0;
  for (let i = 0; i < companies.length; i++) {
    if (!mayReachNextCompany(startedAt, Date.now(), unavailable)) {
      report.deferred += companies.length - i;
      break;
    }
    const companyId = companies[i];
    const list = await claimCompany(admin, companyId, days, today, report);
    if (list.length === 0) continue;
    const item: UberTripsRunItem = { company_id: companyId, days: list.length, outcomes: {} };
    report.items.push(item);
    try {
      const outcome = await runCompany(ctx, companyId, list, report, item);
      if (outcome === 'partner_unavailable') unavailable += 1;
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'company', { ...LOG_CONTEXT, company_id: companyId }, err);
      await settleAll(admin, list, simple('failed', 'exception'), report, item);
    }
  }

  // The backfill pass: older empty days (20261213160000), on the same run, under
  // the same budget and the same Reidey-unavailable stop as the window pass.
  for (let i = 0; i < companies.length; i++) {
    if (!mayReachNextCompany(startedAt, Date.now(), unavailable)) {
      report.backfill_deferred += companies.length - i;
      break;
    }
    const companyId = companies[i];
    const list = await claimBackfill(admin, companyId, today, report);
    if (list.length === 0) continue;
    const item: UberTripsRunItem = { company_id: companyId, pass: 'backfill', days: list.length, outcomes: {} };
    report.items.push(item);
    try {
      const outcome = await runCompany(ctx, companyId, list, report, item);
      if (outcome === 'partner_unavailable') unavailable += 1;
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'company_backfill', { ...LOG_CONTEXT, company_id: companyId }, err);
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

/** One company's seven days, yesterday first, claimed just before its GET. */
async function claimCompany(
  admin: SupabaseClient, companyId: string, days: string[], today: string, report: UberTripsRunReport,
): Promise<Claimed[]> {
  const list: Claimed[] = [];
  for (const day of days) {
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
    list.push({ day, runId: data });
  }
  return list;
}

/** One company's old empty days (the SQL picker decides the batch), claimed for this morning. */
async function claimBackfill(
  admin: SupabaseClient, companyId: string, today: string, report: UberTripsRunReport,
): Promise<Claimed[]> {
  const { data: pick, error } = await admin.rpc('uber_trip_backfill_days', { p_company_id: companyId });
  if (error) {
    report.backfill_claim_failed += 1;
    logFailure(FN, 'backfill_days', { ...LOG_CONTEXT, company_id: companyId }, error);
    return [];
  }
  const batch = Array.isArray(pick) ? (pick as string[]) : [];
  const list: Claimed[] = [];
  for (const day of batch) {
    const { data, error: claimError } = await admin.rpc('uber_trip_backfill_claim', {
      p_company_id: companyId, p_day: day, p_occurrence: today,
    });
    if (claimError) {
      report.backfill_claim_failed += 1;
      logFailure(FN, 'backfill_claim', { ...LOG_CONTEXT, company_id: companyId }, claimError);
      continue;
    }
    if (typeof data !== 'string') { report.backfill_already_held += 1; continue; }
    report.backfill_claimed += 1;
    list.push({ day, runId: data });
  }
  return list;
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
  return await applyAndSettle(ctx, companyId, list, fetched.body, report, item);
}

async function applyAndSettle(
  ctx: PartnerContext, companyId: string, list: Claimed[], body: TripsBody, report: UberTripsRunReport,
  item: UberTripsRunItem,
): Promise<string> {
  const part = partitionClaim(body, list.map((c) => c.day));
  // A held day is settled first and never reaches the writer.
  for (const c of list) {
    const h = part.held.get(c.day);
    if (h) await settleOne(ctx.admin, c, simple('unknown_status', unknownStatusDetail(h)), report, item);
  }
  const rest = list.filter((c) => !part.held.has(c.day));
  if (rest.length === 0) return 'unknown_status';
  const { data, error } = await ctx.admin.rpc('fahrtenbuch_uber_trips_apply', {
    p_company_id: companyId, p_from: part.from, p_to: part.to, p_ready_days: part.readyDays, p_trips: part.trips,
  });
  if (error) {
    // Fixed detail: the error text could carry row content.
    logFailure(FN, 'apply', { ...LOG_CONTEXT, company_id: companyId }, error);
    const outcome = applyErrorOutcome(error as { hint?: string | null });
    await settleAll(ctx.admin, rest, outcome === 'failed' ? simple('failed', 'apply_failed') : simple(outcome, 'writer_refused'), report, item);
    return outcome;
  }
  const answer = data as { ok?: boolean; reason?: string; days?: WriterDay[] } | null;
  if (answer?.ok !== true || !Array.isArray(answer.days)) {
    const outcome = answer?.reason === 'company_blocked' ? 'company_blocked' : 'refused';
    await settleAll(ctx.admin, rest, simple(outcome, null), report, item);
    return outcome;
  }
  const byDay = new Map(answer.days.map((d) => [d.day, d]));
  for (const c of rest) await settleOne(ctx.admin, c, settlementOf(byDay.get(c.day), dayReason(body, c.day)), report, item);
  return 'ok';
}

interface WriterDay {
  day: string; outcome: string; inserted?: number; changed_seen?: number; unchanged?: number;
  held_back?: unknown; needs_review?: number;
}

function settlementOf(day: WriterDay | undefined, reason: string | null): Settlement {
  if (!day || typeof day.outcome !== 'string') return simple('failed', 'day_missing_in_answer');
  return {
    outcome: day.outcome,
    detail: day.outcome === 'partner_not_ready' ? reason : null,
    inserted: day.inserted ?? 0, changed: day.changed_seen ?? 0, unchanged: day.unchanged ?? 0,
    held_back: day.held_back ?? null, needsReview: day.needs_review ?? 0,
  };
}

function simple(outcome: string, detail: string | null): Settlement {
  return { outcome, detail, inserted: 0, changed: 0, unchanged: 0, held_back: null, needsReview: 0 };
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
    p_needs_review: s.needsReview,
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

  const timed = await getWithinTimeout(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  }, CALL_TIMEOUT_MS);
  if (timed.kind === 'unavailable') return { ok: false, outcome: 'partner_unavailable', detail: null };

  if (timed.status === 401 || timed.status === 403) {
    await ctx.admin.rpc('partner_pull_record', {
      p_company_id: companyId, p_partner: PARTNER, p_error: 'token_rejected',
    });
    return { ok: false, outcome: 'token_rejected', detail: null };
  }
  if (!timed.ok) {
    const reason = refusalReasonOf(timed.body);
    return reason
      ? { ok: false, outcome: 'partner_refused', detail: reason }
      : { ok: false, outcome: 'partner_unavailable', detail: null };
  }
  if (!timed.bodyReadable) return { ok: false, outcome: 'partner_malformed', detail: 'malformed' };
  const read = parseTripsBody(timed.body, from, to);
  if (!read.ok) return { ok: false, outcome: 'partner_malformed', detail: read.problem.slice(0, 200) };
  return { ok: true, body: read.value };
}
