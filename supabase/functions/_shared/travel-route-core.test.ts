import { describe, expect, it } from 'vitest';
import {
  MAX_PAIRS_PER_CALL,
  MAX_BODY_CHARS,
  MAX_SIM_BODY_CHARS,
  MAX_SIM_PAIRS_PER_CALL,
  TABLE_DESTINATIONS_PER_CALL,
  OSRM_ORIGIN,
  ROUTE_FAILURE_REASONS,
  ROUTE_REFUSAL_REASONS,
  interpretOsrmAnswer,
  mapWithConcurrency,
  parseRouteBody,
  parseRouteRequest,
  parseRouteResponse,
  maxPairsAfter,
  mergeRouteResults,
  pairLimitFor,
  refusalStatus,
  routePairs,
  routePairsTable,
  routePairsWithFallback,
  routeUrl,
  tableUrl,
  unroutedIds,
  type RoutePair,
} from './travel-route-core';

const FROM = { lat: 51.171290, lon: 7.083210 };
const TO = { lat: 51.2277, lon: 6.7735 };
const pair = (id: string, over: Partial<RoutePair> = {}): RoutePair => ({ id, from: FROM, to: TO, ...over });

/** What osrm-routed answers for a route it found (overview=false). */
function okBody(over: Record<string, unknown> = {}) {
  return {
    code: 'Ok',
    routes: [{ duration: 612.4, distance: 4210.7, weight: 612.4, weight_name: 'routability', legs: [] }],
    waypoints: [
      { distance: 8.2, name: 'Weyerstrasse', location: [7.0832, 51.1713] },
      { distance: 31.9, name: 'Koenigsallee', location: [6.7735, 51.2277] },
    ],
    ...over,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type FetchFn = typeof fetch;
const stub = (impl: (url: string, init?: RequestInit) => Promise<Response> | Response): FetchFn =>
  (async (input: RequestInfo | URL, init?: RequestInit) => impl(String(input), init)) as FetchFn;

const options = (fetchFn: FetchFn, over: Record<string, unknown> = {}) => ({
  fetchFn,
  baseUrl: 'http://osrm:5000',
  timeoutMs: 200,
  concurrency: 4,
  deadlineMs: 10_000,
  now: () => 0,
  ...over,
});

describe('parseRouteRequest', () => {
  it('accepts well-formed pairs and returns exactly the fields it reads', () => {
    const parsed = parseRouteRequest({ pairs: [{ id: 'a>b', from: FROM, to: TO, extra: 'ignored' }], unknown: 1 });
    expect(parsed).toEqual({ ok: true, pairs: [{ id: 'a>b', from: FROM, to: TO }], lane: 'default' });
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'pairs'],
    ['no pairs key', {}],
    ['pairs that are not a list', { pairs: 'x' }],
    ['an empty list', { pairs: [] }],
    ['an entry that is not an object', { pairs: [1] }],
    ['an entry with no id', { pairs: [{ from: FROM, to: TO }] }],
    ['an id that is not a string', { pairs: [{ id: 7, from: FROM, to: TO }] }],
    ['an empty id', { pairs: [{ id: '', from: FROM, to: TO }] }],
    ['an id over 80 characters', { pairs: [{ id: 'x'.repeat(81), from: FROM, to: TO }] }],
    ['a point that is a string', { pairs: [{ id: 'a', from: '51,7', to: TO }] }],
    ['a point missing its longitude', { pairs: [{ id: 'a', from: { lat: 51 }, to: TO }] }],
  ])('refuses %s as invalid_request', (_label, body) => {
    expect(parseRouteRequest(body)).toEqual({ ok: false, problem: 'invalid_request' });
  });

  it('refuses more pairs than one call may carry, before reading any of them', () => {
    const pairs = Array.from({ length: MAX_PAIRS_PER_CALL + 1 }, (_, i) => ({ id: `p${i}`, from: FROM, to: TO }));
    expect(parseRouteRequest({ pairs })).toEqual({ ok: false, problem: 'too_many_pairs' });
    expect(parseRouteRequest({ pairs: pairs.slice(0, MAX_PAIRS_PER_CALL) }).ok).toBe(true);
  });

  it.each([
    ['a numeric string', { lat: '51.1', lon: 7.1 }],
    ['NaN', { lat: Number.NaN, lon: 7.1 }],
    ['Infinity', { lat: 51.1, lon: Number.POSITIVE_INFINITY }],
    ['a latitude above 90', { lat: 90.0001, lon: 7.1 }],
    ['a latitude below -90', { lat: -91, lon: 7.1 }],
    ['a longitude above 180', { lat: 51.1, lon: 180.5 }],
    ['a longitude below -180', { lat: 51.1, lon: -181 }],
    ['null', { lat: null, lon: 7.1 }],
  ])('refuses %s as a bad_coordinate', (_label, point) => {
    expect(parseRouteRequest({ pairs: [{ id: 'a', from: point, to: TO }] })).toEqual({ ok: false, problem: 'bad_coordinate' });
    expect(parseRouteRequest({ pairs: [{ id: 'a', from: FROM, to: point }] })).toEqual({ ok: false, problem: 'bad_coordinate' });
  });

  it('refuses a repeated id: an answer is matched to its request by id and only by id', () => {
    const body = { pairs: [{ id: 'same', from: FROM, to: TO }, { id: 'same', from: TO, to: FROM }] };
    expect(parseRouteRequest(body)).toEqual({ ok: false, problem: 'duplicate_id' });
  });

  it('keeps a point on the equator and the meridian: zero is a coordinate, not a missing one', () => {
    const zero = { lat: 0, lon: 0 };
    expect(parseRouteRequest({ pairs: [{ id: 'z', from: zero, to: zero }] }).ok).toBe(true);
  });
});

describe('parseRouteBody', () => {
  it('reads the text of a request the way parseRouteRequest reads its object', () => {
    const text = JSON.stringify({ pairs: [{ id: 'a', from: FROM, to: TO }] });
    expect(parseRouteBody(text)).toEqual({ ok: true, pairs: [{ id: 'a', from: FROM, to: TO }], lane: 'default' });
  });

  it('refuses text that is not JSON, and a body too long to be read at all, without parsing it', () => {
    expect(parseRouteBody('{"pairs":')).toEqual({ ok: false, problem: 'invalid_request' });
    expect(parseRouteBody('')).toEqual({ ok: false, problem: 'invalid_request' });
    expect(parseRouteBody(' '.repeat(MAX_BODY_CHARS + 1))).toEqual({ ok: false, problem: 'too_large' });
  });
});

describe('refusalStatus', () => {
  it('gives every refusal an HTTP status the browser reads back as the same reason', () => {
    for (const reason of ROUTE_REFUSAL_REASONS) {
      const status = refusalStatus(reason);
      expect(status).toBeGreaterThanOrEqual(400);
      const answered = parseRouteResponse(status, undefined);
      expect(answered.ok).toBe(false);
    }
    expect(refusalStatus('not_authenticated')).toBe(401);
    expect(refusalStatus('no_company')).toBe(403);
    expect(refusalStatus('too_many_pairs')).toBe(413);
  });
});

describe('routeUrl', () => {
  it('writes longitude first, then latitude, as OSRM reads them', () => {
    const url = routeUrl('http://osrm:5000', pair('a'));
    expect(url).toContain('/route/v1/driving/7.083210,51.171290;6.773500,51.227700?');
  });

  it('asks for the duration and the distance and nothing that costs the server more', () => {
    const url = new URL(routeUrl('http://osrm:5000', pair('a')));
    expect(url.pathname.startsWith('/route/v1/driving/')).toBe(true);
    expect(Object.fromEntries(url.searchParams)).toEqual({ overview: 'false', alternatives: 'false', steps: 'false' });
  });

  it('never lets a coordinate break out of the path', () => {
    const url = routeUrl('http://osrm:5000', pair('a', { from: { lat: 1e-7, lon: -0.0000004 } }));
    expect(url).toMatch(/^http:\/\/osrm:5000\/route\/v1\/driving\/-?0\.000000,0\.000000;[\d.,]+\?/);
    expect(url).not.toMatch(/e[+-]?\d/);
  });
});

describe('interpretOsrmAnswer', () => {
  it('reads the route a good answer carries, in seconds and metres, with the snap distance of both points', () => {
    expect(interpretOsrmAnswer(200, okBody({ data_version: '2026-10-20T23:29:32Z' }))).toEqual({
      kind: 'route',
      durationSeconds: 612.4,
      distanceMeters: 4210.7,
      snapMeters: [8.2, 31.9],
      dataVersion: '2026-10-20T23:29:32Z',
    });
  });

  it('has no data version when the answer names none', () => {
    const answer = interpretOsrmAnswer(200, okBody());
    expect(answer.kind === 'route' && answer.dataVersion).toBeNull();
  });

  it('accepts a route of no length: two addresses on the same spot', () => {
    const body = okBody({ routes: [{ duration: 0, distance: 0 }] });
    expect(interpretOsrmAnswer(200, body)).toMatchObject({ kind: 'route', durationSeconds: 0, distanceMeters: 0 });
  });

  it.each([
    ['NoRoute', 400, 'no_route'],
    ['NoSegment', 400, 'not_on_road'],
    ['InvalidQuery', 400, 'request_rejected'],
    ['InvalidValue', 400, 'request_rejected'],
    ['InvalidOptions', 400, 'request_rejected'],
    ['InvalidUrl', 400, 'request_rejected'],
    ['TooBig', 400, 'request_rejected'],
    ['SomethingNew', 400, 'service_error'],
  ])('reads the OSRM code %s (sent with HTTP %i) as %s, and reads it the same at HTTP 200', (code, status, reason) => {
    expect(interpretOsrmAnswer(status, { code, message: 'text that is never passed on' })).toEqual({ kind: 'unavailable', reason });
    expect(interpretOsrmAnswer(200, { code })).toEqual({ kind: 'unavailable', reason });
  });

  it.each([
    ['no routes', okBody({ routes: [] })],
    ['routes that are not a list', okBody({ routes: 'x' })],
    ['no duration', okBody({ routes: [{ distance: 10 }] })],
    ['no distance', okBody({ routes: [{ duration: 10 }] })],
    ['a negative duration', okBody({ routes: [{ duration: -1, distance: 10 }] })],
    ['a negative distance', okBody({ routes: [{ duration: 1, distance: -10 }] })],
    ['a duration that is a string', okBody({ routes: [{ duration: '612', distance: 10 }] })],
    ['a duration that is NaN', okBody({ routes: [{ duration: Number.NaN, distance: 10 }] })],
    ['an infinite distance', okBody({ routes: [{ duration: 1, distance: Number.POSITIVE_INFINITY }] })],
    ['one waypoint', okBody({ waypoints: [{ distance: 1 }] })],
    ['three waypoints', okBody({ waypoints: [{ distance: 1 }, { distance: 1 }, { distance: 1 }] })],
    ['no waypoints', okBody({ waypoints: undefined })],
    ['a waypoint without a snap distance', okBody({ waypoints: [{ distance: 1 }, {}] })],
    ['a negative snap distance', okBody({ waypoints: [{ distance: -1 }, { distance: 1 }] })],
  ])('refuses an Ok answer with %s as bad_answer, never a made-up minute count', (_label, body) => {
    expect(interpretOsrmAnswer(200, body)).toEqual({ kind: 'unavailable', reason: 'bad_answer' });
  });

  it('does not believe an Ok body that arrived with an error status', () => {
    expect(interpretOsrmAnswer(500, okBody())).toEqual({ kind: 'unavailable', reason: 'bad_answer' });
  });

  it.each([
    ['not JSON at all', 200, 'bad_answer', undefined],
    ['null', 200, 'bad_answer', null],
    ['a list', 200, 'bad_answer', []],
    ['a body with no code', 200, 'bad_answer', { routes: [] }],
    ['a gateway error page', 502, 'service_error', undefined],
    ['a server error with no body', 500, 'service_error', undefined],
    ['a service unavailable', 503, 'service_error', null],
  ])('reads %s (HTTP %i) as %s', (_label, status, reason, body) => {
    expect(interpretOsrmAnswer(status, body)).toEqual({ kind: 'unavailable', reason });
  });
});

describe('mapWithConcurrency', () => {
  it('keeps the order of its input and never runs more than the limit at once', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 9, 7], 3, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, n));
      running -= 1;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 90, 70]);
    expect(peak).toBe(3);
  });

  it('copes with fewer items than workers and with none', async () => {
    expect(await mapWithConcurrency([1], 8, async (n) => n)).toEqual([1]);
    expect(await mapWithConcurrency([], 8, async (n: number) => n)).toEqual([]);
  });
});

