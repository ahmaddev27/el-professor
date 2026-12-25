import { describe, expect, it } from 'vitest';
import {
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

describe('orderByStaleness', () => {
  it('puts never-read companies first, then the longest without a good run', () => {
    const lastOk = new Map<string, string | null>([
      ['a', '2026-12-24T10:00:00+00:00'], ['b', null], ['c', '2026-12-23T10:00:00+00:00'],
    ]);
    expect(orderByStaleness(['a', 'b', 'c', 'd'], lastOk)).toEqual(['b', 'd', 'c', 'a']);
  });
});
