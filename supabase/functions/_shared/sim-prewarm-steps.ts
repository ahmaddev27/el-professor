/**
 * The simulator cache pre-warmer's two working steps: read a city's address list, and
 * check one batch of it with our geocoder.
 *
 * The list is the page's own (`firstLabelsInOrder` over the same Overpass answer), read as
 * a stream so a large city fits the worker. The check is the on-demand edge call it warms
 * for (geocode-address on the sim lane), composed from the same functions in the same way,
 * so what lands in the shared cache is byte for byte what a simulator run would have
 * stored. Only the pace differs: one request at a time, every store awaited before the step
 * answers.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-steps.test.ts).
 */
import { geocodeAddresses, INFRASTRUCTURE_REASONS, MAX_ADDRESS_CHARS, MAX_ADDRESSES_PER_CALL, parseGeocodeBody, type GeocodeResult } from './geocode-core.ts';
import { firstLabelsInOrder, streamChunks } from './sim-address-order.ts';
import { createSimGeocodeCache } from './sim-geocode-cache.ts';
import { parseStoreAnswer } from './sim-route-cache-core.ts';
import type { RpcCall } from './sim-route-cache-flow.ts';
import { nominatimSearchUrl, overpassUrl, parseCityBox, PREWARM_LABELS } from './sim-prewarm-core.ts';

/** One geocode step is one browser batch: the most the function takes in a call. */
export const PREWARM_GEOCODE_BATCH = MAX_ADDRESSES_PER_CALL;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Whether the geocode step takes this label: not blank, at most the function's own length,
 * no control character. The pool step answers only such labels, because one the step
 * refuses would fail its whole batch on every run and stop the city there for good.
 */
export function prewarmLabelReadable(label: string): boolean {
  return label.trim() !== '' && label.length <= MAX_ADDRESS_CHARS && !CONTROL.test(label);
}

/** The function's own limits for one request; only the concurrency is the pre-warmer's. */
const GEOCODE_TIMEOUT_MS = 8_000;
const GEOCODE_DEADLINE_MS = 35_000;
const GEOCODE_MAX_CONSECUTIVE_FAILURES = 3;
/** One request at a time: the box is shared, and a warm-up has no one waiting on it. */
const PREWARM_CONCURRENCY = 1;

export interface PrewarmStepDeps {
  readonly fetchFn: typeof fetch;
  /** The service-role call to the cache RPCs; null when the cache is not configured. */
  readonly rpc: RpcCall | null;
  readonly geocoderOrigin: string;
  readonly now: () => number;
  readonly log: (entry: Record<string, unknown>) => void;
}

export type GeocodeRefusal = 'cache_off' | 'too_many' | 'invalid_batch' | 'store_failed' | 'geocoder_failed';

export type GeocodeBatchAnswer =
  | {
      readonly ok: true;
      /** Labels in the batch. */
      readonly asked: number;
      /** Answered from the shared cache, not asked. */
      readonly cached: number;
      /** The geocoder placed the house. */
      readonly located: number;
      /** The geocoder could not place it (a verdict the cache keeps too). */
      readonly unlocated: number;
      /** New answers the store kept. */
      readonly stored: number;
    }
  | { readonly ok: false; readonly reason: GeocodeRefusal };

/** Whether an answer is the service failing rather than a verdict on the address. */
function serviceFailed(result: GeocodeResult | undefined): boolean {
  return result === undefined || (result.kind === 'unlocated' && INFRASTRUCTURE_REASONS.has(result.reason));
}

/**
 * Checks one batch of a city's labels as the browser does: the body it sends, the
 * function's parser, its geocoder call and its cache. A failure of the service (no
 * answer, rate limited, a timeout) fails the whole batch, so it is asked again next time;
 * only the answers the cache accepts were stored. Counts only: the shared cache is the
 * product, and the wrapper needs nothing back.
 */