describe('routePairs', () => {
  it('routes every pair, answers in request order and carries the data version of the first answer that has one', async () => {
    const fetchFn = stub((url) => {
      const tag = url.includes('7.083210') ? 1 : 2;
      return json(200, okBody({ routes: [{ duration: 60 * tag, distance: 1000 * tag }], data_version: tag === 2 ? '2026-10-20T23:29:32Z' : undefined }));
    });
    const pairs = [pair('p1'), pair('p2', { from: { lat: 51.3, lon: 7.2 } }), pair('p3')];
    const out = await routePairs(pairs, options(fetchFn));
    expect(out.results.map((r) => r.id)).toEqual(['p1', 'p2', 'p3']);
    expect(out.results.map((r) => r.kind === 'route' && r.durationSeconds)).toEqual([60, 120, 60]);
    expect(out.dataVersion).toBe('2026-10-20T23:29:32Z');
  });

  it('asks the configured origin, one request per pair, longitude first', async () => {
    const seen: string[] = [];
    const fetchFn = stub((url) => {
      seen.push(url);
      return json(200, okBody());
    });
    await routePairs([pair('a')], options(fetchFn, { baseUrl: OSRM_ORIGIN }));
    expect(seen).toHaveLength(1);
    expect(seen[0].startsWith(`${OSRM_ORIGIN}/route/v1/driving/7.083210,51.171290;`)).toBe(true);
  });

  it('answers a failed pair as unavailable and leaves its neighbours alone', async () => {
    const fetchFn = stub((url) => (url.includes('9.000000')
      ? json(400, { code: 'NoRoute', message: 'x' })
      : json(200, okBody())));
    const out = await routePairs(
      [pair('good1'), pair('bad', { to: { lat: 48, lon: 9 } }), pair('good2')],
      options(fetchFn),
    );
    expect(out.results.map((r) => r.kind)).toEqual(['route', 'unavailable', 'route']);
    expect(out.results[1]).toEqual({ id: 'bad', kind: 'unavailable', reason: 'no_route' });
  });

  it('answers unreachable when the connection fails, and never throws', async () => {
    const fetchFn = stub(() => {
      throw new TypeError('fetch failed');
    });
    const out = await routePairs([pair('a'), pair('b')], options(fetchFn));
    expect(out.results).toEqual([
      { id: 'a', kind: 'unavailable', reason: 'unreachable' },
      { id: 'b', kind: 'unavailable', reason: 'unreachable' },
    ]);
    expect(out.dataVersion).toBeNull();
  });

  it('answers timeout when the service does not answer in time, and stops waiting for it', async () => {
    let aborted = 0;
    const fetchFn = stub((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted += 1;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    }));
    const started = Date.now();
    const out = await routePairs([pair('slow')], options(fetchFn, { timeoutMs: 25 }));
    expect(out.results).toEqual([{ id: 'slow', kind: 'unavailable', reason: 'timeout' }]);
    expect(aborted).toBe(1);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('answers bad_answer for a 200 that is not JSON, and service_error for a gateway page', async () => {
    const fetchFn = stub((url) => (url.includes('9.000000')
      ? new Response('<html>Bad gateway</html>', { status: 502 })
      : new Response('<html>hello</html>', { status: 200 })));
    const out = await routePairs([pair('a'), pair('b', { to: { lat: 48, lon: 9 } })], options(fetchFn));
    expect(out.results.map((r) => r.kind === 'unavailable' && r.reason)).toEqual(['bad_answer', 'service_error']);
  });

  it('never routes more pairs at once than the concurrency limit', async () => {
    let running = 0;
    let peak = 0;
    const fetchFn = stub(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return json(200, okBody());
    });
    const pairs = Array.from({ length: 12 }, (_, i) => pair(`p${i}`));
    const out = await routePairs(pairs, options(fetchFn, { concurrency: 3 }));
    expect(out.results.every((r) => r.kind === 'route')).toBe(true);
    expect(peak).toBe(3);
  });

  it('stops asking once its deadline has passed and says timeout for the rest, without calling the service for them', async () => {
    let clock = 0;
    let calls = 0;
    const fetchFn = stub(() => {
      calls += 1;
      clock += 1000;
      return json(200, okBody());
    });
    const pairs = Array.from({ length: 5 }, (_, i) => pair(`p${i}`));
    const out = await routePairs(pairs, options(fetchFn, { concurrency: 1, deadlineMs: 2500, now: () => clock }));
    expect(calls).toBe(3);
    expect(out.results.map((r) => r.kind === 'unavailable' && r.reason)).toEqual([false, false, false, 'timeout', 'timeout']);
  });

  it('only ever answers with a closed set of reasons', async () => {
    const fetchFn = stub(() => json(400, { code: 'NoSegment' }));
    const out = await routePairs([pair('a')], options(fetchFn));
    for (const r of out.results) {
      if (r.kind === 'unavailable') expect(ROUTE_FAILURE_REASONS).toContain(r.reason);
    }
  });
});

