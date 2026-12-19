/**
 * Pure logic of the simulator's shared route cache (travel-route, sim lane only).
 *
 * No Deno, npm: or jsr: import, so vitest runs this file in Node and the edge
 * function runs the same code. The contract is
 * design-inputs/briefs/sim-shared-cache-contract-2026-12-19.md.
 *
 * What is cached: a route leg osrm-sim itself measured, as the four whole
 * microdegrees of its two points plus the four numbers of the answer, under a
 * version label that names the rule, the engine and the engine's data_version.
 * Never an `unavailable`, never an answer the ridy gateway produced, never a
 * result of a call whose primary data_version differs from the probe's. Every
 * failure of the cache means "no hits" and the call goes on exactly as before.
 */
import { microdegrees, type RoutePair, type RouteResult } from './travel-route-core.ts';

/**
 * Names the code that turns an OSRM answer into a RouteResult. Bump it when the
 * pinned functions change (sim-route-cache-core.test.ts says which): a cached leg
 * is only as right as the reading that produced it.
 */
export const SIM_ROUTE_CACHE_RULE = 'route-rule-1';

/** The osrm-sim image and map, as deploy/docker-compose.yml names them; a deploy test ties the two. */
export const SIM_ROUTE_ENGINE_ID =
  'ghcr.io/project-osrm/osrm-backend:v26.9.0-debian@sha256:8a1b1bc938412f15f9b5b32d794c4ec6bf4a85dfbbabfa0a014b70b187edb53b|/data/current/map.osrm';

/** The cache's version half: rule, engine and the engine's own data stamp. */
export function simRouteCacheLabel(dataVersion: string): string {
  return `osrm-sim|${SIM_ROUTE_CACHE_RULE}|${SIM_ROUTE_ENGINE_ID}|${dataVersion}`;
}

/** The RPCs' bounds: one lookup or store carries at most this many legs. */
export const MAX_CACHE_LEGS = 2000;

export type LegKey = readonly [number, number, number, number];

