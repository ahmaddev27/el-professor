/**
 * The `trip_exports` job, the Deno half (the pure half is
 * `trip-exports-core.ts`; this file has no test of its own, like
 * `uber-pull-delivery.ts`).
 *
 * One run: the companies of `uber_pull_daily_candidates`, each read from its
 * cursor with its sealed Reidey token and applied through
 * `partner_trip_exports_apply`. The run stops at the budget or when Reidey is
 * down; the next tick goes on from the cursors.
 *
 * The report is counts and codes only: never a name, address or trip uuid. The
 * token is never logged.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { logFailure } from './otp-core.ts';
import {
  CALL_TIMEOUT_MS, MAX_PAGES, PAGE_SIZE, loadCandidates, openToken, partnerContextOf,
  type PartnerContext,
} from './uber-pull-delivery.ts';
import { MAX_UNAVAILABLE, getWithinTimeout } from './uber-trips-core.ts';
import {
  callTimeoutMs, feedUrl, inErrorBackoff, mayStartMore, orderByStaleness, readApplyAnswer, readClaimAnswer,
  readFeedAnswer, remainingMs, runOnDemand, runRing, startDeadlineMs, syncCompany,
  type ClaimAnswer, type CompanyResult, type CursorRow, type FeedError, type FeedPorts, type OnDemandAnswer,
  type RingOutcome,
} from './trip-exports-core.ts';

const FN = 'notify-expiries';
/** The browser's door logs under its own name, never as the cron. */
const ON_DEMAND_FN = 'trip-exports-fetch';
const LOG_CONTEXT = { purpose: 'trip_exports' };
const PARTNER = 'reidey';
const ID_CHUNK = 100;
const OPEN_PROBLEMS: readonly FeedError[] = ['not_connected', 'seal_unreadable', 'token_rejected', 'partner_unavailable'];

export type TripExportsRunMode = 'dry_run' | 'send';

export interface TripExportsRunItem extends CompanyResult {
  company_id: string;
}

export interface TripExportsRunReport {
  mode: TripExportsRunMode;
  companies_scanned: number;
  companies_read: number;
  failed: number;
  /** Companies the run did not reach (budget or Reidey unavailable). */
  deferred: number;
  entries: number;
  /** Companies the cron left alone: a fetch running, one just done, not a candidate, or an error under an hour old. */
  skipped: Record<string, number>;
  /** Outcome code to count of rows, over every company. */
  outcomes: Record<string, number>;
  items: TripExportsRunItem[];
}

/**
 * When this worker booted: evaluated once per worker, shared by every request
 * it serves. The runtime ends a worker 60 s after its boot, so every question
 * about the time left counts from here, never from a request's start.
 */
const WORKER_BOOTED_AT = Date.now();

export async function runTripExportsJob(
  admin: SupabaseClient, mode: TripExportsRunMode,
): Promise<TripExportsRunReport> {
  const report: TripExportsRunReport = {
    mode, companies_scanned: 0, companies_read: 0, failed: 0, deferred: 0,
    entries: 0, skipped: {}, outcomes: {}, items: [],
  };
  const { ids: scanned, cursors } = await listCompanies(admin);
  report.companies_scanned = scanned.length;
  if (mode === 'dry_run') return report;

  const ctx = partnerContextOf(admin);
  const companies = scanned.filter((id) => {
    if (!inErrorBackoff(cursors.get(id), Date.now())) return true;
    report.skipped.backoff = (report.skipped.backoff ?? 0) + 1;
    return false;
  });
  let unavailable = 0;
  for (let i = 0; i < companies.length; i++) {
    if (unavailable >= MAX_UNAVAILABLE || !mayStartMore(WORKER_BOOTED_AT, Date.now())) {
      report.deferred = companies.length - i;
      break;
    }
    const companyId = companies[i];
    try {
      const claim = await claimFetch(admin, companyId, false, null);
      if (claim.state !== 'claimed') {
        report.skipped[claim.state] = (report.skipped[claim.state] ?? 0) + 1;
        continue;
      }
      const result = await runClaimed(admin, companyId, claim.token, () =>
        runCompany(ctx, companyId, cursors.get(companyId), () => pagesAllowed(unavailable)));
      if (result.stopped === 'partner_unavailable') unavailable += 1;
      addResult(report, companyId, result);
    } catch (err) {
      report.failed += 1;
      logFailure(FN, 'company', { ...LOG_CONTEXT, company_id: companyId }, err);
    }
  }
  return report;
}

