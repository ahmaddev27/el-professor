import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ERROR_BACKOFF_MS, MIN_START_MS, RING_WAIT_MS, SAFETY_MARGIN_MS, WORKER_LIFETIME_MS, callTimeoutMs,
  inErrorBackoff, mayStartMore, readClaimAnswer, remainingMs, runRing, startDeadlineMs,
  type ClaimAnswer, type CursorRow, type RingPorts,
  FEED_LIMIT, feedUrl, orderByStaleness, parseFeedBody, readApplyAnswer, readFeedAnswer, syncCompany,
  type ApplyAnswer, type FeedAnswer, type FeedCursor, type FeedEntry, type FeedPorts,
} from './trip-exports-core.ts';

const LEDGER = '99999999-9999-4999-8999-999999999999';
const OTHER_LEDGER = '88888888-8888-4888-8888-888888888888';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function trip(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uber_trip_uuid: uuid(n), uber_driver_uuid: null, uber_vehicle_uuid: null,
    driver_first_name: 'Max', driver_last_name: 'Muster', plate: 'XX-AB 123', service_type: 'Taxi',
    pickup_address: 'Musterstrasse 1', dropoff_address: 'Beispielweg 2', product_type: 'UberX',
    payment_method: 'cash', ordered_at: '2026-12-01 10:00:00', arrived_at: null, dispatched_at: null,
    started_at: '2026-12-01 10:05:00', distance_km: 4.25, status: 'completed',
    vehicle_position_at_dispatch: null, fare_cents: 1250, rider_total_cents: null,
    ...over,
  };
}

const exported = (seq: number, over: Record<string, unknown> = {}) => ({
  seq, state: 'exported', uber_trip_uuid: uuid(seq), exported_at: '2026-12-02T08:00:00+01:00',
  trip: trip(seq), ...over,
});
const withdrawn = (seq: number) => ({ seq, state: 'withdrawn', uber_trip_uuid: uuid(seq) });
const body = (entries: unknown[], over: Record<string, unknown> = {}) => ({
  data: { ledger_uuid: LEDGER, head_seq: 1000, time_zone: 'Europe/Berlin', entries, ...over },
});

describe('feedUrl', () => {
  it('carries the committed cursor and the page size', () => {
    expect(feedUrl('https://partner.example', 41).href)
      .toBe(`https://partner.example/api/v1/elprofessor/trip-exports?after=41&limit=${FEED_LIMIT}`);
  });
});

describe('parseFeedBody', () => {
  it('reads an export and a withdrawal', () => {
    const page = parseFeedBody(body([exported(5), withdrawn(6)]), 4);
    expect(page?.ledgerUuid).toBe(LEDGER);
    expect(page?.entries.map((e) => [e.seq, e.state])).toEqual([[5, 'exported'], [6, 'withdrawn']]);
  });

  it('accepts an empty page', () => {
    expect(parseFeedBody(body([]), 4)?.entries).toEqual([]);
  });

  it.each([
    ['another time zone', body([], { time_zone: 'UTC' })],
    ['a ledger that is no uuid', body([], { ledger_uuid: 'x' })],
    ['a head that is no number', body([], { head_seq: '1000' })],
    ['entries that are no list', body([], { entries: {} })],
    ['no data', { entries: [] }],
  ])('refuses %s', (_name, b) => {
    expect(parseFeedBody(b, 4)).toBeNull();
  });

  it.each([
    ['a sequence at the cursor', [exported(4)]],
    ['sequences out of order', [exported(6), exported(5)]],
    ['a sequence above the head', [exported(1001)]],
    ['a fractional sequence', [exported(5, { seq: 5.5 })]],
    ['a trip twice', [exported(5), { ...withdrawn(6), uber_trip_uuid: uuid(5) }]],
    ['an unknown state', [exported(5, { state: 'deleted' })]],
    ['a uuid that is none', [exported(5, { uber_trip_uuid: 'x' })]],
    ['an instant without offset', [exported(5, { exported_at: '2026-12-02T08:00:00' })]],
    ['a trip that is another trip', [exported(5, { trip: trip(7) })]],
  ])('refuses the whole page for %s', (_name, entries) => {
    expect(parseFeedBody(body(entries), 4)).toBeNull();
  });

  it('refuses one trip twice in two spellings', () => {
    const id = 'abcdef00-0000-4000-8000-000000000001';
    const twice = [
      { seq: 5, state: 'withdrawn', uber_trip_uuid: id },
      { seq: 6, state: 'withdrawn', uber_trip_uuid: id.toUpperCase() },
    ];
    expect(parseFeedBody(body(twice), 4)).toBeNull();
  });

  it('reads the ledger in lower case, so its spelling never makes it new', () => {
    const ledger = 'abcdef00-0000-4000-8000-000000000002';
    expect(parseFeedBody(body([], { ledger_uuid: ledger.toUpperCase() }), 4)?.ledgerUuid).toBe(ledger);
  });

  it('refuses more entries than were asked for', () => {
    const many = Array.from({ length: FEED_LIMIT + 1 }, (_, i) => withdrawn(i + 1));
    expect(parseFeedBody(body(many), 0)).toBeNull();
  });

  it('sends a trip outside the contract as null, so it never holds the cursor', () => {
    const page = parseFeedBody(body([exported(5, { trip: trip(5, { fare_cents: 1.5 }) }), exported(6)]), 4);
    expect(page?.entries.map((e) => e.state === 'exported' && e.trip === null)).toEqual([true, false]);
  });
});