describe('parseRouteResponse (the browser reads what the function wrote)', () => {
  const route = { id: 'a', kind: 'route', durationSeconds: 60, distanceMeters: 900, snapMeters: [3, 4] };
  const gone = { id: 'b', kind: 'unavailable', reason: 'no_route' };

  it('reads the results and the data version', () => {
    expect(parseRouteResponse(200, { ok: true, data_version: '2026-10-20T23:29:32Z', results: [route, gone] })).toEqual({
      ok: true,
      dataVersion: '2026-10-20T23:29:32Z',
      results: [route, gone],
    });
  });

  it('has no data version when the function sent none', () => {
    expect(parseRouteResponse(200, { ok: true, data_version: null, results: [] })).toMatchObject({ ok: true, dataVersion: null });
  });

  it.each([
    ['a result of an unknown kind', { ok: true, results: [{ id: 'a', kind: 'maybe' }] }],
    ['a result with no id', { ok: true, results: [{ kind: 'unavailable', reason: 'no_route' }] }],
    ['a reason outside the closed list', { ok: true, results: [{ id: 'a', kind: 'unavailable', reason: 'whatever the server wrote' }] }],
    ['a route with a negative duration', { ok: true, results: [{ ...route, durationSeconds: -1 }] }],
    ['a route with a string distance', { ok: true, results: [{ ...route, distanceMeters: '900' }] }],
    ['a route with one snap distance', { ok: true, results: [{ ...route, snapMeters: [3] }] }],
    ['results that are not a list', { ok: true, results: 'x' }],
    ['no results', { ok: true }],
    ['a data version that is a number', { ok: true, data_version: 5, results: [] }],
  ])('refuses %s as a bad_answer, so a malformed reply is never half-used', (_label, body) => {
    expect(parseRouteResponse(200, body)).toEqual({ ok: false, reason: 'bad_answer' });
  });

  it('reads a refusal by its reason, and an unknown reason by its status', () => {
    expect(parseRouteResponse(403, { ok: false, reason: 'no_company' })).toEqual({ ok: false, reason: 'no_company' });
    expect(parseRouteResponse(413, { ok: false, reason: 'too_many_pairs' })).toEqual({ ok: false, reason: 'too_many_pairs' });
    expect(parseRouteResponse(401, { ok: false, reason: 'something new' })).toEqual({ ok: false, reason: 'not_authenticated' });
    expect(parseRouteResponse(403, { ok: false, reason: 'something new' })).toEqual({ ok: false, reason: 'no_company' });
    expect(parseRouteResponse(500, { ok: false, reason: 'something new' })).toEqual({ ok: false, reason: 'server_error' });
  });

  it('answers by status alone when the body is not usable', () => {
    expect(parseRouteResponse(401, undefined)).toEqual({ ok: false, reason: 'not_authenticated' });
    expect(parseRouteResponse(502, undefined)).toEqual({ ok: false, reason: 'server_error' });
    expect(parseRouteResponse(200, undefined)).toEqual({ ok: false, reason: 'bad_answer' });
    expect(parseRouteResponse(200, [])).toEqual({ ok: false, reason: 'bad_answer' });
  });
});

