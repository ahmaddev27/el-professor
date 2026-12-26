/**
 * The simulator cache pre-warmer's two steps: verify a batch of a city's addresses, and
 * route one slice of a routed set's pool-to-pool pairs. Each step is the on-demand edge
 * call it warms for (geocode-address, travel-route on the sim lane), composed from the
 * same functions in the same way, so what lands in the shared cache is byte for byte what
 * a simulator run would have stored. Only the pace differs: one request at a time, every
 * store awaited before the step answers, and never ridy's gateway.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-steps.test.ts).
 */
import { geocodeAddresses, MAX_ADDRESSES_PER_CALL, parseGeocodeBody } from './geocode-core.ts';
import { createSimGeocodeCache } from './sim-geocode-cache.ts';
import { parseStoreAnswer } from './sim-route-cache-core.ts';
import { routeSimWithCache, type RpcCall } from './sim-route-cache-flow.ts';
import { parseRouteBody, routePairsWithFallback, type FallbackOutcome, type RoutePair } from './travel-route-core.ts';
import { PREWARM_MAX_POOL_ADDRESSES, readElementStream } from './sim-prewarm-stream.ts';
import {
  chosenForRung,
  judge,
  nominatimSearchUrl,
  orderCandidates,
  overpassUrl,
  parseCityBox,
  addressOfElement,
  poolPairs,
  PREWARM_MAX_ROUTE_SOURCES,
  PREWARM_MIN_POOL,
  routeRequestBody,
  type PrewarmAddress,
  type PrewarmPoint,
} from './sim-prewarm-core.ts';

/** One geocode step is one browser batch: the most the function takes in a call. */
export const PREWARM_GEOCODE_BATCH = MAX_ADDRESSES_PER_CALL;

/** The function's own limits for one request; only the concurrency is the pre-warmer's. */
const ROUTE_TIMEOUT_MS = 3_000;
const ROUTE_DEADLINE_MS = 25_000;
const GEOCODE_TIMEOUT_MS = 8_000;
const GEOCODE_DEADLINE_MS = 35_000;
const GEOCODE_MAX_CONSECUTIVE_FAILURES = 3;
/** One request at a time: the box is shared, and a warm-up has no one waiting on it. */
const PREWARM_CONCURRENCY = 1;

export interface PrewarmStepDeps {
  readonly fetchFn: typeof fetch;
  /** The service-role call to the cache RPCs; null when the cache is not configured. */
  readonly rpc: RpcCall | null;
  /** OSRM_SIM_ORIGIN; empty when the sim lane is off. */
  readonly simOrigin: string;
  readonly geocoderOrigin: string;
  readonly now: () => number;
  readonly log: (entry: Record<string, unknown>) => void;
}

export type PrewarmRefusal = 'cache_off' | 'sim_lane_off' | 'too_many' | 'sim_unavailable' | 'store_failed' | 'geocoder_failed';

export type RouteSliceAnswer =
  | {
      readonly ok: true;
      /** Pool-to-pool pairs in this slice. */
      readonly pairs: number;
      /** Answered from the cache, not asked. */
      readonly cached: number;
      /** New legs the store kept. */
      readonly stored: number;
      /** Pairs osrm-sim could not route; never stored. */
      readonly unavailable: number;
      /** Sources in the routed set. */
      readonly sourcesTotal: number;
      /** Where the next slice starts; null after the last. */
      readonly nextSource: number | null;
      /** Points in the routed set. */
      readonly chosen: number;
      /** The routed set took every verified chunk. */
      readonly full: boolean;
    }
  | { readonly ok: false; readonly reason: PrewarmRefusal };

export interface RouteSliceInput {
  /** The kept addresses of each verified chunk, in the browser's order. */
  readonly keptByChunk: readonly (readonly PrewarmPoint[])[];
  /** The rung: how many routed points the browser asks for. */
  readonly want: number;
  readonly fromSource: number;
  readonly sourceCount: number;
}

/** Every pair answered unavailable, without asking: what a step routes when its leg could not be stored. */
function notAsked(pairs: readonly RoutePair[]): FallbackOutcome {
  return {
    results: pairs.map((p) => ({ id: p.id, kind: 'unavailable' as const, reason: 'unreachable' as const })),
    dataVersion: null,
    fallbackAsked: 0,
    primaryDataVersion: null,
    fallbackAnsweredIds: new Set(),
  };
}