describe('readFeedAnswer', () => {
  const answer = (status: number, b: unknown = null, bodyReadable = true) =>
    ({ kind: 'answer' as const, status, ok: status < 300, body: b, bodyReadable });

  it.each([
    [401, 'token_rejected'], [403, 'partner_forbidden'], [404, 'route_missing'],
    [422, 'partner_refused'], [429, 'partner_unavailable'], [500, 'partner_unavailable'],
  ])('status %i is %s', (status, error) => {
    expect(readFeedAnswer(answer(status), 0)).toEqual({ ok: false, error });
  });

  it('knows a cursor ahead of the ledger', () => {
    const refused = answer(422, { reason: 'cursor_ahead' });
    const read = readFeedAnswer(refused, 9);
    expect(read).toEqual({ ok: false, error: 'cursor_ahead' });
  });

  it('a timeout is unavailable and an unreadable body malformed', () => {
    expect(readFeedAnswer({ kind: 'unavailable' }, 0)).toEqual({ ok: false, error: 'partner_unavailable' });
    expect(readFeedAnswer(answer(200, body([]), false), 0)).toEqual({ ok: false, error: 'partner_malformed' });
    expect(readFeedAnswer(answer(200, {}), 0)).toEqual({ ok: false, error: 'partner_malformed' });
  });
});

describe('readApplyAnswer', () => {
  it('reads the three answers of the database', () => {
    expect(readApplyAnswer({ ok: true, last_seq: 7, outcomes: { written: 2 } }))
      .toEqual({ kind: 'applied', lastSeq: 7, outcomes: { written: 2 } });
    expect(readApplyAnswer({ ok: false, reason: 'company_blocked' })).toEqual({ kind: 'company_blocked' });
    expect(readApplyAnswer({ ok: false, reason: 'cursor_moved' })).toEqual({ kind: 'cursor_moved' });
  });

  it.each([null, {}, { ok: true }, { last_seq: 7, outcomes: {} }, { ok: false, reason: 'other' }])('anything else failed: %j', (data) => {
    expect(readApplyAnswer(data)).toEqual({ kind: 'failed' });
  });
});

function page(ledger: string, seqs: number[]): FeedAnswer {
  const entries = seqs.map((n) => withdrawn(n) as FeedEntry);
  return { ok: true, page: { ledgerUuid: ledger, headSeq: 100_000, entries } };
}

function ports(pages: FeedAnswer[], applied?: ApplyAnswer, mayContinue = true) {
  const log = { asked: [] as number[], applied: [] as number[], errors: [] as string[] };
  const fake: FeedPorts = {
    async fetchPage(after) {
      log.asked.push(after);
      return pages[log.asked.length - 1];
    },
    async apply(_ledger, after, entries) {
      log.applied.push(after);
      const last = entries.length ? entries[entries.length - 1].seq : after;
      return applied ?? { kind: 'applied', lastSeq: last, outcomes: { written: entries.length } };
    },
    async recordError(error) { log.errors.push(error); },
    mayContinue: () => mayContinue,
  };
  return { fake, log };
}

