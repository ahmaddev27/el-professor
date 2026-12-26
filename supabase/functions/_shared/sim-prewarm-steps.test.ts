import { describe, expect, it } from 'vitest';
import { geocodeAddresses, GEOCODER_ORIGIN, parseGeocodeBody, type GeocodeQuery } from './geocode-core.ts';
import { createSimGeocodeCache } from './sim-geocode-cache.ts';
import type { RpcCall } from './sim-route-cache-flow.ts';
import { geocodeBatch, PREWARM_GEOCODE_BATCH, type PrewarmStepDeps } from './sim-prewarm-steps.ts';

/*
 * The pre-warmer must leave in the shared cache exactly what the browser's own on-demand
 * calls would have left there: the same label, the same keys, the same answers. Each test
 * below runs geocode-address's composition (copied from geocode-address/index.ts, through
 * its own body parser) beside the warmer's step, against one fake geocoder and an
 * in-memory twin of the two geocode cache RPCs, and compares what reached the RPCs.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - geocodeBatch trimming each label                 -> "stores the same label and the same answers"
 *   - geocodeBatch with concurrency 4                  -> "asks one search at a time"
 *   - geocodeBatch not awaiting the stores             -> "answers counts only" (stored 0, not 50)
 *   - geocodeBatch ignoring an infrastructure answer   -> "fails the batch when the gateway is over its budget"
 *   - geocodeBatch ignoring a failed store             -> "says so when the cache would not keep an answer"
 *   - geocodeBatch asking while the cache is off       -> "asks nothing while the cache is off"
 */

type Address = { label: string; lat: number; lon: number };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Synthetic addresses only: the repository is public. */
function city(n: number): Address[] {
  return Array.from({ length: n }, (_, i) => ({
    label: `${i % 2 === 0 ? 'Teststraße' : 'Testweg'} ${1 + i}, ${10000 + (i % 7)} Teststadt, Deutschland`,
    lat: Number((51 + ((i * 37) % 101) / 1000).toFixed(6)),
    lon: Number((7 + ((i * 53) % 97) / 1000).toFixed(6)),
  }));
}
const labelsOf = (addresses: readonly Address[]) => addresses.map((a) => a.label);
const houseNumber = (a: Address) => Number(a.label.split(',')[0].split(' ')[1]);

// -- A fake geocoder gateway ---------------------------------------------------

const STATUS_OK = { status: 0, message: 'OK', data_updated: '2026-08-21T17:21:05+00:00', software_version: '4.4.1-0' };

/** Places a house where the label says, a little off it; every seventh number is unknown, every eleventh is far away. */
function geocoder(addresses: readonly Address[], over: { status?: number } = {}) {
  const byStreet = new Map(addresses.map((a) => [a.label.split(',')[0], a]));
  const urls: string[] = [];
  let inFlight = 0;
  let mostInFlight = 0;
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const path = url.slice(GEOCODER_ORIGIN.length);
    if (path.startsWith('/status')) return json(200, STATUS_OK);
    if (over.status) return json(over.status, { message: 'refused' });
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
  return { fetchFn, urls, searches: () => urls.filter((u) => u.includes('/search')).length, mostInFlight: () => mostInFlight };
}

// -- An in-memory twin of the two geocode cache RPCs -----------------------------

function memoryCache(over: { storeFails?: boolean } = {}) {
  const answers = new Map<string, Record<string, unknown>>();
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rpc: RpcCall = async (name, args) => {
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) });
    const label = String(args.p_label);
    if (name === 'sim_geocode_lookup') {
      const hits = (args.p_hashes as string[]).flatMap((hash, i) => {
        const found = answers.get(`${label}|${hash}`);
        return found ? [{ i, ...found }] : [];
      });
      return { data: { ok: true, hits }, error: null };
    }
    if (name === 'sim_geocode_store') {
      // A store answers later, as over the network: a step that does not wait for it counts nothing.
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (over.storeFails) return { data: null, error: { message: 'store refused' } };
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
  return { rpc, calls, named, answers };
}

const quiet = () => undefined;
const deps = (over: Partial<PrewarmStepDeps>): PrewarmStepDeps => ({
  fetchFn: (async () => { throw new Error('no fetch expected'); }) as typeof fetch,
  rpc: null,
  geocoderOrigin: GEOCODER_ORIGIN,
  now: () => Date.now(),
  log: quiet,
  ...over,
});