function pagesAllowed(unavailable: number): boolean {
  return unavailable < MAX_UNAVAILABLE && mayStartMore(WORKER_BOOTED_AT, Date.now());
}

async function claimFetch(
  admin: SupabaseClient, companyId: string, ring: boolean, waiter: string | null,
): Promise<ClaimAnswer> {
  const { data, error } = await admin.rpc('partner_trip_exports_fetch_claim', {
    p_company_id: companyId, p_ring: ring, p_waiter_token: waiter,
  });
  if (error) throw error;
  return readClaimAnswer(data);
}

/** The claim is given back whatever the fetch did. */
async function runClaimed<T>(
  admin: SupabaseClient, companyId: string, token: string, run: () => Promise<T>, fn = FN,
): Promise<T> {
  try {
    return await run();
  } finally {
    await releaseFetch(admin, companyId, token, fn);
  }
}

async function releaseFetch(admin: SupabaseClient, companyId: string, token: string, fn = FN): Promise<void> {
  const { error } = await admin.rpc('partner_trip_exports_fetch_release', { p_company_id: companyId, p_token: token });
  if (error) logFailure(fn, 'release', { ...LOG_CONTEXT, company_id: companyId }, error);
}

/**
 * A ring from Reidey, after its commit. The same claim, the same `runCompany`
 * and the same writer as the cron; the ring only decides when to ask.
 */
export async function runTripExportsRing(admin: SupabaseClient, companyId: string): Promise<RingOutcome> {
  const ctx = partnerContextOf(admin);
  try {
    const outcome = await runRing({
      claim: (waiter) => claimFetch(admin, companyId, true, waiter),
      release: (token) => releaseFetch(admin, companyId, token),
      async fetchCompany() {
        const cursor = (await loadCursors(admin, [companyId])).get(companyId);
        const result = await runCompany(ctx, companyId, cursor, () => mayStartMore(WORKER_BOOTED_AT, Date.now()));
        console.log(JSON.stringify({
          level: 'info', fn: FN, step: 'ring', job: 'trip_exports', company_id: companyId,
          pages: result.pages, entries: result.entries, stopped: result.stopped,
        }));
      },
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
    }, startDeadlineMs(WORKER_BOOTED_AT));
    console.log(JSON.stringify({ level: 'info', fn: FN, step: 'ring_outcome', job: 'trip_exports', company_id: companyId, outcome }));
    return outcome;
  } catch (err) {
    logFailure(FN, 'ring', { ...LOG_CONTEXT, company_id: companyId }, err);
    console.log(JSON.stringify({ level: 'info', fn: FN, step: 'ring_outcome', job: 'trip_exports', company_id: companyId, outcome: 'budget' }));
    return 'budget';
  }
}

/**
 * A person opened a note's trips and none of ours fits (the browser decided
 * that). The same claim, cursor, `runCompany` and writer as the cron and the
 * ring; what is new here is only the pause of `onDemandPause` and the answer.
 * Never throws: whatever fails is logged and answered `unavailable`.
 */
export async function runTripExportsOnDemand(admin: SupabaseClient, companyId: string): Promise<OnDemandAnswer> {
  const ctx = partnerContextOf(admin);
  const pagesAllowed = () => mayStartMore(WORKER_BOOTED_AT, Date.now());
  const run = await runOnDemand({
    readCursor: async () => (await loadCursors(admin, [companyId])).get(companyId),
    claim: () => claimFetch(admin, companyId, false, null),
    runClaimed: (token, work) => runClaimed(admin, companyId, token, work, ON_DEMAND_FN),
    runCompany: (cursor) => runCompany(ctx, companyId, cursor, pagesAllowed, ON_DEMAND_FN),
    mayStartMore: pagesAllowed,
    now: () => Date.now(),
    logFailure: (step, err) => logFailure(ON_DEMAND_FN, step, { ...LOG_CONTEXT, company_id: companyId }, err),
  });
  if (run.result) {
    console.log(JSON.stringify({
      level: 'info', fn: ON_DEMAND_FN, step: 'fetch', job: 'trip_exports', company_id: companyId,
      pages: run.result.pages, entries: run.result.entries, stopped: run.result.stopped,
    }));
  }
  return run.answer;
}

function addResult(report: TripExportsRunReport, companyId: string, result: CompanyResult): void {
  report.companies_read += 1;
  report.entries += result.entries;
  for (const [key, n] of Object.entries(result.outcomes)) report.outcomes[key] = (report.outcomes[key] ?? 0) + n;
  report.items.push({ company_id: companyId, ...result });
}