describe('lane parsing', () => {
  it('reads lane "sim" and defaults everything else to "default"', () => {
    expect(parseRouteRequest({ pairs: [pair('a')], lane: 'sim' })).toMatchObject({ ok: true, lane: 'sim' });
    expect(parseRouteRequest({ pairs: [pair('a')] })).toMatchObject({ ok: true, lane: 'default' });
    expect(parseRouteRequest({ pairs: [pair('a')], lane: 'nonsense' })).toMatchObject({ ok: true, lane: 'default' });
    expect(parseRouteBody(JSON.stringify({ pairs: [pair('a')], lane: 'sim' }))).toMatchObject({ ok: true, lane: 'sim' });
  });
});

describe('unroutedIds', () => {
  it('is the set of ids the engine could not route', () => {
    const outcome = {
      dataVersion: null,
      results: [
        { id: 'a', kind: 'route', durationSeconds: 1, distanceMeters: 2, snapMeters: [0, 0] },
        { id: 'b', kind: 'unavailable', reason: 'timeout' },
        { id: 'c', kind: 'unavailable', reason: 'unreachable' },
      ],
    } as const;
    expect([...unroutedIds(outcome)].sort()).toEqual(['b', 'c']);
  });
});

describe('mergeRouteResults', () => {
  it('keeps the primary where it routed and takes the fallback where it did not', () => {
    const primary = {
      dataVersion: 'v1',
      results: [
        { id: 'a', kind: 'route', durationSeconds: 1, distanceMeters: 2, snapMeters: [0, 0] },
        { id: 'b', kind: 'unavailable', reason: 'timeout' },
      ],
    } as const;
    const fallback = {
      dataVersion: 'v2',
      results: [{ id: 'b', kind: 'route', durationSeconds: 9, distanceMeters: 8, snapMeters: [1, 1] }],
    } as const;
    const merged = mergeRouteResults(primary, fallback);
    expect(merged.map((r) => r.id)).toEqual(['a', 'b']);
    expect(merged[0]).toMatchObject({ id: 'a', kind: 'route', durationSeconds: 1 });
    expect(merged[1]).toMatchObject({ id: 'b', kind: 'route', durationSeconds: 9 });
  });

  it('leaves a pair unavailable when the fallback could not route it either', () => {
    const primary = { dataVersion: null, results: [{ id: 'b', kind: 'unavailable', reason: 'timeout' }] } as const;
    const fallback = { dataVersion: null, results: [{ id: 'b', kind: 'unavailable', reason: 'unreachable' }] } as const;
    expect(mergeRouteResults(primary, fallback)).toEqual([{ id: 'b', kind: 'unavailable', reason: 'unreachable' }]);
  });
});

