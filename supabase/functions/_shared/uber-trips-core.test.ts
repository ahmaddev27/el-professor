import { describe, expect, it } from 'vitest';
import {
  getWithinTimeout, mayReachNextCompany, refusalReasonOf, RUN_BUDGET_MS, MAX_UNAVAILABLE,
  berlinToday, windowDays, parseTripsBody, tripDay, daysOfRange, tripsOfDays, readyAmong, dayReason,
  tripProblem, TRIP_CHECKS, KNOWN_TRIP_STATUSES, isRuledTripStatus, type UberTrip,
  unruledStatusByDay, unknownStatusDetail, partitionClaim, applyErrorOutcome, TRIP_VOCABULARY_CHECKS,
  DOCUMENTED_UNRULED_STATUSES,
} from './uber-trips-core.ts';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

function trip(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uber_trip_uuid: U1, uber_driver_uuid: U2, uber_vehicle_uuid: null,
    driver_first_name: 'Max', driver_last_name: 'Muster', plate: 'XX-AB 123', service_type: 'Taxi',
    pickup_address: 'Musterstrasse 1', dropoff_address: 'Beispielweg 2', product_type: 'UberX',
    payment_method: 'cash', ordered_at: '2026-12-01 10:00:00', arrived_at: null, dispatched_at: null,
    started_at: '2026-12-01 10:05:00', distance_km: 4.25, status: 'completed',
    vehicle_position_at_dispatch: { lat: 51.5, lon: 7.4 }, fare_cents: 1250, rider_total_cents: null,
    ...over,
  };
}

function body(trips: unknown[] = [trip()], over: Record<string, unknown> = {}) {
  return {
    data: {
      from: '2026-12-01', to: '2026-12-02', time_zone: 'Europe/Berlin',
      days: [
        { day: '2026-12-01', ready: true, report_completed_at: '2026-12-02T05:00:00+01:00' },
        { day: '2026-12-02', ready: false, reason: 'not_generated' },
      ],
      trips, ...over,
    },
  };
}

const parse = (b: unknown) => parseTripsBody(b, '2026-12-01', '2026-12-02');

describe('window', () => {
  it('today is the Berlin date of now minus four hours', () => {
    expect(berlinToday(new Date('2026-12-08T02:59:00Z'))).toBe('2026-12-07'); // 03:59 Berlin
    expect(berlinToday(new Date('2026-12-08T03:00:00Z'))).toBe('2026-12-08'); // 04:00 Berlin
  });
  it('holds seven days, yesterday first', () => {
    const w = windowDays(new Date('2026-12-08T12:00:00Z'));
    expect(w.days).toEqual(['2026-12-07', '2026-12-06', '2026-12-05', '2026-12-04', '2026-12-03', '2026-12-02', '2026-12-01']);
  });
  it('is seven calendar days across the March change', () => {
    const w = windowDays(new Date('2026-03-31T12:00:00Z'));
    expect(w.days).toHaveLength(7);
    expect(w.days).toContain('2026-03-29');
    expect(new Set(w.days).size).toBe(7);
    expect(w.days[6]).toBe('2026-03-24');
  });
  it('is seven calendar days across the October change', () => {
    const w = windowDays(new Date('2026-10-28T12:00:00Z'));
    expect(w.days).toContain('2026-10-25');
    expect(w.days[6]).toBe('2026-10-21');
    expect(new Set(w.days).size).toBe(7);
  });
  it('subtracts on the wall clock, as the database does, on the change nights', () => {
    expect(berlinToday(new Date('2026-03-29T02:30:00Z'))).toBe('2026-03-29'); // 04:30 CEST
    expect(berlinToday(new Date('2026-03-29T01:30:00Z'))).toBe('2026-03-28'); // 03:30 CEST
    expect(berlinToday(new Date('2026-10-25T02:30:00Z'))).toBe('2026-10-24'); // 03:30 CET
    expect(berlinToday(new Date('2026-10-25T03:30:00Z'))).toBe('2026-10-25'); // 04:30 CET
  });
});

