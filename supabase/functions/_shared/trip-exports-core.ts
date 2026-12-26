/**
 * Reidey's trip export feed: a strict reading of
 * `GET /api/v1/elprofessor/trip-exports?after=&limit=` and the order in which
 * one company's pages are applied. Everything that touches a network or the
 * database is handed in, so this file is tested in Node.
 *
 * No Deno, `npm:` or `jsr:` import.
 *
 * The request's `after` is the acknowledgement, so it only ever carries a
 * sequence number the database has committed.
 */
import { refusalReasonOf, tripProblem, type TimedAnswer } from './uber-trips-core.ts';

export const FEED_PATH = '/api/v1/elprofessor/trip-exports';
/** One page is one database transaction, so it stays well under the contract's 500. */
export const FEED_LIMIT = 200;

export type FeedEntry =
  | { seq: number; state: 'exported'; uber_trip_uuid: string; exported_at: string; trip: Record<string, unknown> | null }
  | { seq: number; state: 'withdrawn'; uber_trip_uuid: string };

export interface FeedPage {
  ledgerUuid: string;
  headSeq: number;
  entries: FeedEntry[];
}

/** The values `partner_trip_export_cursors.last_error` admits. */
export type FeedError =
  | 'not_connected' | 'seal_unreadable' | 'token_rejected' | 'partner_forbidden' | 'route_missing'
  | 'cursor_ahead' | 'partner_refused' | 'partner_unavailable' | 'partner_malformed' | 'apply_failed';

export type FeedAnswer = { ok: true; page: FeedPage } | { ok: false; error: FeedError };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function feedUrl(origin: string, after: number, limit: number = FEED_LIMIT): URL {
  const url = new URL(FEED_PATH, origin);
  url.searchParams.set('after', String(after));
  url.searchParams.set('limit', String(limit));
  return url;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isSequence(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v < 1e15;
}

/**
 * The exported trip as it goes to the database. A trip that breaks the contract
 * travels as null and is recorded `not_storable`: it must not hold the cursor.
 */
function exportedTrip(raw: unknown, uuid: string): { trip: Record<string, unknown> | null } | null {
  if (tripProblem(raw) !== null) return { trip: null };
  const trip = raw as Record<string, unknown>;
  const same = String(trip.uber_trip_uuid).toLowerCase() === uuid.toLowerCase();
  return same ? { trip } : null;
}

function readEntry(raw: unknown): FeedEntry | null {
  if (!isObject(raw) || !isSequence(raw.seq)) return null;
  const uuid = raw.uber_trip_uuid;
  if (typeof uuid !== 'string' || !UUID.test(uuid)) return null;
  if (raw.state === 'withdrawn') return { seq: raw.seq, state: 'withdrawn', uber_trip_uuid: uuid };
  if (raw.state !== 'exported') return null;
  if (typeof raw.exported_at !== 'string' || !INSTANT.test(raw.exported_at)) return null;
  const read = exportedTrip(raw.trip, uuid);
  if (!read) return null;
  return { seq: raw.seq, state: 'exported', uber_trip_uuid: uuid, exported_at: raw.exported_at, trip: read.trip };
}

/** Sequence numbers strictly above the cursor and increasing, one entry per trip. */
function readEntries(raw: unknown, after: number, headSeq: number): FeedEntry[] | null {
  if (!Array.isArray(raw) || raw.length > FEED_LIMIT) return null;
  const entries: FeedEntry[] = [];
  const seen = new Set<string>();
  let last = after;
  for (const item of raw) {
    const entry = readEntry(item);
    if (!entry || entry.seq <= last || entry.seq > headSeq) return null;
    const key = entry.uber_trip_uuid.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
    last = entry.seq;
    entries.push(entry);
  }
  return entries;
}

/** The whole envelope, or null: an answer that is partly wrong applies nothing. */
export function parseFeedBody(body: unknown, after: number): FeedPage | null {
  const data = isObject(body) ? body.data : null;
  if (!isObject(data) || data.time_zone !== 'Europe/Berlin') return null;
  const { ledger_uuid: ledger, head_seq: head } = data;
  if (typeof ledger !== 'string' || !UUID.test(ledger) || !isSequence(head)) return null;
  const entries = readEntries(data.entries, after, head);
  return entries ? { ledgerUuid: ledger.toLowerCase(), headSeq: head, entries } : null;
}

function refusalError(status: number, body: unknown): FeedError {
  if (status === 401) return 'token_rejected';
  if (status === 403) return 'partner_forbidden';
  if (status === 404) return 'route_missing';
  if (status === 422 && refusalReasonOf(body) === 'cursor_ahead') return 'cursor_ahead';
  if (status === 429 || status >= 500) return 'partner_unavailable';
  return 'partner_refused';
}

export function readFeedAnswer(answer: TimedAnswer, after: number): FeedAnswer {
  if (answer.kind === 'unavailable') return { ok: false, error: 'partner_unavailable' };
  if (!answer.ok) return { ok: false, error: refusalError(answer.status, answer.body) };
  const page = answer.bodyReadable ? parseFeedBody(answer.body, after) : null;
  return page ? { ok: true, page } : { ok: false, error: 'partner_malformed' };
}

export interface FeedCursor {
  ledgerUuid: string | null;
  lastSeq: number;
}

/** What `partner_trip_exports_apply` answered; `failed` is a call that errored. */
export type ApplyAnswer =
  | { kind: 'applied'; lastSeq: number; outcomes: Record<string, number> }
  | { kind: 'company_blocked' }
  | { kind: 'cursor_moved' }
  | { kind: 'failed' };

export interface FeedPorts {
  fetchPage(after: number): Promise<FeedAnswer>;
  apply(ledgerUuid: string, after: number, entries: FeedEntry[]): Promise<ApplyAnswer>;
  recordError(error: FeedError): Promise<void>;
  /** Whether the run still has time for another page. */
  mayContinue(): boolean;
}

export interface CompanyResult {
  pages: number;
  entries: number;
  outcomes: Record<string, number>;
  /** Null when the company is up to date; otherwise why this run stopped. */
  stopped: FeedError | 'company_blocked' | 'cursor_moved' | 'budget' | null;
}

type Step = { after: number; page: FeedPage } | { error: FeedError };

/**
 * One page from the cursor. A ledger that is not the one the cursor belongs to
 * counts from zero, so it is asked again from there.
 */
async function nextPage(ports: FeedPorts, cursor: FeedCursor): Promise<Step> {
  const first = await ports.fetchPage(cursor.lastSeq);
  const known = first.ok && (cursor.ledgerUuid === first.page.ledgerUuid || cursor.lastSeq === 0);
  if (first.ok && known) return { after: cursor.lastSeq, page: first.page };
  if (!first.ok && (first.error !== 'cursor_ahead' || cursor.lastSeq === 0)) return { error: first.error };
  const again = await ports.fetchPage(0);
  if (!again.ok) return { error: again.error };
  // The same ledger that says our cursor is ahead of it: never rewind it.
  if (again.page.ledgerUuid === cursor.ledgerUuid) return { error: 'cursor_ahead' };
  return { after: 0, page: again.page };
}

function addCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [key, n] of Object.entries(from)) into[key] = (into[key] ?? 0) + n;
}