const full = (from: number) => Array.from({ length: FEED_LIMIT }, (_, i) => from + i + 1);
const at = (lastSeq: number, ledgerUuid: string | null = LEDGER): FeedCursor => ({ ledgerUuid, lastSeq });

describe('syncCompany', () => {
  it('goes on while the page is full, from the sequence the database committed', async () => {
    const { fake, log } = ports([page(LEDGER, full(10)), page(LEDGER, [500])]);
    const result = await syncCompany(fake, at(10));
    expect(log.asked).toEqual([10, 10 + FEED_LIMIT]);
    expect(result).toEqual({ pages: 2, entries: FEED_LIMIT + 1, outcomes: { written: FEED_LIMIT + 1 }, stopped: null });
  });

  it('takes the next page from the sequence the database answered, not the page', async () => {
    const committed: ApplyAnswer = { kind: 'applied', lastSeq: 900, outcomes: {} };
    const { fake, log } = ports([page(LEDGER, full(10)), page(LEDGER, [])], committed);
    await syncCompany(fake, at(10));
    expect(log.asked).toEqual([10, 900]);
  });

  it('takes any ledger on the first read, without asking twice', async () => {
    const { fake, log } = ports([page(OTHER_LEDGER, [1])]);
    await syncCompany(fake, at(0, null));
    expect(log.asked).toEqual([0]);
    expect(log.applied).toEqual([0]);
  });

  it('takes a new ledger at sequence zero without asking twice', async () => {
    const { fake, log } = ports([page(OTHER_LEDGER, [1])]);
    await syncCompany(fake, at(0, LEDGER));
    expect(log.asked).toEqual([0]);
  });

  it('a cursor-ahead refusal carries no ledger and applies nothing when the retry fails', async () => {
    const refused = readFeedAnswer({
      kind: 'answer', status: 422, ok: false, bodyReadable: true,
      body: { message: 'The cursor is ahead of the ledger.', reason: 'cursor_ahead' },
    }, 10);
    const { fake, log } = ports([refused, { ok: false, error: 'partner_unavailable' }]);
    expect((await syncCompany(fake, at(10))).stopped).toBe('partner_unavailable');
    expect(log).toEqual({ asked: [10, 0], applied: [], errors: ['partner_unavailable'] });
  });

  it('a cursor refused at sequence zero is not asked again', async () => {
    const { fake, log } = ports([{ ok: false, error: 'cursor_ahead' }, page(OTHER_LEDGER, [1])]);
    expect((await syncCompany(fake, at(0, LEDGER))).stopped).toBe('cursor_ahead');
    expect(log.asked).toEqual([0]);
  });

  it('applies an empty page, where the database retries failed days', async () => {
    const { fake, log } = ports([page(LEDGER, [])]);
    await syncCompany(fake, at(10));
    expect(log.applied).toEqual([10]);
  });

  it('stops at the budget with the cursor where the database left it', async () => {
    const { fake, log } = ports([page(LEDGER, full(0))], undefined, false);
    expect((await syncCompany(fake, at(0, null))).stopped).toBe('budget');
    expect(log.asked).toEqual([0]);
  });

  it('records a fetch error and applies nothing', async () => {
    const { fake, log } = ports([{ ok: false, error: 'route_missing' }]);
    expect((await syncCompany(fake, at(10))).stopped).toBe('route_missing');
    expect(log).toEqual({ asked: [10], applied: [], errors: ['route_missing'] });
  });

  it('asks a new ledger again from zero', async () => {
    const { fake, log } = ports([page(OTHER_LEDGER, [11]), page(OTHER_LEDGER, [1])]);
    await syncCompany(fake, at(10));
    expect(log.asked).toEqual([10, 0]);
    expect(log.applied).toEqual([0]);
  });

  it('starts over when a new ledger finds the cursor ahead', async () => {
    const { fake, log } = ports([{ ok: false, error: 'cursor_ahead' }, page(OTHER_LEDGER, [1])]);
    await syncCompany(fake, at(10));
    expect(log.applied).toEqual([0]);
  });

  it('never rewinds the cursor of the same ledger', async () => {
    const { fake, log } = ports([{ ok: false, error: 'cursor_ahead' }, page(LEDGER, [1])]);
    expect((await syncCompany(fake, at(10))).stopped).toBe('cursor_ahead');
    expect(log).toEqual({ asked: [10, 0], applied: [], errors: ['cursor_ahead'] });
  });

  it.each([
    [{ kind: 'failed' }, 'apply_failed', ['apply_failed']],
    [{ kind: 'cursor_moved' }, 'cursor_moved', []],
    [{ kind: 'company_blocked' }, 'company_blocked', []],
  ])('stops when the apply answers %j', async (answer, stopped, errors) => {
    const { fake, log } = ports([page(LEDGER, full(0))], answer as ApplyAnswer);
    expect((await syncCompany(fake, at(0))).stopped).toBe(stopped);
    expect(log.errors).toEqual(errors);
    expect(log.asked).toEqual([0]);
  });
});

