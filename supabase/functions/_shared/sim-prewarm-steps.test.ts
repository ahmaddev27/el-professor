import { describe, expect, it } from 'vitest';
import { geocodeAddresses, GEOCODER_ORIGIN, parseGeocodeBody, type GeocodeQuery } from './geocode-core.ts';
import { createSimGeocodeCache } from './sim-geocode-cache.ts';
import { routeSimWithCache, type RpcCall } from './sim-route-cache-flow.ts';
import { OSRM_ORIGIN, parseRouteBody, routePairsWithFallback, type RoutePair } from './travel-route-core.ts';
import { chosenForRung, poolPairs, routeRequestBody, type PrewarmAddress, type PrewarmPoint } from './sim-prewarm-core.ts';
import { geocodeBatch, PREWARM_GEOCODE_BATCH, routeSlice, type PrewarmStepDeps } from './sim-prewarm-steps.ts';

/*
 * The pre-warmer must leave in the shared cache exactly what the browser's own
 * on-demand calls would have left there: the same label, the same keys, the same
 * figures. Each test below runs the edge function's composition (copied from
 * travel-route/index.ts and geocode-address/index.ts, through their own body
 * parsers) beside the warmer's step, against one fake geocoder, one fake OSRM and
 * an in-memory twin of the four cache RPCs, and compares what reached the RPCs.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - routeSlice with fallbackBaseUrl OSRM_ORIGIN       -> "never asks ridy's gateway"
 *   - routeSlice with concurrency 4                     -> "one request at a time"
 *   - routeSlice not awaiting afterResponse             -> "warms the same legs" (nothing stored)
 *   - geocodeBatch with ids counted across batches      -> still identical (ids are not hashed), kept order checked
 *   - geocodeBatch keeping a moved answer               -> "keeps what the browser keeps"
 *   - either step asking a service with the cache off   -> "asks nothing while the cache is off"
 */

type Pt = { lat: number; lon: number };
const VERSION = '2026-12-01T00:00:00Z';
const SIM = 'http://osrm-sim:5000';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// -- A made-up city ------------------------------------------------------------

/** Synthetic addresses only: the repository is public. */
function city(n: number): PrewarmAddress[] {
  return Array.from({ length: n }, (_, i) => ({
    label: `${i % 2 === 0 ? 'Teststraße' : 'Testweg'} ${1 + i}, ${10000 + (i % 7)} Teststadt, Deutschland`,
    lat: Number((51 + ((i * 37) % 101) / 1000).toFixed(6)),
    lon: Number((7 + ((i * 53) % 97) / 1000).toFixed(6)),
  }));
}

// -- A fake geocoder gateway ---------------------------------------------------

const STATUS_OK = { status: 0, message: 'OK', data_updated: '2026-08-21T17:21:05+00:00', software_version: '4.4.1-0' };

/** Places a house where the label says, a little off it; every seventh number is unknown, every eleventh is far away. */
function geocoder(addresses: readonly PrewarmAddress[]) {
  const byStreet = new Map(addresses.map((a) => [a.label.split(',')[0], a]));
  const urls: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const path = url.slice(GEOCODER_ORIGIN.length);
    if (path.startsWith('/status')) return json(200, STATUS_OK);
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const params = new URL(path, 'http://gateway').searchParams;
      const [number, ...road] = (params.get('street') ?? '').split(' ');
      const address = byStreet.get(`${road.join(' ')} ${number}`);
      const n = Number(number);
      if (!address || n % 7 === 0) return json(200, []);
      const lat = address.lat + (n % 11 === 0 ? 0.01 : 0.00002);
      return json(200, [{
        place_id: n, osm_type: 'node', osm_id: 1000 + n, lat: String(lat), lon: String(address.lon),
        category: 'place', type: 'house', place_rank: 30, importance: 0.000001,
        address: { house_number: number, road: road.join(' '), postcode: params.get('postalcode'), city: params.get('city'), country_code: 'de' },
      }]);
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  return { fetchFn, urls, mostInFlight: () => mostInFlight };
}