/** [from_lon, from_lat, to_lon, to_lat] in whole microdegrees of the text the URL carries. */
export function legKey(pair: RoutePair): LegKey {
  return [microdegrees(pair.from.lon), microdegrees(pair.from.lat), microdegrees(pair.to.lon), microdegrees(pair.to.lat)];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonNegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** osrm-sim's data_version out of the probe's answer; null (cache off for this call) when it states none. */
export function parseProbeVersion(status: number, body: unknown): string | null {
  if (status !== 200 || !isRecord(body) || body.code !== 'Ok') return null;
  const version = body.data_version;
  return typeof version === 'string' && version !== '' && version.length <= 150 ? version : null;
}

export interface CachedLeg {
  readonly durationSeconds: number;
  readonly distanceMeters: number;
  readonly snapMeters: readonly [number, number];
}

/** The lookup's answer for the keys that were sent; anything not exactly the contract reads as no hits. */
export function parseLookupAnswer(data: unknown, keyCount: number): ReadonlyMap<number, CachedLeg> {
  const hits = new Map<number, CachedLeg>();
  if (!isRecord(data) || data.ok !== true || !Array.isArray(data.hits)) return new Map();
  for (const hit of data.hits) {
    if (!Array.isArray(hit) || hit.length !== 5) return new Map();
    const [index, duration, distance, snapFrom, snapTo] = hit as unknown[];
    const indexOk = typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < keyCount && !hits.has(index);
    if (!indexOk || !isNonNegative(duration) || !isNonNegative(distance) || !isNonNegative(snapFrom) || !isNonNegative(snapTo)) {
      return new Map();
    }
    hits.set(index, { durationSeconds: duration, distanceMeters: distance, snapMeters: [snapFrom, snapTo] });
  }
  return hits;
}

export interface StoreReceipt {
  readonly stored: number;
  readonly differing: number;
}

export function parseStoreAnswer(data: unknown): StoreReceipt | null {
  if (!isRecord(data) || data.ok !== true) return null;
  const { stored, differing } = data;
  const whole = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;
  return whole(stored) && whole(differing) ? { stored, differing } : null;
}

export interface CachePlan {
  /** Results answered from the cache, in input order, undefined where the pair must be routed. */
  readonly hitResults: readonly (RouteResult | undefined)[];
  readonly missing: readonly RoutePair[];
  readonly hitCount: number;
}

/** A result as routePairs builds it: same keys in the same order. */
function routeResult(id: string, leg: CachedLeg): RouteResult {
  return { id, kind: 'route', durationSeconds: leg.durationSeconds, distanceMeters: leg.distanceMeters, snapMeters: [leg.snapMeters[0], leg.snapMeters[1]] };
}

export function splitByCache(pairs: readonly RoutePair[], hits: ReadonlyMap<number, CachedLeg>): CachePlan {
  const hitResults: (RouteResult | undefined)[] = pairs.map((pair, index) => {
    const leg = hits.get(index);
    return leg === undefined ? undefined : routeResult(pair.id, leg);
  });
  const missing = pairs.filter((_, index) => hitResults[index] === undefined);
  return { hitResults, missing, hitCount: pairs.length - missing.length };
}

/** The answer in input order: a hit where the cache had one, else the next routed result of the missing pairs. */
export function mergeCached(plan: CachePlan, routed: readonly RouteResult[]): RouteResult[] {
  let next = 0;
  return plan.hitResults.map((hit) => hit ?? routed[next++]);
}

export interface StoreInput {
  readonly missing: readonly RoutePair[];
  /** One result per missing pair, in the same order. */
  readonly routed: readonly RouteResult[];
  readonly fallbackAnsweredIds: ReadonlySet<string>;
  readonly primaryDataVersion: string | null;
  readonly probeDataVersion: string;
}

/** [from_lon, from_lat, to_lon, to_lat, duration, distance, snap_from, snap_to] */
export type StoredLeg = readonly [number, number, number, number, number, number, number, number];

/** The bounds the store RPC checks (sim_route_key_ok, sim_route_leg_ok): one leg outside them would refuse the whole batch. */
const MAX_LEG_FIGURE = 999_999_999_999;
const figureFits = (value: number): boolean => Number.isFinite(value) && value >= 0 && value <= MAX_LEG_FIGURE;
const keyFits = ([fromLon, fromLat, toLon, toLat]: LegKey): boolean =>
  [fromLon, toLon].every((value) => Number.isSafeInteger(value) && Math.abs(value) <= 180_000_000)
  && [fromLat, toLat].every((value) => Number.isSafeInteger(value) && Math.abs(value) <= 90_000_000);

/**
 * The legs worth keeping: routes osrm-sim itself produced, in a call whose
 * primary data_version is the probe's. Nothing else is ever kept, so a version
 * that moved between the probe and the answer, or a fallback's route, adds no row.
 */
export function legsToStore(input: StoreInput): StoredLeg[] {
  if (input.primaryDataVersion !== input.probeDataVersion) return [];
  const seen = new Set<string>();
  const legs: StoredLeg[] = [];
  input.missing.forEach((pair, index) => {
    const result = input.routed[index];
    if (!result || result.kind !== 'route' || result.id !== pair.id || input.fallbackAnsweredIds.has(pair.id)) return;
    const key = legKey(pair);
    const figures = [result.durationSeconds, result.distanceMeters, result.snapMeters[0], result.snapMeters[1]] as const;
    if (!keyFits(key) || !figures.every(figureFits)) return;
    const text = key.join(',');
    if (seen.has(text)) return;
    seen.add(text);
    legs.push([...key, ...figures]);
  });
  return legs.slice(0, MAX_CACHE_LEGS);
}

/** What the browser is told: the call's own data_version, else (with hits) the probe's, else none. */
export function reportedDataVersion(outcomeVersion: string | null, hits: number, probe: string): string | null {
  return outcomeVersion ?? (hits > 0 ? probe : null);
}