describe('routePairsWithFallback', () => {
  it('does not call the fallback when the primary routed every pair', async () => {
    let fallbackCalls = 0;
    const fetchFn = stub((url) => {
      if (url.startsWith('http://fallback')) fallbackCalls += 1;
      return json(200, okBody());
    });
    const out = await routePairsWithFallback(
      [pair('a'), pair('b')],
      options(fetchFn, { baseUrl: 'http://primary:5000', fallbackBaseUrl: 'http://fallback:5000' }),
    );
    expect(fallbackCalls).toBe(0);
    expect(out.results.every((r) => r.kind === 'route')).toBe(true);
  });

  it('asks the fallback only for the pairs the primary left unavailable', async () => {
    let fallbackCalls = 0;
    const fetchFn = stub((url) => {
      if (url.startsWith('http://fallback')) {
        fallbackCalls += 1;
        return json(200, okBody());
      }
      return url.includes('9.000000,48.000000') ? json(200, { code: 'NoRoute' }) : json(200, okBody());
    });
    const pairs = [pair('a'), pair('b', { to: { lat: 48, lon: 9 } })];
    const out = await routePairsWithFallback(
      pairs,
      options(fetchFn, { baseUrl: 'http://primary:5000', fallbackBaseUrl: 'http://fallback:5000' }),
    );
    expect(fallbackCalls).toBe(1);
    const byId = Object.fromEntries(out.results.map((r) => [r.id, r.kind]));
    expect(byId.a).toBe('route');
    expect(byId.b).toBe('route');
  });

  it('returns the primary unchanged when there is no fallback base url', async () => {
    const fetchFn = stub(() => json(200, { code: 'NoRoute' }));
    const out = await routePairsWithFallback([pair('a')], options(fetchFn, { baseUrl: 'http://primary:5000' }));
    expect(out.results[0].kind).toBe('unavailable');
  });
});

// -- The sim lane's /table ----------------------------------------------------
// Invented points and street names only: nothing here is a real operating area.

const S1 = { lat: 51.16, lon: 7.05 };
const S2 = { lat: 51.165, lon: 7.06 };
const D1 = { lat: 51.17, lon: 7.07 };
const D2 = { lat: 51.175, lon: 7.08 };
const D3 = { lat: 51.18, lon: 7.09 };
type Pt = { lat: number; lon: number };
const VERSION = '2026-12-01T00:00:00Z';

/** A made-up road network: the same two points get the same unrounded numbers from /route and from /table. */
const drive = (from: Pt, to: Pt) => {
  const span = Math.abs(from.lat - to.lat) + Math.abs(from.lon - to.lon);
  return { duration: Math.round(span * 7_654_321) / 100, distance: Math.round(span * 98_765_432) / 1000 };
};
const snap = (p: Pt) => Math.round(((p.lat * 1000 + p.lon * 100) % 37) * 10) / 10;
const same = (a: Pt, b: Pt) => a.lat === b.lat && a.lon === b.lon;
const coordsOf = (url: string): Pt[] =>
  url.split('/driving/')[1].split('?')[0].split(';').map((text) => {
    const [lon, lat] = text.split(',').map(Number);
    return { lat, lon };
  });