export async function geocodeBatch(labels: readonly string[], deps: PrewarmStepDeps): Promise<GeocodeBatchAnswer> {
  const rpc = deps.rpc;
  if (rpc === null) return { ok: false, reason: 'cache_off' };
  if (labels.length > PREWARM_GEOCODE_BATCH) return { ok: false, reason: 'too_many' };
  if (labels.length === 0) return { ok: true, asked: 0, cached: 0, located: 0, unlocated: 0, stored: 0 };

  const body = JSON.stringify({ addresses: labels.map((text, n) => ({ id: String(n), text })), lane: 'sim' });
  const parsed = parseGeocodeBody(body);
  // The request parser already holds a label to the function's own rules; this is the second wall.
  if (!parsed.ok) return { ok: false, reason: 'invalid_batch' };

  let storeFailed = false;
  let stored = 0;
  const watched: RpcCall = async (name, args, timeoutMs) => {
    const reply = await rpc(name, args, timeoutMs);
    if (name === 'sim_geocode_store') {
      const receipt = reply.error ? null : parseStoreAnswer(reply.data);
      if (receipt === null) storeFailed = true;
      else stored += receipt.stored;
    }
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
  let located = 0;
  for (const n of labels.keys()) {
    const result = byId.get(String(n));
    if (serviceFailed(result)) return { ok: false, reason: 'geocoder_failed' };
    if (result?.kind === 'located') located += 1;
  }
  if (storeFailed) return { ok: false, reason: 'store_failed' };
  return { ok: true, asked: labels.length, cached: outcome.cached ?? 0, located, unlocated: labels.length - located, stored };
}

// -- The city's list ------------------------------------------------------------

/**
 * How the pre-warmer names itself to the two public services it asks (Nominatim's usage
 * policy wants a name). Generic on purpose: no address, no company, no person.
 */
export const PREWARM_USER_AGENT = 'el-professor-simulator-prewarm';
const NOMINATIM_TIMEOUT_MS = 15_000;
/**
 * The query keeps the page's own `[timeout:120]`, so it is byte for byte the page's; the
 * step gives up sooner, inside the worker's 60 s, and the city waits for the next run.
 * The clock covers the download and the reading, which run together.
 */
const OVERPASS_TIMEOUT_MS = 40_000;
/**
 * A guard, not a limit on a city: a large city's answer is about 10.5 MB as CSV, and the
 * reader holds the list's first labels and one entry per street, never the answer. Past
 * this the city is refused, rechecked a month later.
 */
export const OVERPASS_MAX_BYTES = 96 * 1024 * 1024;

export type PoolStepAnswer =
  | {
      readonly ok: true;
      /** Address lines in the answer (a label repeated counts each time). */
      readonly found: number;
      /**
       * The first `PREWARM_LABELS` labels the page asks about, in its order, less any the
       * geocode step would refuse (`prewarmLabelReadable`; none in a real city so far).
       */
      readonly labels: string[];
    }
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

/** The chunks of a stream until `maxBytes`; past it the stream ends early and `over` says so. */
async function* upTo(chunks: AsyncIterable<Uint8Array>, maxBytes: number, over: { hit: boolean }): AsyncGenerator<Uint8Array> {
  let total = 0;
  for await (const chunk of chunks) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      over.hit = true;
      return;
    }
    yield chunk;
  }
}

type ListRead =
  | { readonly kind: 'labels'; readonly found: number; readonly labels: string[] }
  | { readonly kind: 'too_few'; readonly found: number }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'unavailable' };

/**
 * The first labels of the city's Overpass answer in the page's order, read as a stream.
 * A failed request, a cut answer or one without its count line is `unavailable`: a
 * partial list is never used.
 */
async function overpassLabels(fetchFn: typeof fetch, url: string, city: string, maxBytes: number): Promise<ListRead> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OVERPASS_TIMEOUT_MS);
  try {
    const response = await fetchFn(url, {
      headers: { 'User-Agent': PREWARM_USER_AGENT, Accept: 'text/csv' },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) return { kind: 'unavailable' };
    const over = { hit: false };
    const read = await firstLabelsInOrder(upTo(streamChunks(response.body), maxBytes, over), city, PREWARM_LABELS);
    if (over.hit) return { kind: 'too_large' };
    if (!read.ok) return { kind: 'unavailable' };
    if (read.distinctBelowMinimum !== null) return { kind: 'too_few', found: read.distinctBelowMinimum };
    return { kind: 'labels', found: read.addresses, labels: read.labels.filter(prewarmLabelReadable) };
  } catch {
    return { kind: 'unavailable' };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * One city's list, as the page builds it (one Nominatim search for the box, one Overpass
 * query for every addressed place in it, then the neighbours and the order), and only its
 * first `PREWARM_LABELS` labels. Never throws: a service that does not answer defers the
 * city to the next run.
 */
export async function poolStep(
  city: string,
  deps: Pick<PrewarmStepDeps, 'fetchFn'> & { readonly maxBytes?: number },
): Promise<PoolStepAnswer> {
  const found = await publicJson(deps.fetchFn, nominatimSearchUrl(city), NOMINATIM_TIMEOUT_MS);
  if (found === undefined) return { ok: false, reason: 'pool_unavailable' };
  const box = parseCityBox(found);
  if (box === null || ![box.south, box.north, box.west, box.east].every(Number.isFinite)) {
    return { ok: false, reason: 'city_not_found' };
  }

  const list = await overpassLabels(deps.fetchFn, overpassUrl(box), city, deps.maxBytes ?? OVERPASS_MAX_BYTES);
  switch (list.kind) {
    case 'unavailable':
      return { ok: false, reason: 'pool_unavailable' };
    case 'too_large':
      return { ok: false, reason: 'pool_too_large' };
    case 'too_few':
      return { ok: false, reason: 'too_few_addresses', found: list.found };
    default:
      return { ok: true, found: list.found, labels: list.labels };
  }
}