const row = (lastOkAt: string | null, lastErrorAt: string | null = null): CursorRow =>
  ({ ledgerUuid: null, lastSeq: 0, lastOkAt, lastErrorAt, lastError: null });

describe('orderByStaleness', () => {
  it('puts never-read companies first, then the longest since the last try, errors included', () => {
    const cursors = new Map<string, CursorRow>([
      ['a', row('2026-12-24T10:00:00+00:00')],
      ['b', row(null)],
      ['c', row('2026-12-23T10:00:00+00:00')],
      // good run long ago, but tried again (and failed) yesterday evening: after c, before a
      ['e', row('2026-12-20T10:00:00+00:00', '2026-12-24T09:00:00+00:00')],
    ]);
    expect(orderByStaleness(['a', 'b', 'c', 'd', 'e'], cursors)).toEqual(['b', 'd', 'c', 'e', 'a']);
  });

  it('mutation control: ordering on last_ok_at alone would put the failing company first', () => {
    const cursors = new Map<string, CursorRow>([
      ['c', row('2026-12-23T10:00:00+00:00')], ['e', row('2026-12-20T10:00:00+00:00', '2026-12-24T09:00:00+00:00')],
    ]);
    const okOnly = ['c', 'e'].sort((x, y) => Date.parse(cursors.get(x)!.lastOkAt!) - Date.parse(cursors.get(y)!.lastOkAt!));
    expect(okOnly[0]).toBe('e');
    expect(orderByStaleness(['c', 'e'], cursors)[0]).toBe('c');
  });
});

describe('error backoff', () => {
  const now = Date.parse('2026-12-25T12:00:00Z');
  it('skips an error younger than 55 minutes on the cron, not an older one or none', () => {
    expect(ERROR_BACKOFF_MS).toBe(55 * 60_000);
    expect(inErrorBackoff(row(null, new Date(now - 54 * 60_000).toISOString()), now)).toBe(true);
    expect(inErrorBackoff(row(null, new Date(now - 56 * 60_000).toISOString()), now)).toBe(false);
    expect(inErrorBackoff(row('2026-12-25T11:59:00Z'), now)).toBe(false);
    expect(inErrorBackoff(undefined, now)).toBe(false);
  });
});

describe('budget', () => {
  it('the worker lifetime is the router timeout', () => {
    const main = readFileSync(new URL('../main/index.ts', import.meta.url), 'utf8');
    expect(main).toContain(`workerTimeoutMs: ${WORKER_LIFETIME_MS.toLocaleString('en').replace(/,/g, '_')}`);
  });

  it('starts nothing new once less than 12 s of the worker are left, counted from its boot', () => {
    expect(MIN_START_MS).toBe(12_000);
    expect(mayStartMore(0, 43_000)).toBe(true);
    expect(mayStartMore(0, 43_001)).toBe(false);
    expect(startDeadlineMs(0)).toBe(43_001);
    expect(mayStartMore(0, startDeadlineMs(0) - 1)).toBe(true);
    expect(mayStartMore(0, startDeadlineMs(0))).toBe(false);
  });

  it('the call timeout keeps 5 s for the apply and never goes below zero', () => {
    expect(callTimeoutMs(15_000, 0, 0)).toBe(15_000);
    expect(remainingMs(0, 10_000)).toBe(WORKER_LIFETIME_MS - SAFETY_MARGIN_MS - 10_000);
    expect(callTimeoutMs(15_000, 0, 30_000)).toBe(15_000);
    expect(callTimeoutMs(15_000, 0, 40_000)).toBe(10_000);
    expect(callTimeoutMs(15_000, 0, 52_000)).toBe(0);
    expect(callTimeoutMs(15_000, 0, 58_000)).toBe(0);
    // mutation control: without the reserve the GET would take what the apply needs
    expect(remainingMs(0, 40_000)).toBeGreaterThan(callTimeoutMs(15_000, 0, 40_000));
  });
});