// -- A fake OSRM -----------------------------------------------------------------

const drive = (from: Pt, to: Pt) => {
  const span = Math.abs(from.lat - to.lat) + Math.abs(from.lon - to.lon);
  return { duration: Math.round(span * 7_654_321) / 100, distance: Math.round(span * 98_765_432) / 1000 };
};
const snap = (p: Pt) => Math.round(((p.lat * 1000 + p.lon * 100) % 37) * 10) / 10;
const coordsOf = (url: string): Pt[] =>
  url.split('/driving/')[1].split('?')[0].split(';').map((text) => {
    const [lon, lat] = text.split(',').map(Number);
    return { lat, lon };
  });

/** Answers /table (the probe included) and /route from `drive`; `unreachable` destinations get no route. */
function osrm(unreachable: (to: Pt) => boolean = () => false) {
  const urls: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1));
      const [first, ...rest] = coordsOf(url);
      if (url.includes('/table/v1/')) {
        return json(200, {
          code: 'Ok',
          durations: [rest.map((d) => (unreachable(d) && !url.startsWith(OSRM_ORIGIN) ? null : drive(first, d).duration))],
          distances: [rest.map((d) => (unreachable(d) && !url.startsWith(OSRM_ORIGIN) ? null : drive(first, d).distance))],
          sources: [{ distance: snap(first), name: 'Teststrasse', location: [first.lon, first.lat] }],
          destinations: rest.map((d) => ({ distance: snap(d), name: 'Testweg', location: [d.lon, d.lat] })),
          data_version: VERSION,
        });
      }
      const to = rest[0];
      return json(200, {
        code: 'Ok',
        routes: [{ duration: drive(first, to).duration, distance: drive(first, to).distance, weight: 1, weight_name: 'routability', legs: [] }],
        waypoints: [
          { distance: snap(first), name: 'Teststrasse', location: [first.lon, first.lat] },
          { distance: snap(to), name: 'Testweg', location: [to.lon, to.lat] },
        ],
        data_version: VERSION,
      });
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  return { fetchFn, urls, mostInFlight: () => mostInFlight };
}

// -- An in-memory twin of the four cache RPCs -------------------------------------

function memoryCache() {
  const legs = new Map<string, number[]>();
  const answers = new Map<string, Record<string, unknown>>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rpc: RpcCall = async (name, args) => {
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
    const label = String(args.p_label);
    if (name === 'sim_route_legs_lookup') {
      const hits = (args.p_keys as number[][]).flatMap((key, i) => {
        const found = legs.get(`${label}|${key.join(',')}`);
        return found ? [[i, ...found]] : [];
      });
      return { data: { ok: true, hits }, error: null };
    }
    if (name === 'sim_route_legs_store') {
      let stored = 0;
      for (const leg of args.p_legs as number[][]) {
        const key = `${label}|${leg.slice(0, 4).join(',')}`;
        if (!legs.has(key)) stored += 1;
        legs.set(key, leg.slice(4));
      }
      return { data: { ok: true, stored, differing: 0 }, error: null };
    }
    if (name === 'sim_geocode_lookup') {
      const hits = (args.p_hashes as string[]).flatMap((hash, i) => {
        const found = answers.get(`${label}|${hash}`);
        return found ? [{ i, ...found }] : [];
      });
      return { data: { ok: true, hits }, error: null };
    }
    if (name === 'sim_geocode_store') {
      let stored = 0;
      for (const { h, ...answer } of args.p_answers as Record<string, unknown>[]) {
        if (!answers.has(`${label}|${h}`)) stored += 1;
        answers.set(`${label}|${h}`, answer);
      }
      return { data: { ok: true, stored, differing: 0 }, error: null };
    }
    return { data: null, error: { message: `unknown ${name}` } };
  };
  const named = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args);
  return { rpc, calls, named, legs, answers };
}