describe('tripDay', () => {
  it('the dispatch day: dispatched D-1 23:55 and started D 00:05 belongs to D-1', () => {
    expect(tripDay({ dispatched_at: '2026-12-01 23:55:00', ordered_at: '2026-12-01 23:54:00' })).toBe('2026-12-01');
  });
  it('the dispatch day, not the order day: ordered before midnight, dispatched after', () => {
    expect(tripDay({ dispatched_at: '2026-12-02 00:01:00', ordered_at: '2026-12-01 23:58:00' })).toBe('2026-12-02');
  });
  it('cancelled before dispatch: the order day', () => {
    expect(tripDay({ dispatched_at: null, ordered_at: '2026-12-01 23:58:00' })).toBe('2026-12-01');
  });
  it('no dispatch and no order: undatable', () => {
    expect(tripDay({ dispatched_at: null, ordered_at: null })).toBeNull();
  });
});

describe('parseTripsBody', () => {
  it('reads a clean body', () => {
    const r = parse(body());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.trips).toHaveLength(1);
      expect(readyAmong(r.value, new Set(['2026-12-01', '2026-12-02']))).toEqual(['2026-12-01']);
      expect(dayReason(r.value, '2026-12-02')).toBe('not_generated');
      expect(tripsOfDays(r.value.trips as UberTrip[], new Set(['2026-12-02']))).toEqual([]);
    }
  });

  // Each rule: the clean body passes (above), the one mutated field refuses.
  const bad: Array<[string, unknown]> = [
    ['null body', null],
    ['no data', {}],
    ['range from', body([trip()], { from: '2026-11-30' })],
    ['range to', body([trip()], { to: '2026-12-03' })],
    ['time zone', body([trip()], { time_zone: 'UTC' })],
    ['days not array', body([trip()], { days: null })],
    ['days short', body([trip()], { days: [{ day: '2026-12-01', ready: false, reason: 'not_generated' }] })],
    ['days out of order', body([trip()], { days: [
      { day: '2026-12-02', ready: false, reason: 'not_generated' }, { day: '2026-12-01', ready: false, reason: 'not_generated' }] })],
    ['day reason unknown', body([trip()], { days: [
      { day: '2026-12-01', ready: false, reason: 'weird' }, { day: '2026-12-02', ready: false, reason: 'not_generated' }] })],
    ['ready without completion time', body([trip()], { days: [
      { day: '2026-12-01', ready: true }, { day: '2026-12-02', ready: false, reason: 'not_generated' }] })],
    ['completion time without offset', body([trip()], { days: [
      { day: '2026-12-01', ready: true, report_completed_at: '2026-12-02T05:00:00' }, { day: '2026-12-02', ready: false, reason: 'not_generated' }] })],
    ['ready not boolean', body([trip()], { days: [
      { day: '2026-12-01', ready: 'yes', report_completed_at: '2026-12-02T05:00:00Z' }, { day: '2026-12-02', ready: false, reason: 'not_generated' }] })],
    ['trips not array', body([trip()], { trips: {} })],
    ['trip not object', body([5])],
    ['trip uuid shape', body([trip({ uber_trip_uuid: 'nope' })])],
    ['trip uuid null', body([trip({ uber_trip_uuid: null })])],
    ['driver uuid shape', body([trip({ uber_driver_uuid: 'x' })])],
    ['vehicle uuid shape', body([trip({ uber_vehicle_uuid: 7 })])],
    ['text empty', body([trip({ plate: '' })])],
    ['text blank', body([trip({ pickup_address: '   ' })])],
    ['text not string', body([trip({ service_type: 3 })])],
    ['wall text with T', body([trip({ ordered_at: '2026-12-01T10:00:00' })])],
    ['wall text with millis', body([trip({ started_at: '2026-12-01 10:05:00.000' })])],
    ['status null', body([trip({ status: null })])],
    ['status empty', body([trip({ status: '' })])],
    ['status blank', body([trip({ status: ' \t\n ' })])],
    ['status number', body([trip({ status: 7 })])],
    ['status of 65 code points', body([trip({ status: 'x'.repeat(65) })])],
    ['status of 65 emoji', body([trip({ status: '\u{1F600}'.repeat(65) })])],
    ['status with U+0000 (TS only: jsonb cannot hold it)', body([trip({ status: 'bad\u0000status' })])],
    ['distance negative', body([trip({ distance_km: -1 })])],
    ['distance string', body([trip({ distance_km: '4.2' })])],
    ['cents negative', body([trip({ fare_cents: -1 })])],
    ['cents fractional', body([trip({ rider_total_cents: 12.5 })])],
    ['cents string', body([trip({ fare_cents: '100' })])],
    ['position partial', body([trip({ vehicle_position_at_dispatch: { lat: 1 } })])],
    ['position not finite', body([trip({ vehicle_position_at_dispatch: { lat: 1, lon: null } })])],
    ['position beyond the pole', body([trip({ vehicle_position_at_dispatch: { lat: 90.5, lon: 7.4 } })])],
    ['wall time on 30 February', body([trip({ started_at: '2026-02-30 10:05:00' })])],
    ['wall time at 24:00', body([trip({ started_at: '2026-12-01 24:00:00' })])],
    ['distance with seven decimals', body([trip({ distance_km: 4.1234567 })])],
    ['distance at ten million km', body([trip({ distance_km: 10_000_000 })])],
    ['cents above the limit', body([trip({ fare_cents: 1_000_000_000 })])],
    ['duplicate uuid', body([trip(), trip()])],
    ['day before range', body([trip({ ordered_at: '2026-11-30 10:00:00', started_at: '2026-11-30 10:05:00' })])],
    ['day after range', body([trip({ dispatched_at: '2026-12-03 00:01:00', started_at: '2026-12-03 00:05:00' })])],
    ['undatable', body([trip({ started_at: null, ordered_at: null })])],
  ];
  for (const [name, input] of bad) {
    it(`refuses: ${name}`, () => {
      const r = parse(input);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problem.length).toBeLessThanOrEqual(200);
    });
  }

  it('every key of the contract must be present', () => {
    for (const key of Object.keys(trip())) {
      const t = trip(); delete t[key];
      expect(parse(body([t])).ok, key).toBe(false);
    }
  });

  it('accepts every nullable field as null and the three status codes', () => {
    const nulls = Object.fromEntries(Object.keys(trip()).filter((k) => k !== 'uber_trip_uuid' && k !== 'status').map((k) => [k, null]));
    expect(parse(body([trip({ ...nulls, ordered_at: '2026-12-01 10:00:00' })])).ok).toBe(true);
    expect(parse(body([trip({ status: 'driver_cancelled' })])).ok).toBe(true);
  });

  it('a status without a rule passes the contract and the trip is kept for the partition', () => {
    const r = parse(body([trip({ status: 'refunded' }), trip({ uber_trip_uuid: U2, status: 'completed' })]));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.trips).toHaveLength(2);
  });

  it('a status of exactly 64 code points is accepted, 65 is not', () => {
    expect(parse(body([trip({ status: 'x'.repeat(64) })])).ok).toBe(true);
    expect(parse(body([trip({ status: '\u{1F600}'.repeat(64) })])).ok).toBe(true);
    expect(parse(body([trip({ status: 'x'.repeat(65) })])).ok).toBe(false);
  });

  it('knows the six named statuses and no other', () => {
    expect(KNOWN_TRIP_STATUSES).toEqual(
      ['completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split']);
    expect(isRuledTripStatus('completed')).toBe(true);
    expect(isRuledTripStatus('delivery_failed')).toBe(true);
    expect(isRuledTripStatus('canceled')).toBe(false);
  });

  it('a problem never carries row content', () => {
    const r = parse(body([trip({ plate: '', pickup_address: 'Geheimweg 9' })]));
    expect(JSON.stringify(r)).not.toContain('Geheimweg');
  });

  it('a ride dispatched on the last day and started after midnight is in range (mutation control)', () => {
    const t = trip({ ordered_at: '2026-12-02 23:54:00', dispatched_at: '2026-12-02 23:55:00', started_at: '2026-12-03 00:05:00' });
    expect(parse(body([t])).ok).toBe(true);
    // The same ride dispatched one minute after midnight belongs to the 3rd, outside the range.
    expect(parse(body([{ ...t, dispatched_at: '2026-12-03 00:01:00' }])).ok).toBe(false);
  });

  it('a ride cancelled before dispatch is dated by its order', () => {
    const t = trip({ status: 'rider_cancelled', dispatched_at: null, ordered_at: '2026-12-02 23:58:00', started_at: null });
    expect(parse(body([t])).ok).toBe(true);
    expect(parse(body([{ ...t, ordered_at: '2026-12-03 00:02:00' }])).ok).toBe(false);
  });

  it('an upper-case trip id is read, and two spellings of one id are one trip', () => {
    expect(parse(body([trip({ uber_trip_uuid: U1.toUpperCase() })])).ok).toBe(true);
    const r = parse(body([trip(), trip({ uber_trip_uuid: U1.toUpperCase() })]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problem).toBe('trip_duplicated');
  });
});