describe('readClaimAnswer', () => {
  it('reads every state and refuses the unknown as not_candidate', () => {
    expect(readClaimAnswer({ state: 'claimed', token: 't' })).toEqual({ state: 'claimed', token: 't' });
    expect(readClaimAnswer({ state: 'wait', waiter_token: 'w', retry_after_ms: 300 }))
      .toEqual({ state: 'wait', waiterToken: 'w', retryAfterMs: 300 });
    expect(readClaimAnswer({ state: 'coalesced' })).toEqual({ state: 'coalesced' });
    expect(readClaimAnswer({ state: 'claimed' })).toEqual({ state: 'not_candidate' });
    expect(readClaimAnswer(null)).toEqual({ state: 'not_candidate' });
  });
});

/** An in-memory stand-in for the claim table, with a virtual clock. */
function fakeClaims(fetchMs: number) {
  const t = { now: 0, running: false, waiter: null as string | null, rings: 0, covered: 0, concurrent: 0, maxConcurrent: 0, fetches: 0 };
  let sleepers: Array<() => void> = [];
  const ports = (): RingPorts => ({
    now: () => t.now,
    async sleep(ms) { await new Promise<void>((r) => { sleepers.push(r); void ms; }); },
    async claim(waiter): Promise<ClaimAnswer> {
      if (waiter !== null) {
        if (t.covered >= t.rings) return { state: 'covered' };
        if (t.waiter !== waiter) return { state: 'superseded' };
      } else {
        t.rings += 1;
        if (t.running) {
          if (t.waiter) return { state: 'coalesced' };
          t.waiter = 'w1';
          return { state: 'wait', waiterToken: 'w1', retryAfterMs: 100 };
        }
      }
      if (t.running) return { state: 'wait', waiterToken: waiter!, retryAfterMs: 100 };
      t.running = true; t.covered = t.rings; t.waiter = null;
      return { state: 'claimed', token: 'tok' };
    },
    async release() { t.running = false; },
    async fetchCompany() {
      t.concurrent += 1; t.fetches += 1; t.maxConcurrent = Math.max(t.maxConcurrent, t.concurrent);
      await new Promise<void>((r) => { sleepers.push(r); void fetchMs; });
      t.concurrent -= 1;
    },
  });
  const wake = async () => { const s = sleepers; sleepers = []; s.forEach((f) => f()); await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };
  return { t, ports, wake };
}