const quiet = () => undefined;
const deps = (over: Partial<PrewarmStepDeps>): PrewarmStepDeps => ({
  fetchFn: (async () => { throw new Error('no fetch expected'); }) as typeof fetch,
  rpc: null,
  simOrigin: SIM,
  geocoderOrigin: GEOCODER_ORIGIN,
  now: () => Date.now(),
  log: quiet,
  ...over,
});

// -- The on-demand compositions, as the two edge functions run them ---------------

/** travel-route/index.ts on the sim lane, from the body the browser sends; the store awaited. */
async function onDemandRoute(body: string, fetchFn: typeof fetch, rpc: RpcCall) {
  const parsed = parseRouteBody(body, { simEnabled: true });
  if (!parsed.ok) throw new Error(parsed.problem);
  const route = (pairs: readonly RoutePair[]) => routePairsWithFallback(pairs, {
    fetchFn, baseUrl: SIM, fallbackBaseUrl: OSRM_ORIGIN, primary: 'table',
    timeoutMs: 3_000, concurrency: 4, deadlineMs: 25_000, now: () => Date.now(),
  });
  const outcome = await routeSimWithCache(parsed.pairs, route, { fetchFn, simOrigin: SIM, rpc, log: quiet });
  if (outcome.afterResponse) await outcome.afterResponse();
  return outcome;
}

/** geocode-address/index.ts on the sim lane: one browser batch of at most fifty, ids counted within it. */
async function onDemandGeocode(batch: readonly PrewarmAddress[], fetchFn: typeof fetch, rpc: RpcCall) {
  const parsed = parseGeocodeBody(JSON.stringify({ addresses: batch.map((a, n) => ({ id: String(n), text: a.label })), lane: 'sim' }));
  if (!parsed.ok) throw new Error(parsed.problem);
  const pending: Promise<unknown>[] = [];
  const cache = createSimGeocodeCache(rpc, quiet, (task) => { pending.push(task); return true; });
  const outcome = await geocodeAddresses(parsed.queries as GeocodeQuery[], {
    fetchFn, baseUrl: GEOCODER_ORIGIN, timeoutMs: 8_000, concurrency: 2, deadlineMs: 35_000,
    now: () => Date.now(), maxConsecutiveFailures: 3, cache,
  });
  await Promise.all(pending);
  return outcome;
}

const sortedLegs = (stores: Record<string, unknown>[]) =>
  stores.flatMap((s) => s.p_legs as number[][]).map((leg) => JSON.stringify(leg)).sort();
const sortedAnswers = (stores: Record<string, unknown>[]) =>
  stores.flatMap((s) => s.p_answers as Record<string, unknown>[]).map((a) => JSON.stringify(a)).sort();
const labels = (stores: Record<string, unknown>[]) => Array.from(new Set(stores.map((s) => s.p_label)));

/** The points the browser would route for one rung, from kept addresses grouped by chunk. */
const keptChunks = (points: readonly PrewarmPoint[], size: number) =>
  Array.from({ length: Math.ceil(points.length / size) }, (_, i) => points.slice(i * size, (i + 1) * size));

// -- Routes ---------------------------------------------------------------------