const tableBody = (src: Pt, dests: readonly Pt[]) => ({
  code: 'Ok',
  durations: [dests.map((d) => drive(src, d).duration)] as (number | null | string)[][],
  distances: [dests.map((d) => drive(src, d).distance)] as (number | null | string)[][],
  sources: [{ distance: snap(src), name: 'Teststrasse', location: [src.lon, src.lat] }],
  destinations: dests.map((d) => ({ distance: snap(d), name: 'Testweg', location: [d.lon, d.lat] })),
  data_version: VERSION,
});
const routeBody = (from: Pt, to: Pt) => ({
  code: 'Ok',
  routes: [{ duration: drive(from, to).duration, distance: drive(from, to).distance, weight: 1, weight_name: 'routability', legs: [] }],
  waypoints: [
    { distance: snap(from), name: 'Teststrasse', location: [from.lon, from.lat] },
    { distance: snap(to), name: 'Testweg', location: [to.lon, to.lat] },
  ],
  data_version: VERSION,
});

/** An OSRM that answers both services from `drive`, unless a test overrides one answer. */
function osrmWorld(over: {
  table?: (url: string, src: Pt, dests: Pt[]) => Response | null;
  route?: (url: string, from: Pt, to: Pt) => Response | null;
  onTable?: () => void;
} = {}) {
  const calls = { table: [] as string[], route: [] as string[] };
  const fetchFn = stub((url) => {
    const [first, ...rest] = coordsOf(url);
    if (url.includes('/table/v1/')) {
      calls.table.push(url);
      over.onTable?.();
      return over.table?.(url, first, rest) ?? json(200, tableBody(first, rest));
    }
    calls.route.push(url);
    return over.route?.(url, first, rest[0]) ?? json(200, routeBody(first, rest[0]));
  });
  return { fetchFn, calls };
}

describe('tableUrl', () => {
  it('asks one source against its destinations for duration and distance, longitude first', () => {
    expect(tableUrl('http://osrm-sim:5000', S1, [D1, D2])).toBe(
      'http://osrm-sim:5000/table/v1/driving/7.050000,51.160000;7.070000,51.170000;7.080000,51.175000'
        + '?sources=0&destinations=1;2&annotations=duration,distance',
    );
  });
});