describe('runRing', () => {
  it('first ring fetches once; a ring during it waits; a third coalesces; the waiter fetches after, never alongside', async () => {
    const f = fakeClaims(1);
    const first = runRing(f.ports(), 10_000);
    await new Promise((r) => setTimeout(r, 0));
    const second = runRing(f.ports(), 10_000);
    await new Promise((r) => setTimeout(r, 0));
    const third = await runRing(f.ports(), 10_000);
    expect(third).toBe('coalesced');
    await f.wake(); // first fetch ends
    expect(await first).toBe('fetched');
    await f.wake(); // waiter's sleep ends, it claims and starts its fetch
    await f.wake(); // its fetch ends
    expect(await second).toBe('fetched');
    expect(f.t.fetches).toBe(2);
    expect(f.t.maxConcurrent).toBe(1);
  });

  it('mutation control: a ring without the claim lets two fetches overlap', async () => {
    const f = fakeClaims(1);
    const naive = (p: RingPorts) => p.fetchCompany();
    const a = naive(f.ports());
    const b = naive(f.ports());
    await new Promise((r) => setTimeout(r, 0));
    expect(f.t.maxConcurrent).toBe(2);
    await f.wake(); await a; await b;
  });

  it.each(['not_candidate', 'covered', 'superseded', 'expired', 'coalesced'] as const)('stops on %s without a fetch', async (state) => {
    let fetched = 0;
    const out = await runRing({
      now: () => 0, sleep: async () => {}, release: async () => {},
      claim: async () => ({ state }), fetchCompany: async () => { fetched += 1; },
    }, 1000);
    expect(out).toBe(state);
    expect(fetched).toBe(0);
  });

  it('releases the claim when the fetch throws', async () => {
    let released = '';
    await expect(runRing({
      now: () => 0, sleep: async () => {}, release: async (t) => { released = t; },
      claim: async () => ({ state: 'claimed', token: 'tok' }), fetchCompany: async () => { throw new Error('x'); },
    }, 1000)).rejects.toThrow('x');
    expect(released).toBe('tok');
  });

  it('a waiter stops at the end of the budget and never sleeps past it', async () => {
    let clock = 0;
    const slept: number[] = [];
    const out = await runRing({
      now: () => clock, release: async () => {}, fetchCompany: async () => {},
      claim: async () => ({ state: 'wait', waiterToken: 'w', retryAfterMs: 5_000 }),
      sleep: async (ms) => { slept.push(ms); clock += ms; },
    }, 12_000);
    expect(out).toBe('budget');
    expect(slept).toEqual([5_000, 5_000, 2_000]);
  });
});

// A model of the claim door with the migration's numbers, on a clock the test moves by hand.
const WINDOW_MS = 10_000;
const SEC = 1000;
const PAGE_MS = 1 * SEC;

/** The rule under test; `since` is the clock the budget counts from. */
type Since = 'boot' | 'request';

function simulateRings(opts: { bootedAt: number; since: Since }) {
  let lastStarted = -Infinity;
  let runningUntil = -Infinity;
  let waiterUntil = -Infinity;
  const fetches: { startedAt: number; pages: number; pageStarts: number[] }[] = [];
  const outcomes: string[] = [];
  const ring = async (startedAt: number, maxPages = 100) => {
    let clock = startedAt;
    let waiter: string | null = null;
    const from = opts.since === 'boot' ? opts.bootedAt : startedAt;
    const ports: RingPorts = {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      release: async () => {},
      claim: async (tok): Promise<ClaimAnswer> => {
        const live = runningUntil > clock;
        const open = clock >= lastStarted + WINDOW_MS;
        if (!live && open) { lastStarted = clock; runningUntil = clock + 60 * SEC; return { state: 'claimed', token: 't' }; }
        if (tok === null && waiterUntil > clock) return { state: 'coalesced' };
        if (tok === null) { waiterUntil = clock + RING_WAIT_MS; waiter = 'w'; }
        const retry = open ? 1000 : lastStarted + WINDOW_MS - clock;
        return { state: 'wait', waiterToken: waiter ?? 'w', retryAfterMs: Math.max(1, Math.min(retry, waiterUntil - clock - 1)) };
      },
      fetchCompany: async () => {
        const claimedAt = clock;
        const pageStarts: number[] = [];
        let pages = 0;
        do {
          pageStarts.push(clock);
          clock += PAGE_MS; pages += 1;
        } while (pages < maxPages && mayStartMore(from, clock));
        fetches.push({ startedAt: claimedAt, pages, pageStarts });
        runningUntil = clock;
      },
    };
    outcomes.push(await runRing(ports, startDeadlineMs(from)));
  };
  return { ring, fetches, outcomes };
}