// jsonb cannot hold these strings, so the kit's fixture block, which both
// readers share, cannot carry them: these cases are the TypeScript reader's
// alone. A trip carrying one would fail the writer's whole call at the cast.
describe('a string jsonb cannot hold', () => {
  const cases: [string, Record<string, unknown>][] = [
    ['U+0000 in a free-text field', trip({ pickup_address: 'Musterstrasse\u00001' })],
    ['a lone high surrogate', trip({ plate: 'XX-AB \uD800' })],
    ['a lone low surrogate', trip({ driver_last_name: '\uDC00Muster' })],
    ['a pair in the wrong order', trip({ dropoff_address: 'Beispielweg \uDC00\uD800' })],
    ['U+0000 in a key the contract does not name', trip({ extra: 'a\u0000b' })],
    ['U+0000 in a key name', trip({ 'ex\u0000tra': 1 })],
    ['a lone surrogate inside the position', trip({ vehicle_position_at_dispatch: { lat: 51.5, lon: 7.4, note: ['\uD83D'] } })],
  ];
  it.each(cases)('refuses %s as trip_text', (_name, t) => {
    expect(tripProblem(t)).toBe('trip_text');
    expect(parse(body([t]))).toEqual({ ok: false, problem: 'trip_text' });
  });

  it('accepts a surrogate pair and ordinary text (control)', () => {
    expect(tripProblem(trip({ pickup_address: 'Müllerstraße \uD83D\uDE95 1', extra: { k: ['ß'] } }))).toBeNull();
  });

  it('no other rule refuses them, so the text rule is what holds (mutation control)', () => {
    const others = TRIP_CHECKS.filter(([code]) => code !== 'trip_text');
    for (const [name, t] of cases) expect(tripProblem(t, others), name).toBeNull();
  });

  it('a deeply nested value does not throw', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 200_000; i++) deep = [deep];
    expect(tripProblem(trip({ extra: deep }))).toBeNull();
  });
});