/** geocode-address/index.ts on the sim lane: one browser batch of at most fifty, ids counted within it. */
async function onDemandGeocode(labels: readonly string[], fetchFn: typeof fetch, rpc: RpcCall) {
  const parsed = parseGeocodeBody(JSON.stringify({ addresses: labels.map((text, n) => ({ id: String(n), text })), lane: 'sim' }));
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

const sortedAnswers = (stores: Record<string, unknown>[]) =>
  stores.flatMap((s) => s.p_answers as Record<string, unknown>[]).map((a) => JSON.stringify(a)).sort();
const cacheLabels = (stores: Record<string, unknown>[]) => Array.from(new Set(stores.map((s) => s.p_label)));

describe('geocodeBatch warms what geocode-address stores', () => {
  const pool = city(50);
  const labels = labelsOf(pool);

  it('stores the same label and the same answers as the browser batch', async () => {
    const browser = memoryCache();
    await onDemandGeocode(labels, geocoder(pool).fetchFn, browser.rpc);
    const warmer = memoryCache();
    await geocodeBatch(labels, deps({ fetchFn: geocoder(pool).fetchFn, rpc: warmer.rpc }));

    const expected = browser.named('sim_geocode_store');
    const actual = warmer.named('sim_geocode_store');
    expect(expected.length).toBeGreaterThan(0);
    expect(cacheLabels(actual)).toEqual(cacheLabels(expected));
    expect(sortedAnswers(actual)).toEqual(sortedAnswers(expected));
    expect(warmer.named('sim_geocode_lookup').map((l) => l.p_hashes)).toEqual(browser.named('sim_geocode_lookup').map((l) => l.p_hashes));
  });

  it('a warmed answer comes back from the cache with what a fresh call answers, and asks the geocoder nothing', async () => {
    const fresh = await onDemandGeocode(labels, geocoder(pool).fetchFn, memoryCache().rpc);
    const shared = memoryCache();
    await geocodeBatch(labels, deps({ fetchFn: geocoder(pool).fetchFn, rpc: shared.rpc }));
    const gw = geocoder(pool);
    const afterWarm = await onDemandGeocode(labels, gw.fetchFn, shared.rpc);

    expect(afterWarm.results).toEqual(fresh.results);
    expect(gw.searches()).toBe(0);
  });

  it('answers counts only', async () => {
    const step = await geocodeBatch(labels, deps({ fetchFn: geocoder(pool).fetchFn, rpc: memoryCache().rpc }));
    const unknown = pool.filter((a) => houseNumber(a) % 7 === 0).length;
    expect(step).toEqual({ ok: true, asked: 50, cached: 0, located: 50 - unknown, unlocated: unknown, stored: 50 });
  });

  it('a batch already warmed is answered from the cache, and stores nothing new', async () => {
    const shared = memoryCache();
    await geocodeBatch(labels, deps({ fetchFn: geocoder(pool).fetchFn, rpc: shared.rpc }));
    const gw = geocoder(pool);
    const again = await geocodeBatch(labels, deps({ fetchFn: gw.fetchFn, rpc: shared.rpc }));
    expect(again).toMatchObject({ ok: true, asked: 50, cached: 50, stored: 0 });
    expect(gw.searches()).toBe(0);
  });

  it('asks one search at a time', async () => {
    const gw = geocoder(pool);
    await geocodeBatch(labels, deps({ fetchFn: gw.fetchFn, rpc: memoryCache().rpc }));
    expect(gw.searches()).toBeGreaterThan(2);
    expect(gw.mostInFlight()).toBe(1);
  });

  it('fails the batch when the geocoder is down, and stores nothing', async () => {
    const warmer = memoryCache();
    const down = (async () => json(502, { message: 'down' })) as typeof fetch;
    expect(await geocodeBatch(labels, deps({ fetchFn: down, rpc: warmer.rpc }))).toEqual({ ok: false, reason: 'geocoder_failed' });
    expect(warmer.named('sim_geocode_store')).toEqual([]);
  });

  it('fails the batch when the gateway is over its budget, so the run gives way and asks again later', async () => {
    const warmer = memoryCache();
    const busy = geocoder(pool, { status: 429 });
    expect(await geocodeBatch(labels, deps({ fetchFn: busy.fetchFn, rpc: warmer.rpc }))).toEqual({ ok: false, reason: 'geocoder_failed' });
    expect(warmer.named('sim_geocode_store')).toEqual([]);
  });

  it('says so when the cache would not keep an answer', async () => {
    const step = await geocodeBatch(labels, deps({ fetchFn: geocoder(pool).fetchFn, rpc: memoryCache({ storeFails: true }).rpc }));
    expect(step).toEqual({ ok: false, reason: 'store_failed' });
  });

  it('asks nothing while the cache is off, and takes at most one browser batch', async () => {
    expect(await geocodeBatch(labels, deps({ rpc: null }))).toEqual({ ok: false, reason: 'cache_off' });
    expect(PREWARM_GEOCODE_BATCH).toBe(50);
    expect(await geocodeBatch(labelsOf(city(51)), deps({ rpc: memoryCache().rpc }))).toEqual({ ok: false, reason: 'too_many' });
  });
});