async function listCompanies(admin: SupabaseClient): Promise<{ ids: string[]; cursors: Map<string, CursorRow> }> {
  const ids: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await loadCandidates(admin, after);
    if (rows.length === 0) break;
    after = rows[rows.length - 1].company_id;
    for (const row of rows) ids.push(row.company_id);
    if (rows.length < PAGE_SIZE) break;
  }
  const cursors = await loadCursors(admin, ids);
  return { ids: orderByStaleness(ids, cursors), cursors };
}

/** One read for the cursor state: chunked, because an answer is capped at 1000 rows and the filter travels in the URL. */
async function loadCursors(admin: SupabaseClient, ids: string[]): Promise<Map<string, CursorRow>> {
  const cursors = new Map<string, CursorRow>();
  for (let from = 0; from < ids.length; from += ID_CHUNK) {
    const { data, error } = await admin.from('partner_trip_export_cursors')
      .select('company_id, last_ok_at, last_error, last_error_at, ledger_uuid, last_seq')
      .in('company_id', ids.slice(from, from + ID_CHUNK));
    if (error) throw error;
    for (const row of data ?? []) {
      cursors.set(row.company_id, {
        ledgerUuid: row.ledger_uuid ?? null, lastSeq: Number(row.last_seq ?? 0),
        lastOkAt: row.last_ok_at ?? null, lastErrorAt: row.last_error_at ?? null,
        lastError: (row.last_error ?? null) as FeedError | null,
      });
    }
  }
  return cursors;
}

async function runCompany(
  ctx: PartnerContext, companyId: string, cursor: CursorRow | undefined,
  mayContinue: () => boolean, fn = FN,
): Promise<CompanyResult> {
  const token = await openToken(ctx, companyId);
  if (token.value === null) {
    const problem = token.problem ?? 'failed';
    // Our own fault (no key, RPC or cipher error): thrown so the run counts and logs it.
    if (problem === 'failed') throw new Error('the partner token could not be opened');
    if (!OPEN_PROBLEMS.includes(problem as FeedError)) throw new Error('the partner token could not be opened');
    const code = problem as FeedError;
    await recordError(ctx.admin, companyId, code, fn);
    return { pages: 0, entries: 0, outcomes: {}, stopped: code };
  }
  const start = { ledgerUuid: cursor?.ledgerUuid ?? null, lastSeq: cursor?.lastSeq ?? 0 };
  return syncCompany(portsOf(ctx, companyId, token.value, mayContinue, fn), start);
}

async function recordError(admin: SupabaseClient, companyId: string, code: FeedError, fn = FN): Promise<void> {
  const { error } = await admin.rpc('partner_trip_exports_fetch_failed', {
    p_company_id: companyId, p_error: code,
  });
  if (error) logFailure(fn, 'record_error', { ...LOG_CONTEXT, company_id: companyId }, error);
}

function portsOf(
  ctx: PartnerContext, companyId: string, token: string, mayContinue: () => boolean, fn = FN,
): FeedPorts {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
  return {
    mayContinue,
    async fetchPage(after) {
      const url = feedUrl(ctx.endpointOrigin, after);
      return readFeedAnswer(await getWithinTimeout(url, { headers }, callTimeoutMs(CALL_TIMEOUT_MS, WORKER_BOOTED_AT, Date.now())), after);
    },
    async apply(ledgerUuid, after, entries) {
      const { data, error } = await ctx.admin.rpc('partner_trip_exports_apply', {
        p_company_id: companyId, p_ledger_uuid: ledgerUuid, p_after: after, p_entries: entries,
      }).abortSignal(AbortSignal.timeout(remainingMs(WORKER_BOOTED_AT, Date.now())));
      if (!error) return readApplyAnswer(data);
      logFailure(fn, 'apply', { ...LOG_CONTEXT, company_id: companyId }, error);
      return { kind: 'failed' };
    },
    async recordError(code) {
      await recordError(ctx.admin, companyId, code, fn);
      // Only a 401 marks the stored token; a 403 is an allow-list, not the token.
      if (code !== 'token_rejected') return;
      const { error } = await ctx.admin.rpc('partner_pull_record', {
        p_company_id: companyId, p_partner: PARTNER, p_error: 'token_rejected',
      });
      if (error) logFailure(fn, 'record', { ...LOG_CONTEXT, company_id: companyId }, error);
    },
  };
}