describe('routeSlice warms what travel-route stores', () => {
  const points = city(90).map(({ lat, lon }) => ({ lat, lon }));
  const chunks = keptChunks(points, 30);
  const input = { keptByChunk: chunks, want: 60, fromSource: 0, sourceCount: 40 };

  it('stores the same label and the same legs as the on-demand call for those pairs', async () => {
    const chosen = chosenForRung(chunks, 60).chosen;
    const pairs = poolPairs(chosen, 0, 40).pairs;
    const browser = memoryCache();
    await onDemandRoute(routeRequestBody(pairs), osrm().fetchFn, browser.rpc);
    const warmer = memoryCache();
    const step = await routeSlice(input, deps({ fetchFn: osrm().fetchFn, rpc: warmer.rpc }));

    const expected = browser.named('sim_route_legs_store');
    const actual = warmer.named('sim_route_legs_store');
    expect(expected.length).toBeGreaterThan(0);
    expect(labels(actual)).toEqual(labels(expected));
    expect(sortedLegs(actual)).toEqual(sortedLegs(expected));
    expect(warmer.named('sim_route_legs_lookup').map((l) => l.p_keys)).toEqual(browser.named('sim_route_legs_lookup').map((l) => l.p_keys));
    expect(step).toMatchObject({ ok: true, pairs: pairs.length, cached: 0, stored: pairs.length, unavailable: 0 });
  });

  it('a warmed leg answers the next on-demand call from the cache, with the figures a fresh call gives', async () => {
    const pairs = poolPairs(chosenForRung(chunks, 60).chosen, 0, 40).pairs;
    const fresh = await onDemandRoute(routeRequestBody(pairs), osrm().fetchFn, memoryCache().rpc);
    const shared = memoryCache();
    await routeSlice(input, deps({ fetchFn: osrm().fetchFn, rpc: shared.rpc }));
    const world = osrm();
    const afterWarm = await onDemandRoute(routeRequestBody(pairs), world.fetchFn, shared.rpc);

    expect(afterWarm.cached).toBe(pairs.length);
    expect(afterWarm.results).toEqual(fresh.results);
    expect(world.urls.filter((u) => !u.includes('sources=0&destinations=1&'))).toHaveLength(1); // the probe alone
  });

  it('a second warm of the same slice routes nothing new', async () => {
    const shared = memoryCache();
    await routeSlice(input, deps({ fetchFn: osrm().fetchFn, rpc: shared.rpc }));
    const again = await routeSlice(input, deps({ fetchFn: osrm().fetchFn, rpc: shared.rpc }));
    expect(again).toMatchObject({ ok: true, stored: 0 });
    expect(again.ok && again.cached).toBe(again.ok && again.pairs);
  });

  it("never asks ridy's gateway, and never stores a leg the sim lane could not answer", async () => {
    const far = points[5];
    const world = osrm((to) => to.lat === far.lat && to.lon === far.lon);
    const warmer = memoryCache();
    const step = await routeSlice(input, deps({ fetchFn: world.fetchFn, rpc: warmer.rpc }));

    expect(world.urls.some((u) => u.startsWith(OSRM_ORIGIN))).toBe(false);
    expect(step.ok && step.unavailable).toBeGreaterThan(0);
    const toFar = (leg: number[]) => leg[2] === Math.round(far.lon * 1e6) && leg[3] === Math.round(far.lat * 1e6);
    expect(warmer.named('sim_route_legs_store').flatMap((s) => s.p_legs as number[][]).some(toFar)).toBe(false);
  });

  it('asks one request at a time', async () => {
    const world = osrm();
    await routeSlice(input, deps({ fetchFn: world.fetchFn, rpc: memoryCache().rpc }));
    expect(world.urls.length).toBeGreaterThan(2);
    expect(world.mostInFlight()).toBe(1);
  });

  it('walks the sources in slices and says where the next one starts', async () => {
    const first = await routeSlice({ ...input, sourceCount: 25 }, deps({ fetchFn: osrm().fetchFn, rpc: memoryCache().rpc }));
    expect(first).toMatchObject({ ok: true, sourcesTotal: 60, nextSource: 25, chosen: 60, full: false });
    const last = await routeSlice({ ...input, fromSource: 50, sourceCount: 25 }, deps({ fetchFn: osrm().fetchFn, rpc: memoryCache().rpc }));
    expect(last).toMatchObject({ ok: true, nextSource: null });
  });

  it('asks nothing while the cache or the sim lane is off', async () => {
    expect(await routeSlice(input, deps({ rpc: null }))).toEqual({ ok: false, reason: 'cache_off' });
    expect(await routeSlice(input, deps({ rpc: memoryCache().rpc, simOrigin: '' }))).toEqual({ ok: false, reason: 'sim_lane_off' });
  });

  it('refuses a slice larger than one cached call', async () => {
    expect(await routeSlice({ ...input, sourceCount: 41 }, deps({ rpc: memoryCache().rpc }))).toEqual({ ok: false, reason: 'too_many' });
  });
});