/**
 * Routes one slice of the routed set's pool-to-pool pairs on the sim lane and stores the
 * legs. The pairs travel through the browser's body and the function's parser, so they
 * are the points a simulator run sends. When osrm-sim's data_version cannot be read the
 * cache cannot key a leg, and the slice is refused without routing anything.
 */
export async function routeSlice(input: RouteSliceInput, deps: PrewarmStepDeps): Promise<RouteSliceAnswer> {
  const rpc = deps.rpc;
  if (rpc === null) return { ok: false, reason: 'cache_off' };
  if (deps.simOrigin === '') return { ok: false, reason: 'sim_lane_off' };
  if (input.sourceCount > PREWARM_MAX_ROUTE_SOURCES || input.sourceCount < 1) return { ok: false, reason: 'too_many' };

  const { chosen, full } = chosenForRung(input.keptByChunk, input.want);
  const { pairs, sourcesTotal } = poolPairs(chosen, input.fromSource, input.sourceCount);
  const end = input.fromSource + input.sourceCount;
  const nextSource = end < sourcesTotal ? end : null;
  const answer = (cached: number, stored: number, unavailable: number): RouteSliceAnswer => ({
    ok: true, pairs: pairs.length, cached, stored, unavailable, sourcesTotal, nextSource, chosen: chosen.length, full,
  });
  if (pairs.length === 0) return answer(0, 0, 0);

  const parsed = parseRouteBody(routeRequestBody(pairs), { simEnabled: true });
  if (!parsed.ok) return { ok: false, reason: 'too_many' };

  let lookedUp = false;
  let stored = 0;
  let storeFailed = false;
  const watched: RpcCall = async (name, args, timeoutMs) => {
    if (name === 'sim_route_legs_lookup') lookedUp = true;
    const reply = await rpc(name, args, timeoutMs);
    if (name === 'sim_route_legs_store') {
      const receipt = reply.error ? null : parseStoreAnswer(reply.data);
      if (receipt === null) storeFailed = true;
      else stored += receipt.stored;
    }
    return reply;
  };
  const route = (missing: readonly RoutePair[]) => (lookedUp
    ? routePairsWithFallback(missing, {
      fetchFn: deps.fetchFn, baseUrl: deps.simOrigin, primary: 'table',
      timeoutMs: ROUTE_TIMEOUT_MS, concurrency: PREWARM_CONCURRENCY, deadlineMs: ROUTE_DEADLINE_MS, now: deps.now,
    })
    : Promise.resolve(notAsked(missing)));

  const outcome = await routeSimWithCache(parsed.pairs, route, { fetchFn: deps.fetchFn, simOrigin: deps.simOrigin, rpc: watched, log: deps.log });
  if (!lookedUp) return { ok: false, reason: 'sim_unavailable' };
  if (outcome.afterResponse) await outcome.afterResponse();
  if (storeFailed) return { ok: false, reason: 'store_failed' };
  const unavailable = outcome.results.filter((r) => r.kind !== 'route').length;
  return answer(outcome.cached, stored, unavailable);
}

export type GeocodeBatchAnswer =
  | { readonly ok: true; readonly kept: PrewarmAddress[]; readonly dropped: number }
  | { readonly ok: false; readonly reason: PrewarmRefusal };

/**
 * Verifies one batch of a city's addresses as the browser does: the body it sends, the
 * function's parser and geocoder call, the browser's verdict on each answer. The kept
 * addresses come back in order at the geocoder's point; a failure of the service stops
 * the city, and only the answers the cache accepts were stored.
 */