async function stopWith(ports: FeedPorts, result: CompanyResult, error: FeedError): Promise<CompanyResult> {
  await ports.recordError(error);
  return { ...result, stopped: error };
}

/**
 * Applies pages from the cursor while they come back full. An empty page is
 * applied too: that is where the database retries the days that failed.
 */
export async function syncCompany(ports: FeedPorts, start: FeedCursor): Promise<CompanyResult> {
  const result: CompanyResult = { pages: 0, entries: 0, outcomes: {}, stopped: null };
  let cursor = start;
  for (;;) {
    const step = await nextPage(ports, cursor);
    if ('error' in step) return stopWith(ports, result, step.error);
    const { after, page } = step;
    const applied = await ports.apply(page.ledgerUuid, after, page.entries);
    if (applied.kind === 'failed') return stopWith(ports, result, 'apply_failed');
    if (applied.kind !== 'applied') return { ...result, stopped: applied.kind };
    result.pages += 1;
    result.entries += page.entries.length;
    addCounts(result.outcomes, applied.outcomes);
    if (page.entries.length < FEED_LIMIT) return result;
    if (!ports.mayContinue()) return { ...result, stopped: 'budget' };
    cursor = { ledgerUuid: page.ledgerUuid, lastSeq: applied.lastSeq };
  }
}

/** What the cursor table says about one company, read in one chunked query. */
export interface CursorRow {
  ledgerUuid: string | null;
  lastSeq: number;
  lastOkAt: string | null;
  lastErrorAt: string | null;
}

/** Main router's `workerTimeoutMs`; a test reads that file and compares. */
export const WORKER_LIFETIME_MS = 60_000;
/** Left for the answer and the last record after the run's own work. */
export const SAFETY_MARGIN_MS = 5_000;
/**
 * No new company and no new page after this long from the job's start. A ring
 * counts it from its claim, not from its request: waiting is not working.
 */
export const START_BUDGET_MS = 20_000;
/** How long a ring waits for its turn: the database's waiter, `c_wait` in 20261225110000 (a test compares). */
export const RING_WAIT_MS = 35_000;
/** The least time left, at the end of a wait or before a ring's next page, that still makes starting it worth it. */
export const MIN_FETCH_MS = 10_000;

/** A ring's waiting ends with the waiter, counted from the ring's request. */
export function ringWaitDeadline(requestStartedMs: number): number {
  return requestStartedMs + RING_WAIT_MS;
}
/** The cron leaves a company alone this long after an error (the cron runs hourly). */
export const ERROR_BACKOFF_MS = 55 * 60_000;

/** Time left before the worker's own limit, never negative. */
export function remainingMs(startedAtMs: number, nowMs: number): number {
  return Math.max(0, WORKER_LIFETIME_MS - SAFETY_MARGIN_MS - (nowMs - startedAtMs));
}

/**
 * Whether a ring's fetch may start another page. Its start budget counts from
 * the claim, but the worker ends counted from the request, so a fetch begun at
 * the end of a wait also stops while a page still has time to finish: a page
 * cut by the worker's end would be recorded as an error and put the company
 * into the cron's error backoff.
 */