describe('routePairsTable', () => {
  it('answers every pair exactly as /route does, from one /table call per source', async () => {
    const pairs = [
      pair('a', { from: S1, to: D1 }),
      pair('b', { from: S2, to: D1 }),
      pair('c', { from: S1, to: D2 }),
      pair('d', { from: S2, to: D3 }),
    ];
    const byTable = osrmWorld();
    const byRoute = osrmWorld();
    const table = await routePairsTable(pairs, options(byTable.fetchFn));
    const route = await routePairs(pairs, options(byRoute.fetchFn));
    expect(table).toEqual(route);
    expect(table.results.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(byTable.calls.table).toHaveLength(2);
    expect(byTable.calls.route).toHaveLength(0);
    expect(table.dataVersion).toBe(VERSION);
  });

  it('takes the snaps from the source and from that destination', async () => {
    const out = await routePairsTable([pair('a', { from: S1, to: D2 })], options(osrmWorld().fetchFn));
    expect(out.results[0]).toEqual({
      id: 'a', kind: 'route', durationSeconds: drive(S1, D2).duration, distanceMeters: drive(S1, D2).distance, snapMeters: [snap(S1), snap(D2)],
    });
  });

  it('cuts a source with many destinations into calls of at most tableDestinations', async () => {
    const world = osrmWorld();
    const pairs = [D1, D2, D3, S2].map((to, n) => pair(`p${n}`, { from: S1, to }));
    const out = await routePairsTable(pairs, { ...options(world.fetchFn), tableDestinations: 3 });
    expect(world.calls.table.map((url) => coordsOf(url).length - 1)).toEqual([3, 1]);
    expect(out.results.every((r) => r.kind === 'route')).toBe(true);
  });

  it('never asks for more destinations in one call than TABLE_DESTINATIONS_PER_CALL', async () => {
    const world = osrmWorld();
    const pairs = Array.from({ length: TABLE_DESTINATIONS_PER_CALL + 5 }, (_, n) =>
      pair(`p${n}`, { from: S1, to: { lat: 51.2 + n / 10_000, lon: 7.1 } }));
    await routePairsTable(pairs, { ...options(world.fetchFn), tableDestinations: 10_000 });
    expect(world.calls.table.map((url) => coordsOf(url).length - 1)).toEqual([TABLE_DESTINATIONS_PER_CALL, 5]);
  });

  it('asks a repeated destination of one source once and answers both pairs from it', async () => {
    const world = osrmWorld();
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D1 })], options(world.fetchFn));
    expect(coordsOf(world.calls.table[0])).toHaveLength(2);
    expect(out.results[0]).toEqual({ ...out.results[1], id: 'a' });
  });

  it('reads a null cell as no_route, which is what /route says for the same pair', async () => {
    const world = osrmWorld({
      table: (_url, src, dests) => {
        const body = tableBody(src, dests);
        body.durations[0][1] = null;
        body.distances[0][1] = null;
        return json(200, body);
      },
    });
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn));
    expect(out.results.map((r) => r.kind)).toEqual(['route', 'unavailable']);
    expect(out.results[1]).toEqual({ id: 'b', kind: 'unavailable', reason: 'no_route' });
    expect(world.calls.route).toHaveLength(0);
  });

  it.each(['NoSegment', 'TooBig', 'NoTable', 'InvalidQuery'])(
    'asks every pair of a block OSRM refused with %s again by /route on the same origin, keeping its reasons',
    async (code) => {
      const world = osrmWorld({
        table: () => json(400, { code, message: 'refused' }),
        route: (_url, _from, to) => (same(to, D2) ? json(400, { code: 'NoSegment' }) : null),
      });
      const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn));
      expect(out.results[0]).toEqual({
        id: 'a', kind: 'route', durationSeconds: drive(S1, D1).duration, distanceMeters: drive(S1, D1).distance, snapMeters: [snap(S1), snap(D1)],
      });
      expect(out.results[1]).toEqual({ id: 'b', kind: 'unavailable', reason: 'not_on_road' });
      expect(world.calls.route).toHaveLength(2);
      expect(world.calls.route.every((url) => url.startsWith('http://osrm:5000/route/v1/driving/'))).toBe(true);
    },
  );

  it('asks only an unreadable cell again by /route and keeps the rest of its block', async () => {
    const world = osrmWorld({
      table: (_url, src, dests) => {
        const body = tableBody(src, dests);
        body.durations[0][1] = 'x';
        return json(200, body);
      },
    });
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn));
    expect(world.calls.route).toHaveLength(1);
    expect(coordsOf(world.calls.route[0])).toEqual([S1, D2]);
    expect(out.results.every((r) => r.kind === 'route')).toBe(true);
  });

  it('asks a block again by /route when the Ok table does not have one cell per destination', async () => {
    const world = osrmWorld({
      table: (_url, src, dests) => {
        const body = tableBody(src, dests);
        body.durations[0].pop();
        return json(200, body);
      },
    });
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn));
    expect(world.calls.route).toHaveLength(2);
    expect(out.results.every((r) => r.kind === 'route')).toBe(true);
  });

  it.each([
    ['unreachable', () => { throw new TypeError('fetch failed'); }],
    ['timeout', () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }],
    ['service_error', () => new Response('busy', { status: 503 })],
  ] as const)('leaves a block %s, unasked by /route, when no OSRM answer came back', async (reason, answer) => {
    const world = osrmWorld({ table: answer as () => Response });
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn));
    expect(out.results).toEqual([
      { id: 'a', kind: 'unavailable', reason },
      { id: 'b', kind: 'unavailable', reason },
    ]);
    expect(world.calls.route).toHaveLength(0);
  });

  it('answers a block whose turn comes after the deadline as timeout, without calling OSRM', async () => {
    let clock = 0;
    const world = osrmWorld({ onTable: () => { clock += 10; } });
    const out = await routePairsTable(
      [pair('a', { from: S1, to: D1 }), pair('b', { from: S2, to: D1 })],
      options(world.fetchFn, { concurrency: 1, deadlineMs: 5, now: () => clock }),
    );
    expect(world.calls.table).toHaveLength(1);
    expect(out.results[0].kind).toBe('route');
    expect(out.results[1]).toEqual({ id: 'b', kind: 'unavailable', reason: 'timeout' });
  });

  it('takes the data version of the first block that carries one', async () => {
    const world = osrmWorld({
      table: (_url, src, dests) => json(200, same(src, S1) ? { ...tableBody(src, dests), data_version: undefined } : tableBody(src, dests)),
    });
    const out = await routePairsTable([pair('a', { from: S1, to: D1 }), pair('b', { from: S2, to: D1 })], options(world.fetchFn));
    expect(out.dataVersion).toBe(VERSION);
  });
});

describe('routePairsWithFallback with the /table primary', () => {
  it('asks the primary by /table and the fallback by /route, only for the pairs left unavailable', async () => {
    const urls: string[] = [];
    const fetchFn = stub((url) => {
      urls.push(url);
      const [first, ...rest] = coordsOf(url);
      if (url.startsWith('http://fallback')) return json(200, routeBody(first, rest[0]));
      const body = tableBody(first, rest);
      body.durations[0][1] = null;
      body.distances[0][1] = null;
      return json(200, body);
    });
    const out = await routePairsWithFallback(
      [pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })],
      options(fetchFn, { baseUrl: 'http://primary:5000', fallbackBaseUrl: 'http://fallback:5000', primary: 'table' }),
    );
    expect(urls.filter((u) => u.startsWith('http://primary'))).toEqual([tableUrl('http://primary:5000', S1, [D1, D2])]);
    expect(urls.filter((u) => u.startsWith('http://fallback'))).toEqual([routeUrl('http://fallback:5000', pair('b', { from: S1, to: D2 }))]);
    expect(out.results.map((r) => r.kind)).toEqual(['route', 'route']);
  });

  it('keeps the primary on /route when no primary is named (the default lane)', async () => {
    const world = osrmWorld();
    await routePairsWithFallback([pair('a', { from: S1, to: D1 })], options(world.fetchFn));
    expect(world.calls.table).toHaveLength(0);
    expect(world.calls.route).toHaveLength(1);
  });
});