describe('the ring against the claim door and the worker boot, with the real constants', () => {
  // a worker aged 29 s: the last fetch of this company began at 28 s
  const lastFetchAt28 = async (since: Since) => {
    const sim = simulateRings({ bootedAt: 0, since });
    await sim.ring(28 * SEC, 1);
    await sim.ring(29 * SEC);
    return { sim };
  };

  it('a ring at a worker age of 29 s, last fetch begun at 28 s: the trailing fetch starts at 38 s and reads a page, none past an age of 43 s', async () => {
    const { sim } = await lastFetchAt28('boot');
    // the 28 s fetch itself ran on the first ring; the second ring fetched at 38 s
    expect(sim.fetches).toHaveLength(2);
    const trailing = sim.fetches[1];
    expect(trailing.startedAt).toBe(38 * SEC);
    expect(trailing.pages).toBeGreaterThanOrEqual(1);
    expect(Math.max(...trailing.pageStarts)).toBeLessThanOrEqual(43 * SEC);
    expect(sim.outcomes).toEqual(['fetched', 'fetched']);
  });

  it('a ring at a worker age of 29.9 s with nothing running fetches at once', async () => {
    const sim = simulateRings({ bootedAt: 0, since: 'boot' });
    await sim.ring(29_900);
    expect(sim.fetches).toHaveLength(1);
    expect(sim.fetches[0].startedAt).toBe(29_900);
    expect(sim.outcomes).toEqual(['fetched']);
  });

  it('a ring that can no longer start a page stops with budget and fetches nothing', async () => {
    const sim = simulateRings({ bootedAt: 0, since: 'boot' });
    await sim.ring(44 * SEC);
    expect(sim.fetches).toHaveLength(0);
    expect(sim.outcomes).toEqual(['budget']);
  });

  it('mutation control: counting from the request instead of the boot reads pages past the worker\'s end', async () => {
    const { sim } = await lastFetchAt28('request');
    const trailing = sim.fetches[1];
    expect(Math.max(...trailing.pageStarts)).toBeGreaterThan(43 * SEC);
    expect(trailing.pageStarts.some((t) => t >= (WORKER_LIFETIME_MS - SAFETY_MARGIN_MS))).toBe(true);
  });
});

/** The cron loop of `runTripExportsJob`: one company after another while the worker has time. */
function simulateCron(opts: { bootedAt: number; runStart: number; since: Since; companies: number; companyMs: number }) {
  const from = opts.since === 'boot' ? opts.bootedAt : opts.runStart;
  let clock = opts.runStart;
  const starts: number[] = [];
  let deferred = 0;
  let claims = 0;
  let released = 0;
  for (let i = 0; i < opts.companies; i++) {
    if (!mayStartMore(from, clock)) { deferred = opts.companies - i; break; }
    claims += 1;
    starts.push(clock);
    clock += opts.companyMs;
    released += 1;
  }
  return { starts, deferred, claims, released };
}

describe('the cron run in a worker that is already old, with the real constants', () => {
  const base = { bootedAt: 0, runStart: 25 * SEC, companies: 10, companyMs: 6 * SEC };

  it('starts no company after a worker age of 43 s, defers the rest and gives every claim back', () => {
    const run = simulateCron({ ...base, since: 'boot' });
    expect(run.starts).toEqual([25 * SEC, 31 * SEC, 37 * SEC, 43 * SEC]);
    expect(Math.max(...run.starts)).toBeLessThanOrEqual(43 * SEC);
    expect(run.deferred).toBe(6);
    expect(run.released).toBe(run.claims);
  });

  it('mutation control: counting from the run\'s start goes on past an age of 43 s', () => {
    const run = simulateCron({ ...base, since: 'request' });
    expect(Math.max(...run.starts)).toBeGreaterThan(43 * SEC);
  });
});

describe('the ring constants against the migration', () => {
  const sql = readFileSync(new URL('../../migrations/20261225110000_partner_trip_exports_load.sql', import.meta.url), 'utf8');
  const seconds = (name: string) => {
    const m = new RegExp(`${name}\\s+constant\\s+interval\\s*:=\\s*interval\\s+'(\\d+) seconds?'`, 'i').exec(sql);
    expect(m, name).not.toBeNull();
    return Number(m![1]) * 1000;
  };

  it('the waiter lasts as long as the migration lets it', () => {
    expect(seconds('c_wait')).toBe(RING_WAIT_MS);
    expect(seconds('c_window')).toBe(WINDOW_MS);
  });

  it('the retry delay is the error backoff', () => {
    const m = /partner_trip_export_retry_delay\(\)[\s\S]*?RETURN interval '(\d+) minutes'/.exec(sql);
    expect(m).not.toBeNull();
    expect(Number(m![1]) * 60_000).toBe(ERROR_BACKOFF_MS);
  });
});