export function ringMayContinue(claimedAtMs: number, requestStartedMs: number, nowMs: number): boolean {
  return mayStartMore(claimedAtMs, nowMs) && remainingMs(requestStartedMs, nowMs) >= MIN_FETCH_MS;
}

/** Whether a new company or page may still be started. */
export function mayStartMore(startedAtMs: number, nowMs: number): boolean {
  return nowMs - startedAtMs < START_BUDGET_MS;
}

/** The GET's timeout: its own ceiling, or what the worker has left. */
export function callTimeoutMs(callCeilingMs: number, startedAtMs: number, nowMs: number): number {
  return Math.min(callCeilingMs, remainingMs(startedAtMs, nowMs));
}

const at = (iso: string | null): number => (iso ? Date.parse(iso) : 0);

/** The later of the last good run and the last error: when this company was last tried. */
function lastTried(row: CursorRow | undefined): number {
  return row ? Math.max(at(row.lastOkAt), at(row.lastErrorAt)) : 0;
}

/**
 * Never read first, then the longest since the last try, a good run or an
 * error alike: a company whose reads keep failing must not sit at the front
 * of every tick and starve the others.
 */
export function orderByStaleness(ids: string[], cursors: ReadonlyMap<string, CursorRow>): string[] {
  return [...ids].sort((a, b) => lastTried(cursors.get(a)) - lastTried(cursors.get(b)) || a.localeCompare(b));
}

/** The cron's backoff: an error younger than `ERROR_BACKOFF_MS` is not retried yet. */
export function inErrorBackoff(row: CursorRow | undefined, nowMs: number): boolean {
  return !!row?.lastErrorAt && nowMs - at(row.lastErrorAt) < ERROR_BACKOFF_MS;
}

/** What `partner_trip_exports_fetch_claim` answers. */
export type ClaimAnswer =
  | { state: 'claimed'; token: string }
  | { state: 'wait'; waiterToken: string; retryAfterMs: number }
  | { state: 'busy' | 'recent' | 'coalesced' | 'covered' | 'superseded' | 'expired' | 'not_candidate' };

const CLAIM_STATES = ['busy', 'recent', 'coalesced', 'covered', 'superseded', 'expired', 'not_candidate'] as const;

/** The RPC's jsonb answer; anything unexpected reads as `not_candidate`, so nothing is fetched. */
export function readClaimAnswer(data: unknown): ClaimAnswer {
  if (!isObject(data)) return { state: 'not_candidate' };
  if (data.state === 'claimed' && typeof data.token === 'string') return { state: 'claimed', token: data.token };
  if (data.state === 'wait' && typeof data.waiter_token === 'string' && typeof data.retry_after_ms === 'number') {
    return { state: 'wait', waiterToken: data.waiter_token, retryAfterMs: data.retry_after_ms };
  }
  const found = CLAIM_STATES.find((s) => s === data.state);
  return { state: found ?? 'not_candidate' };
}

export interface RingPorts {
  /** `partner_trip_exports_fetch_claim` with p_ring true; the token only after a `wait`. */
  claim(waiterToken: string | null): Promise<ClaimAnswer>;
  release(token: string): Promise<void>;
  fetchCompany(): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export type RingOutcome = 'fetched' | 'budget' | Exclude<ClaimAnswer['state'], 'claimed' | 'wait'>;

/**
 * One ring. The first claim is counted by the database; when a fetch is
 * running or the window is shut it becomes the one waiter and polls with its
 * token until it may fetch (that fetch is the trailing one, started after the
 * running one ended, so it sees what rang meanwhile). Every other ring in that
 * time is `coalesced`, and a waiter a later fetch has covered stops. Never two
 * fetches of one company at once, because every fetch holds a claim.
 */
export async function runRing(ports: RingPorts, deadlineMs: number): Promise<RingOutcome> {
  let waiter: string | null = null;
  for (;;) {
    if (ports.now() >= deadlineMs) return 'budget';
    const answer = await ports.claim(waiter);
    if (answer.state === 'wait') {
      waiter = answer.waiterToken;
      await ports.sleep(Math.min(answer.retryAfterMs, Math.max(0, deadlineMs - ports.now())));
      continue;
    }
    if (answer.state !== 'claimed') return answer.state;
    try {
      await ports.fetchCompany();
    } finally {
      await ports.release(answer.token);
    }
    return 'fetched';
  }
}

/** The RPC's jsonb answer. Anything unexpected is a failed apply. */
export function readApplyAnswer(data: unknown): ApplyAnswer {
  if (!isObject(data)) return { kind: 'failed' };
  if (data.ok === false) {
    if (data.reason === 'company_blocked' || data.reason === 'cursor_moved') return { kind: data.reason };
    return { kind: 'failed' };
  }
  if (data.ok !== true || !isSequence(data.last_seq) || !isObject(data.outcomes)) return { kind: 'failed' };
  return { kind: 'applied', lastSeq: data.last_seq, outcomes: data.outcomes as Record<string, number> };
}