describe('the sim lane carries more pairs per call, and only it', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, from: S1, to: D1 }));
  const problem = (parsed: ReturnType<typeof parseRouteRequest>) => (parsed.ok ? 'ok' : parsed.problem);

  it('names the limit per lane', () => {
    expect(MAX_SIM_PAIRS_PER_CALL).toBe(2000);
    expect(pairLimitFor('sim', true)).toBe(MAX_SIM_PAIRS_PER_CALL);
    expect(pairLimitFor('sim', false)).toBe(MAX_PAIRS_PER_CALL);
    expect(pairLimitFor('default', true)).toBe(MAX_PAIRS_PER_CALL);
    expect(pairLimitFor('default', false)).toBe(MAX_PAIRS_PER_CALL);
  });

  it('takes MAX_SIM_PAIRS_PER_CALL pairs on the sim lane when the sim origin is set, and not one more', () => {
    expect(problem(parseRouteRequest({ pairs: many(MAX_SIM_PAIRS_PER_CALL), lane: 'sim' }, { simEnabled: true }))).toBe('ok');
    expect(problem(parseRouteRequest({ pairs: many(MAX_SIM_PAIRS_PER_CALL + 1), lane: 'sim' }, { simEnabled: true }))).toBe('too_many_pairs');
  });

  it('keeps the default lane, and the sim lane without its origin, at MAX_PAIRS_PER_CALL', () => {
    expect(problem(parseRouteRequest({ pairs: many(MAX_PAIRS_PER_CALL + 1) }, { simEnabled: true }))).toBe('too_many_pairs');
    expect(problem(parseRouteRequest({ pairs: many(MAX_PAIRS_PER_CALL + 1), lane: 'sim' }, { simEnabled: false }))).toBe('too_many_pairs');
    expect(problem(parseRouteRequest({ pairs: many(MAX_PAIRS_PER_CALL + 1), lane: 'sim' }))).toBe('too_many_pairs');
  });

  it('reads a sim body above MAX_BODY_CHARS only when the sim origin is set', () => {
    const simBody = JSON.stringify({ pairs: many(1000), lane: 'sim' });
    const defaultBody = JSON.stringify({ pairs: many(1000) });
    expect(simBody.length).toBeGreaterThan(MAX_BODY_CHARS);
    expect(simBody.length).toBeLessThan(MAX_SIM_BODY_CHARS);
    expect(problem(parseRouteBody(simBody, { simEnabled: true }))).toBe('ok');
    expect(problem(parseRouteBody(simBody, { simEnabled: false }))).toBe('too_large');
    expect(problem(parseRouteBody(simBody))).toBe('too_large');
    expect(problem(parseRouteBody(defaultBody, { simEnabled: true }))).toBe('too_large');
    expect(problem(parseRouteBody('x'.repeat(MAX_SIM_BODY_CHARS + 1), { simEnabled: true }))).toBe('too_large');
  });
});

describe('parseRouteResponse and max_pairs', () => {
  const ok = (over: Record<string, unknown>) => ({ ok: true, data_version: null, results: [], ...over });

  it('passes on the number of pairs the function will take in one call', () => {
    expect(parseRouteResponse(200, ok({ max_pairs: 2000 }))).toEqual({ ok: true, dataVersion: null, results: [], maxPairs: 2000 });
  });

  it.each([0, -5, 1.5, '2000', null, MAX_SIM_PAIRS_PER_CALL + 1])('ignores a max_pairs of %s and keeps the answer', (value) => {
    const answer = parseRouteResponse(200, ok({ max_pairs: value }));
    expect(answer).toStrictEqual({ ok: true, dataVersion: null, results: [] });
  });

  it('has no maxPairs when the function does not say', () => {
    expect(parseRouteResponse(200, ok({}))).toStrictEqual({ ok: true, dataVersion: null, results: [] });
  });
});

describe('how many pairs the browser is told to send next', () => {
  it('counts the pairs the fallback was asked for', async () => {
    const world = osrmWorld({
      table: (_url, src, dests) => {
        const body = tableBody(src, dests);
        body.durations[0][0] = null;
        body.distances[0][0] = null;
        return json(200, body);
      },
    });
    const opts = { baseUrl: 'http://osrm-sim:5000', fallbackBaseUrl: 'http://osrm:5000', primary: 'table' as const };
    const some = await routePairsWithFallback([pair('a', { from: S1, to: D1 }), pair('b', { from: S1, to: D2 })], options(world.fetchFn, opts));
    expect(some.fallbackAsked).toBe(1);
    const none = await routePairsWithFallback([pair('b', { from: S1, to: D2 })], options(osrmWorld().fetchFn, opts));
    expect(none.fallbackAsked).toBe(0);
  });

  it('keeps the sim lane at its limit while the sim engine answers, and drops to the gateway pace when it does not', () => {
    expect(maxPairsAfter('sim', true, 0)).toBe(MAX_SIM_PAIRS_PER_CALL);
    expect(maxPairsAfter('sim', true, MAX_PAIRS_PER_CALL)).toBe(MAX_SIM_PAIRS_PER_CALL);
    expect(maxPairsAfter('sim', true, MAX_PAIRS_PER_CALL + 1)).toBe(MAX_PAIRS_PER_CALL);
    expect(maxPairsAfter('sim', false, 0)).toBe(MAX_PAIRS_PER_CALL);
    expect(maxPairsAfter('default', true, 0)).toBe(MAX_PAIRS_PER_CALL);
  });
});