// -- Addresses --------------------------------------------------------------------

describe('geocodeBatch warms what geocode-address stores', () => {
  const pool = city(50);

  it('stores the same label and the same answers as the browser batch', async () => {
    const browser = memoryCache();
    await onDemandGeocode(pool, geocoder(pool).fetchFn, browser.rpc);
    const warmer = memoryCache();
    await geocodeBatch(pool, deps({ fetchFn: geocoder(pool).fetchFn, rpc: warmer.rpc }));

    const expected = browser.named('sim_geocode_store');
    const actual = warmer.named('sim_geocode_store');
    expect(expected.length).toBeGreaterThan(0);
    expect(labels(actual)).toEqual(labels(expected));
    expect(sortedAnswers(actual)).toEqual(sortedAnswers(expected));
    expect(warmer.named('sim_geocode_lookup').map((l) => l.p_hashes)).toEqual(browser.named('sim_geocode_lookup').map((l) => l.p_hashes));
  });

  it('a warmed answer comes back from the cache with what a fresh call answers', async () => {
    const fresh = await onDemandGeocode(pool, geocoder(pool).fetchFn, memoryCache().rpc);
    const shared = memoryCache();
    await geocodeBatch(pool, deps({ fetchFn: geocoder(pool).fetchFn, rpc: shared.rpc }));
    const gw = geocoder(pool);
    const afterWarm = await onDemandGeocode(pool, gw.fetchFn, shared.rpc);

    expect(afterWarm.results).toEqual(fresh.results);
    expect(gw.urls.filter((u) => u.includes('/search'))).toHaveLength(0);
  });

  it('keeps what the browser keeps, in order, at the geocoder point', async () => {
    const step = await geocodeBatch(pool, deps({ fetchFn: geocoder(pool).fetchFn, rpc: memoryCache().rpc }));
    if (!step.ok) throw new Error(step.reason);
    const number = (a: PrewarmAddress) => Number(a.label.split(',')[0].split(' ')[1]);
    const expected = pool.filter((a) => number(a) % 7 !== 0 && number(a) % 11 !== 0);
    expect(step.kept.map((a) => a.label)).toEqual(expected.map((a) => a.label));
    expect(step.kept[0].lat).toBeCloseTo(expected[0].lat + 0.00002, 9);
    expect(step.dropped).toBe(pool.length - expected.length);
  });

  it('asks one search at a time', async () => {
    const gw = geocoder(pool);
    await geocodeBatch(pool, deps({ fetchFn: gw.fetchFn, rpc: memoryCache().rpc }));
    expect(gw.mostInFlight()).toBe(1);
  });

  it('reports a geocoder that is down, keeps nothing and stores nothing', async () => {
    const warmer = memoryCache();
    const down = (async () => json(502, { message: 'down' })) as typeof fetch;
    const step = await geocodeBatch(pool, deps({ fetchFn: down, rpc: warmer.rpc }));
    expect(step).toMatchObject({ ok: false, reason: 'geocoder_failed' });
    expect(warmer.named('sim_geocode_store')).toEqual([]);
  });

  it('asks nothing while the cache is off, and takes at most one browser batch', async () => {
    expect(await geocodeBatch(pool, deps({ rpc: null }))).toEqual({ ok: false, reason: 'cache_off' });
    expect(PREWARM_GEOCODE_BATCH).toBe(50);
    expect(await geocodeBatch(city(51), deps({ rpc: memoryCache().rpc }))).toEqual({ ok: false, reason: 'too_many' });
  });
});