describe('daysOfRange', () => {
  it('lists the days, refuses reversed, over 31 and impossible dates', () => {
    expect(daysOfRange('2026-12-01', '2026-12-03')).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(daysOfRange('2026-12-03', '2026-12-01')).toBeNull();
    expect(daysOfRange('2026-12-01', '2027-01-05')).toBeNull();
    expect(daysOfRange('2026-02-30', '2026-03-01')).toBeNull();
  });
});

describe('mayReachNextCompany', () => {
  it('reaches a company inside the budget with Reidey answering', () => {
    expect(mayReachNextCompany(1000, 1000 + RUN_BUDGET_MS, 0)).toBe(true);
    expect(mayReachNextCompany(1000, 1000 + RUN_BUDGET_MS, MAX_UNAVAILABLE - 1)).toBe(true);
  });
  it('stops once the budget is over or Reidey was unavailable three times', () => {
    expect(mayReachNextCompany(1000, 1000 + RUN_BUDGET_MS + 1, 0)).toBe(false);
    expect(mayReachNextCompany(1000, 1000, MAX_UNAVAILABLE)).toBe(false);
  });
});

describe('refusalReasonOf', () => {
  it('keeps a stable code and drops everything else', () => {
    expect(refusalReasonOf({ reason: 'range_exceeds_31_days', message: 'x' })).toBe('range_exceeds_31_days');
    expect(refusalReasonOf({ reason: 'Not A Code' })).toBeNull();
    expect(refusalReasonOf({ reason: 7 })).toBeNull();
    expect(refusalReasonOf(null)).toBeNull();
  });
});

