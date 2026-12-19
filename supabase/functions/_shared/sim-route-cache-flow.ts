/**
 * The sim lane's route cache as one flow: probe, look up, route what is missing,
 * merge, and hand back the store as a task for after the response.
 *
 * No Deno, npm: or jsr: import (the Supabase client is reached through `rpc`),
 * so vitest runs it. Everything here fails open: a probe without a data_version,
 * a lookup that errors or times out, or an answer that is not the contract's
 * means "no hits", and the call is the call it was before the cache existed.
 */
import {
  legsToStore, legKey, mergeCached, parseLookupAnswer, parseProbeVersion, parseStoreAnswer, reportedDataVersion,
  simRouteCacheLabel, splitByCache, MAX_CACHE_LEGS,
} from './sim-route-cache-core.ts';
import { probeUrl, type FallbackOutcome, type RoutePair, type RouteResult } from './travel-route-core.ts';

export const PROBE_TIMEOUT_MS = 2_000;
export const LOOKUP_TIMEOUT_MS = 3_000;
export const STORE_TIMEOUT_MS = 5_000;

export interface RpcAnswer { readonly data: unknown; readonly error: unknown }
export type RpcCall = (name: string, args: Record<string, unknown>, timeoutMs: number) => Promise<RpcAnswer>;

export interface CacheFlowDeps {
  readonly fetchFn: typeof fetch;
  readonly simOrigin: string;
  /** Null when no service key is configured: the cache is then off. */
  readonly rpc: RpcCall | null;
  /** Counts and ids only; never a coordinate. */
  readonly log: (entry: Record<string, unknown>) => void;
}

export interface CachedRouteOutcome {
  readonly results: readonly RouteResult[];
  readonly dataVersion: string | null;
  readonly fallbackAsked: number;
  /** Results served from the cache; 0 when it was off. */
  readonly cached: number;
  /** The store, to run after the response; null when there is nothing to keep. */
  readonly afterResponse: (() => Promise<void>) | null;
}

async function probeDataVersion(pairs: readonly RoutePair[], deps: CacheFlowDeps): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await deps.fetchFn(probeUrl(deps.simOrigin, pairs[0].from), { signal: controller.signal });
    return parseProbeVersion(response.status, await response.json());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookup(pairs: readonly RoutePair[], label: string, rpc: RpcCall, deps: CacheFlowDeps) {
  try {
    const answer = await rpc('sim_route_legs_lookup', { p_label: label, p_keys: pairs.map(legKey) }, LOOKUP_TIMEOUT_MS);
    if (answer.error) return new Map();
    return parseLookupAnswer(answer.data, pairs.length);
  } catch {
    deps.log({ level: 'warn', fn: 'travel-route', cache: 'lookup_failed' });
    return new Map();
  }
}

function storeTask(legs: ReturnType<typeof legsToStore>, label: string, rpc: RpcCall, deps: CacheFlowDeps): () => Promise<void> {
  return async () => {
    try {
      const answer = await rpc('sim_route_legs_store', { p_label: label, p_legs: legs }, STORE_TIMEOUT_MS);
      const receipt = answer.error ? null : parseStoreAnswer(answer.data);
      if (receipt === null) { deps.log({ level: 'warn', fn: 'travel-route', cache: 'store_failed', legs: legs.length }); return; }
      if (receipt.differing > 0) deps.log({ level: 'warn', fn: 'travel-route', cache: 'store_differing', differing: receipt.differing, stored: receipt.stored });
    } catch {
      deps.log({ level: 'warn', fn: 'travel-route', cache: 'store_failed', legs: legs.length });
    }
  };
}

/**
 * `route` routes the pairs it is given exactly as the function always did. The
 * cache decides which pairs those are, and what is kept of the answer.
 */
export async function routeSimWithCache(
  pairs: readonly RoutePair[],
  route: (pairs: readonly RoutePair[]) => Promise<FallbackOutcome>,
  deps: CacheFlowDeps,
): Promise<CachedRouteOutcome> {
  const plain = async (): Promise<CachedRouteOutcome> => {
    const outcome = await route(pairs);
    return { results: outcome.results, dataVersion: outcome.dataVersion, fallbackAsked: outcome.fallbackAsked, cached: 0, afterResponse: null };
  };
  const rpc = deps.rpc;
  if (rpc === null || pairs.length === 0 || pairs.length > MAX_CACHE_LEGS) return plain();
  const probe = await probeDataVersion(pairs, deps);
  if (probe === null) return plain();
  const label = simRouteCacheLabel(probe);
  const plan = splitByCache(pairs, await lookup(pairs, label, rpc, deps));
  if (plan.missing.length === 0) {
    return { results: mergeCached(plan, []), dataVersion: reportedDataVersion(null, plan.hitCount, probe), fallbackAsked: 0, cached: plan.hitCount, afterResponse: null };
  }
  const outcome = await route(plan.missing);
  const legs = legsToStore({
    missing: plan.missing, routed: outcome.results, fallbackAnsweredIds: outcome.fallbackAnsweredIds,
    primaryDataVersion: outcome.primaryDataVersion, probeDataVersion: probe,
  });
  return {
    results: mergeCached(plan, outcome.results),
    dataVersion: reportedDataVersion(outcome.dataVersion, plan.hitCount, probe),
    fallbackAsked: outcome.fallbackAsked,
    cached: plan.hitCount,
    afterResponse: legs.length > 0 ? storeTask(legs, label, rpc, deps) : null,
  };
}