export async function geocodeBatch(addresses: readonly PrewarmAddress[], deps: PrewarmStepDeps): Promise<GeocodeBatchAnswer> {
  const rpc = deps.rpc;
  if (rpc === null) return { ok: false, reason: 'cache_off' };
  if (addresses.length > PREWARM_GEOCODE_BATCH) return { ok: false, reason: 'too_many' };
  if (addresses.length === 0) return { ok: true, kept: [], dropped: 0 };

  const body = JSON.stringify({ addresses: addresses.map((a, n) => ({ id: String(n), text: a.label })), lane: 'sim' });
  const parsed = parseGeocodeBody(body);
  if (!parsed.ok) return { ok: false, reason: 'too_many' };

  let storeFailed = false;
  const watched: RpcCall = async (name, args, timeoutMs) => {
    const reply = await rpc(name, args, timeoutMs);
    if (name === 'sim_geocode_store' && (reply.error || parseStoreAnswer(reply.data) === null)) storeFailed = true;
    return reply;
  };
  const pending: Promise<unknown>[] = [];
  const cache = createSimGeocodeCache(watched, deps.log, (task) => { pending.push(task); return true; });
  const outcome = await geocodeAddresses(parsed.queries, {
    fetchFn: deps.fetchFn, baseUrl: deps.geocoderOrigin, timeoutMs: GEOCODE_TIMEOUT_MS,
    concurrency: PREWARM_CONCURRENCY, deadlineMs: GEOCODE_DEADLINE_MS, now: deps.now,
    maxConsecutiveFailures: GEOCODE_MAX_CONSECUTIVE_FAILURES, cache,
  });
  await Promise.all(pending);

  const byId = new Map(outcome.results.map((r) => [r.id, r]));
  const kept: PrewarmAddress[] = [];
  let dropped = 0;
  for (const [n, address] of addresses.entries()) {
    const verdict = judge(address, byId.get(String(n)));
    if ('failure' in verdict) return { ok: false, reason: 'geocoder_failed' };
    if ('kept' in verdict) kept.push(verdict.kept);
    else dropped += 1;
  }
  if (storeFailed) return { ok: false, reason: 'store_failed' };
  return { ok: true, kept, dropped };
}

// -- The city's pool -----------------------------------------------------------

/**
 * How the pre-warmer names itself to the two public services it asks (Nominatim's usage
 * policy wants a name). Generic on purpose: no address, no company, no person.
 */
export const PREWARM_USER_AGENT = 'el-professor-simulator-prewarm';
const NOMINATIM_TIMEOUT_MS = 15_000;
/**
 * The query keeps the browser's own `[timeout:120]`, so it is byte for byte the browser's;
 * the step gives up sooner, inside the worker's 60 s, and the city waits for the next run.
 */
const OVERPASS_TIMEOUT_MS = 40_000;

export type PoolStepAnswer =
  | { readonly ok: true; readonly pool: PrewarmAddress[]; readonly found: number }
  | { readonly ok: false; readonly reason: 'city_not_found' | 'pool_unavailable' | 'pool_too_large' }
  | { readonly ok: false; readonly reason: 'too_few_addresses'; readonly found: number };

/** The JSON a public service answered, or undefined when it did not answer usably. */
async function publicJson(fetchFn: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      headers: { 'User-Agent': PREWARM_USER_AGENT, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The addressed places of the city's Overpass answer, read as a stream (deduped by label,
 * first one wins, as `parseOverpassElements`), never the body in one piece. `undefined`
 * when the service did not answer usably; `'too_large'` past OVERPASS_MAX_BYTES or PREWARM_MAX_POOL_ADDRESSES distinct addresses.
 */
async function overpassAddresses(fetchFn: typeof fetch, url: string, city: string): Promise<PrewarmAddress[] | 'too_large' | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, {
      headers: { 'User-Agent': PREWARM_USER_AGENT, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) return undefined;
    const seen = new Map<string, PrewarmAddress>();
    const read = await readElementStream(response.body, (element) => {
      const address = addressOfElement(element, city);
      if (address !== null && !seen.has(address.label)) seen.set(address.label, address);
      return seen.size > PREWARM_MAX_POOL_ADDRESSES;
    });
    if (read.tooLarge) return 'too_large';
    return read.complete && read.remark === undefined ? [...seen.values()] : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One city's address pool, as the browser builds it (one Nominatim search for the box, one
 * Overpass query for every addressed place in it) and in the order the browser verifies it,
 * so every label the pre-warmer hashes is one a simulator run hashes. Never throws: a
 * service that does not answer defers the city to the next run.
 */
export async function poolStep(city: string, deps: Pick<PrewarmStepDeps, 'fetchFn'>): Promise<PoolStepAnswer> {
  const found = await publicJson(deps.fetchFn, nominatimSearchUrl(city), NOMINATIM_TIMEOUT_MS);
  if (found === undefined) return { ok: false, reason: 'pool_unavailable' };
  const box = parseCityBox(found);
  if (box === null || ![box.south, box.north, box.west, box.east].every(Number.isFinite)) {
    return { ok: false, reason: 'city_not_found' };
  }

  const addresses = await overpassAddresses(deps.fetchFn, overpassUrl(box), city);
  if (addresses === undefined) return { ok: false, reason: 'pool_unavailable' };
  if (addresses === 'too_large') return { ok: false, reason: 'pool_too_large' };
  if (addresses.length < PREWARM_MIN_POOL) return { ok: false, reason: 'too_few_addresses', found: addresses.length };
  return { ok: true, pool: orderCandidates(addresses), found: addresses.length };
}