describe('getWithinTimeout', () => {
  const url = new URL('https://reidey.example.test/api');
  const okJson = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  it('returns the status and the parsed body', async () => {
    const got = await getWithinTimeout(url, {}, 1000, okJson({ data: 1 }) as unknown as typeof fetch);
    expect(got).toEqual({ kind: 'answer', status: 200, ok: true, body: { data: 1 }, bodyReadable: true });
  });

  it('keeps the status of an error answer and its body', async () => {
    const got = await getWithinTimeout(url, {}, 1000, okJson({ reason: 'bad_request' }, 422) as unknown as typeof fetch);
    expect(got).toMatchObject({ kind: 'answer', status: 422, ok: false, body: { reason: 'bad_request' } });
  });

  it('a body that is not JSON is unreadable, not unavailable', async () => {
    const bad = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    expect(await getWithinTimeout(url, {}, 1000, bad)).toMatchObject({ kind: 'answer', ok: true, bodyReadable: false });
  });

  it('a network error is unavailable', async () => {
    const down = (async () => { throw new TypeError('network'); }) as unknown as typeof fetch;
    expect(await getWithinTimeout(url, {}, 1000, down)).toEqual({ kind: 'unavailable' });
  });

  it('headers sent and a body that never ends: aborted at the timeout, unavailable (mutation control)', async () => {
    const stalled = (async (_u: URL, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      const body = new ReadableStream({
        start(c) { signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError'))); },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const started = Date.now();
    expect(await getWithinTimeout(url, {}, 50, stalled)).toEqual({ kind: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2000);
  });
});


describe('a status without a rule holds its day (20261209120000)', () => {
  const at = (n: number, extra: Record<string, unknown> = {}) => trip({
    uber_trip_uuid: `0000000${n}-0000-4000-8000-000000000000`,
    ordered_at: `2026-12-0${n} 10:00:00`, started_at: `2026-12-0${n} 10:05:00`, ...extra,
  }) as unknown as UberTrip;
  const bodyOf = (trips: UberTrip[], notReady: string[] = []) => ({
    days: ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].map((day) => (
      notReady.includes(day) ? { day, ready: false, reason: 'not_generated' } : { day, ready: true, reportCompletedAt: 'x' })),
    trips,
  }) as never;

  it('one reserved holds its own day and no other', () => {
    const held = unruledStatusByDay([at(1), at(2, { status: 'reserved' }), at(3)]);
    expect([...held.keys()]).toEqual(['2026-12-02']);
  });

  it.each([...DOCUMENTED_UNRULED_STATUSES, 'refunded', 'Completed'])('%s holds its day', (word) => {
    expect(unruledStatusByDay([at(1, { status: word })]).get('2026-12-01')).toEqual({ count: 1, word });
  });

  it('counts the unruled trips and keeps the first word in trip order', () => {
    const held = unruledStatusByDay([at(2, { uber_trip_uuid: U1 }), at(2, { uber_trip_uuid: U2, status: 'refunded' }),
      at(2, { uber_trip_uuid: '33333333-3333-4333-8333-333333333333', status: 'reserved' })]);
    expect(held.get('2026-12-02')).toEqual({ count: 2, word: 'refunded' });
    expect(unknownStatusDetail(held.get('2026-12-02')!)).toBe('2|refunded');
  });

  it('the six ruled words never hold', () => {
    for (const status of KNOWN_TRIP_STATUSES) expect(unruledStatusByDay([at(1, { status })]).size).toBe(0);
  });

  it('a | in the word is replaced by a space in the detail', () => {
    expect(unknownStatusDetail({ count: 3, word: 'a|b' })).toBe('3|a b');
  });

  it('the documented words are exactly the two and none is ruled', () => {
    expect([...DOCUMENTED_UNRULED_STATUSES]).toEqual(['payment_failed', 'reserved']);
    for (const w of DOCUMENTED_UNRULED_STATUSES) expect((KNOWN_TRIP_STATUSES as readonly string[]).includes(w)).toBe(false);
  });

  it('the parse still accepts an unruled word and keeps every trip', () => {
    const r = parse(body([trip(), trip({ uber_trip_uuid: U2, status: 'reserved' })]));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.trips).toHaveLength(2);
  });

  it.each([['blank', ' '], ['null', null], ['number', 5], ['65 code points', 'x'.repeat(65)]])('a %s status still refuses as trip_status', (_n, status) => {
    const r = parse(body([trip({ status })]));
    expect(r).toMatchObject({ ok: false });
    expect(tripProblem(trip({ status }))).toBe('trip_status');
  });

  it('a middle day held: the writer gets days 2 and 4, range 2..4, and day 3 once in held', () => {
    const t = [at(2), at(3, { status: 'reserved' }), at(4)];
    const p = partitionClaim(bodyOf(t), ['2026-12-04', '2026-12-03', '2026-12-02']);
    expect([...p.held.keys()]).toEqual(['2026-12-03']);
    expect([p.from, p.to]).toEqual(['2026-12-02', '2026-12-04']);
    expect(p.restDays).toEqual(['2026-12-02', '2026-12-04']);
    expect(p.readyDays).toEqual(['2026-12-02', '2026-12-04']);
    expect(p.trips.map((x) => tripDay(x))).toEqual(['2026-12-02', '2026-12-04']);
  });

  it('every day held leaves nothing for the writer', () => {
    const p = partitionClaim(bodyOf([at(1, { status: 'x' }), at(2, { status: 'y' })]), ['2026-12-01', '2026-12-02']);
    expect(p.held.size).toBe(2);
    expect(p.restDays).toEqual([]);
    expect(p.trips).toEqual([]);
  });

  it('a day that is not ready is not held, whatever its trips say', () => {
    const p = partitionClaim(bodyOf([at(1, { status: 'reserved' })], ['2026-12-01']), ['2026-12-01']);
    expect(p.held.size).toBe(0);
    expect(p.restDays).toEqual(['2026-12-01']);
    expect(p.readyDays).toEqual([]);
  });

  it('only the claimed days are judged', () => {
    const p = partitionClaim(bodyOf([at(1, { status: 'reserved' }), at(2)]), ['2026-12-02']);
    expect(p.held.size).toBe(0);
  });

  it('the apply error with the writer hint is unknown_status, any other is failed', () => {
    expect(applyErrorOutcome({ hint: 'unknown_status' })).toBe('unknown_status');
    expect(applyErrorOutcome({ hint: 'other' })).toBe('failed');
    expect(applyErrorOutcome({})).toBe('failed');
    expect(applyErrorOutcome(null)).toBe('failed');
  });

  it('the vocabulary list is one rule, trip_status_word', () => {
    expect(TRIP_VOCABULARY_CHECKS.map(([c]) => c)).toEqual(['trip_status_word']);
    expect(tripProblem(trip({ status: 'refunded' }), TRIP_VOCABULARY_CHECKS)).toBe('trip_status_word');
    expect(tripProblem(trip(), TRIP_VOCABULARY_CHECKS)).toBeNull();
  });
});
