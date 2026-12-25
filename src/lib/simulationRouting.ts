import type { TravelRouter } from '../utils/travelRouting/prefetch';
import { withRouteChecks, type FullMonthResult, type RoutingProvenance } from '../utils/simulatedRides/fullMonth';
import { POOL_MAX_AGE_DAYS } from '../utils/simulatedRides/addressPool';
import {
  countDropped,
  SAME_POINT_REASON,
  verifyPool,
  type DroppedAddress,
  type PoolVerification,
} from '../utils/simulatedRides/poolVerification';
import {
  buildRoutedMatrix,
  layeredTravelModel,
  legKey,
  matrixCoverage,
  matrixTravelModel,
  orderForVerification,
  pointKey,
  selectRoutingPairs,
  type RoutedMatrix,
  type TravelModel,
} from '../utils/simulatedRides/travelModel';
import { routeCheckDrives } from '../utils/simulatedRides/routeCheck';
import type { GeoPoint, PoolAddress } from '../utils/simulatedRides/types';
import type { GeocodeClient } from './geocodeClient';
import type { MatrixStore } from './matrixStore';

/**
 * Everything the simulator needs from the two services before it may claim a
 * drive time: the verified pool, the routed matrix over it, and the record of
 * how both were obtained (external audit round 4, decision 2 of 29.10.2026).
 *
 * The functions behind the clients run on another product's server behind a
 * rate-limited gateway, so this seam asks one call at a time with a pause, and
 * keeps both answers in the browser for 90 days like the address pool itself.
 * Nothing is written to the database: a pool address is not company data.
 *
 * ## What "too few" means
 *
 * Fewer than `MIN_ROUTED_POINTS` addresses that survive the check, or fewer
 * than that many with a route in and a route out, or a Betriebssitz with no
 * route in one direction. Below that the generator has no room to draw a
 * pickup that differs from the last drop-off, and a month built on it would be
 * the estimate in everything but name. The caller reports it and offers the
 * labelled estimate only on an explicit opt-in; this module never falls back.
 */

/**
 * How many verified addresses the generator may draw from, and which of their
 * pairs are routed (12.12.2026).
 *
 * Until then every pair of 64 addresses was routed and the rest of the pool was
 * never used: a pair outside the matrix has no route, and the generator draws
 * no pair without one. On production a 240-address pool gave a month of 1,680
 * rides with 64 distinct Abholorte and 64 Zielorte. Measured on an invented
 * town of the same shape: every pair of 64 → 64 and 64; each address's 24
 * nearest and 24 more across the distances → 232 to 236 and 235 to 240, with
 * no violation and the same share of rides in the preferred window.
 *
 * 240 addresses that way are 12,000 pairs, against 4,160 for the 64 before:
 * about three times the calls, once per pool, kept for 90 days.
 *
 * No ceiling (14.12.2026, owner: no address repeats in a simulated Fahrtenbuch,
 * "no cap"). Every completed ride uses two addresses that no other ride uses,
 * so the routed set is sized to the month and not to a constant: the page asks
 * for `ROUTING_START_POINTS`, and when the generator reports that the month
 * used them all up asks again for `nextRoutingPoints` more, until the month
 * fits or the city has no more real addresses. The addresses are drawn from the
 * whole pool in a fixed hash order (a bigger draw holds the smaller one), verified
 * `ROUTING_CHUNK` at a time (each chunk kept on its own, so a bigger month reuses
 * what a smaller one verified), and only the drawn points are routed, to their
 * nearest and a spread of far ones. The matrix is kept in IndexedDB
 * (`MatrixStore`), because it does not fit the 5 MB of `localStorage`.
 */
export const ROUTING_START_POINTS = 1200;
export const ROUTING_CHUNK = 100;
const ROUTING_GROWTH = 1.6;

/** The next size to ask for after a month used up `want` addresses, in whole chunks, never smaller than the last. */
export function nextRoutingPoints(want: number): number {
  return Math.ceil((want * ROUTING_GROWTH) / ROUTING_CHUNK) * ROUTING_CHUNK;
}

/**
 * The margin on a refused month's estimate (16.12.2026). The month is refused once no
 * more than a tenth of the routed set is free (`EXHAUSTED_FREE_SHARE`), so it needs
 * 1/0.9 of what it uses; the estimate measured 0.88 to 1.14 of what the month used on
 * even draws of one town (`zeroRepeat.test.ts`). 1.3 covers both.
 */
const REFUSAL_MARGIN = 1.3;

/**
 * The size to ask for after a month was refused on `want` routed addresses (16.12.2026).
 * A refusal that says how far it got (`reached`: the addresses it used and the share of
 * the month's planned duty minutes it had reached) jumps at once to the first size of
 * the old climb that holds its estimate with a margin: routing grows by the set's size,
 * so asking for each step of the climb routed every step from the start. It lands on a
 * size of the climb and never between two, because the routed matrix is cached by its
 * whole point set and the page draws a fresh seed on every click: a size between the
 * steps is a set no earlier run routed, measured as 112,079 pairs routed again on a
 * second run of one town. The old step when the refusal says nothing usable; the climb
 * stays the safety net when the estimate falls short.
 */
export function routingPointsAfterRefusal(
  want: number,
  reached: { labels: number; plannedShare: number } | undefined,
): number {
  const step = nextRoutingPoints(want);
  if (!reached || !(reached.labels > 0) || !(reached.plannedShare > 0) || !Number.isFinite(reached.plannedShare)) return step;
  const target = (reached.labels / Math.min(1, reached.plannedShare)) * REFUSAL_MARGIN;
  if (!Number.isFinite(target)) return step;
  let next = step;
  while (next < target) next = nextRoutingPoints(next);
  return next;
}
export const ROUTING_NEAR = 24;
export const ROUTING_SPREAD = 24;
export const MIN_ROUTED_POINTS = 8;
/** Between two service calls, so the gateways' budgets (5 and 40 a second) are never at their ceiling. */
export const SERVICE_PAUSE_MS = 300;

/**
 * Transient geocoder answers worth asking the same chunk again, mirroring the
 * router's own retry (`RETRYABLE` in travelModel) plus the verify-only
 * `not_answered`. A hard refusal — no session, no company, a bad request shape,
 * a gateway our own config rejects — cannot heal by waiting, so it fails fast.
 *
 * 15.12.2026: a month verified for about an hour and a half, then one
 * `function_unreachable` answer from the gateway ended the whole run with
 * nothing kept. Routing already rode such a blip out; verification did not, and
 * aborted on the first one. The geocoder's answers are deterministic for the
 * same address, so re-asking a chunk keeps the pool byte-identical.
 */
const VERIFY_RETRYABLE: ReadonlySet<string> = new Set([
  'function_unreachable', 'unreachable', 'timeout', 'rate_limited', 'service_error', 'server_error', 'bad_answer', 'not_answered',
]);
/** Extra attempts a transient chunk gets before the run gives up, and the pause between them. */
export const VERIFY_RETRY_ATTEMPTS = 2;
export const VERIFY_RETRY_DELAY_MS = 5_000;

export type RoutingPhase = 'verify' | 'route';
export interface RoutingProgress { phase: RoutingPhase; done: number; total: number }

export type RoutingFailureReason =
  | 'verification_failed'
  | 'too_few_addresses'
  | 'routing_failed'
  | 'base_unroutable'
  | 'too_few_routes';

export type RoutingOutcome =
  | {
      ok: true;
      /** The routed points the generator may draw from: verified, and with a route in and out. */
      points: PoolAddress[];
      model: TravelModel;
      provenance: RoutingProvenance;
      cached: { verification: boolean; matrix: boolean };
      /** How many distinct addresses the whole pool holds. */
      poolSize: number;
      /** True when every address of the pool was drawn: asking for more would add none. */
      poolDrawnInFull: boolean;
    }
  | { ok: false; reason: RoutingFailureReason; detail: string | null; dropped: DroppedAddress[] };

export interface RoutingDeps {
  geocoder: GeocodeClient;
  router: TravelRouter;
  /** `key`, `length` and `removeItem` let it remove matrices nothing reads any more; without them nothing is removed. */
  storage: (Pick<Storage, 'getItem' | 'setItem'> & Partial<Pick<Storage, 'removeItem' | 'key' | 'length'>>) | null;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  pauseMs?: number;
  /**
   * Where the routed matrix is kept. Without it the matrix goes to `storage`,
   * which is how the tests and the replay script keep it; the page passes
   * IndexedDB, because the matrix does not fit `localStorage`.
   */
  matrixStore?: MatrixStore;
}

// ── Cache ───────────────────────────────────────────────────────────────────

// v2 (29.10.2026): a kept address carries the geocoder's point, not the pool's;
// a v1 entry holds the old points and must not be read.
// v3 (18.12.2026): a neighbour candidate now carries a street-scale maxMoveMeters,
// which widens the moved-check but changes neither its label nor its point, so the
// cache key cannot see it; a stale v2 chunk would replay the old `moved` verdict and
// hide the wider radius, so the pool is re-verified under a new prefix.
const VERIFIED_PREFIX = 'simulatedRides.verified.v3:';
// v2 (12.12.2026): the chosen pairs of up to 240 points, kept by index; a v1
// entry is every pair of 64 points and is removed when a v2 one is kept.
const MATRIX_FAMILY = 'simulatedRides.matrix.';
const MATRIX_PREFIX = `${MATRIX_FAMILY}v2:`;

/** FNV-1a: stable across runs and machines. Paired with the length so two short inputs cannot meet by accident. */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${h.toString(16)}-${text.length.toString(16)}`;
}

/**
 * The matrix is a function of its points, which of them is the base, and the
 * rule that chose its pairs, so those are its key; the points' order is not.
 */
export function matrixCacheKey(points: readonly GeoPoint[], base?: GeoPoint): string {
  const rule = `near${ROUTING_NEAR}+spread${ROUTING_SPREAD}@${base ? pointKey(base) : '-'}`;
  return MATRIX_PREFIX + hashText(`${rule}|${[...points].map(pointKey).sort().join('|')}`);
}

/** The verification is a function of the addresses asked about, text and point both. */
export function verificationCacheKey(pool: readonly PoolAddress[]): string {
  return VERIFIED_PREFIX + hashText(pool.map(a => `${a.label}@${pointKey(a)}`).sort().join('|'));
}

interface Stamped<T> { storedAt: string; value: T }

function fresh(storedAt: unknown, now: Date): boolean {
  const age = now.getTime() - new Date(String(storedAt)).getTime();
  return Number.isFinite(age) && age >= 0 && age < POOL_MAX_AGE_DAYS * 86_400_000;
}

function readStamped<T>(storage: RoutingDeps['storage'], key: string, now: Date, valid: (v: unknown) => v is T): T | null {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Partial<Stamped<unknown>>;
    return fresh(entry?.storedAt, now) && valid(entry.value) ? entry.value : null;
  } catch {
    return null;
  }
}

function writeStamped(storage: RoutingDeps['storage'], key: string, value: unknown, now: Date): void {
  try {
    storage?.setItem(key, JSON.stringify({ storedAt: now.toISOString(), value }));
  } catch {
    // Storage full or refused: the answer is asked again next time.
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isVerification(v: unknown): v is PoolVerification {
  return isRecord(v) && Array.isArray(v.kept) && Array.isArray(v.dropped) && typeof v.checked === 'number';
}

/**
 * A matrix as it is kept: each point once, and each pair by the two indexes.
 * The plain form spells both points out in every key, about 90 characters a
 * leg, so 12,000 legs were a megabyte of the browser's few; this is about 25.
 * A number is written as JSON writes it, so a matrix read back is the one kept.
 */
interface StoredMatrix {
  source: string;
  computedAt: string;
  points: [number, number][];
  legs: [number, number, number, number][];
  failures: [number, number, string][];
}

function toStored(matrix: RoutedMatrix): StoredMatrix | null {
  const index = new Map(matrix.points.map((p, i) => [pointKey(p), i]));
  const ends = (key: string): [number, number] | null => {
    const [from, to] = key.split('>');
    const i = index.get(from);
    const j = index.get(to);
    return i === undefined || j === undefined ? null : [i, j];
  };
  const legs: StoredMatrix['legs'] = [];
  for (const [key, leg] of Object.entries(matrix.legs)) {
    const at = ends(key);
    if (!at) return null;
    legs.push([at[0], at[1], leg.seconds, leg.km]);
  }
  const failures: StoredMatrix['failures'] = [];
  for (const [key, reason] of Object.entries(matrix.failures)) {
    const at = ends(key);
    if (!at) return null;
    failures.push([at[0], at[1], reason]);
  }
  return { source: matrix.source, computedAt: matrix.computedAt, points: matrix.points.map(p => [p.lat, p.lon]), legs, failures };
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function isStoredMatrix(v: unknown): v is StoredMatrix {
  if (!isRecord(v) || typeof v.source !== 'string' || typeof v.computedAt !== 'string') return false;
  if (!Array.isArray(v.points) || !Array.isArray(v.legs) || !Array.isArray(v.failures)) return false;
  const n = v.points.length;
  const at = (i: unknown) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < n;
  return v.points.every(p => Array.isArray(p) && p.length === 2 && isFiniteNumber(p[0]) && isFiniteNumber(p[1]))
    && v.legs.every(l => Array.isArray(l) && l.length === 4 && at(l[0]) && at(l[1]) && isFiniteNumber(l[2]) && isFiniteNumber(l[3]))
    && v.failures.every(f => Array.isArray(f) && f.length === 3 && at(f[0]) && at(f[1]) && typeof f[2] === 'string');
}

function fromStored(stored: StoredMatrix): RoutedMatrix {
  const points = stored.points.map(([lat, lon]) => ({ lat, lon }));
  const keys = points.map(pointKey);
  const legs: RoutedMatrix['legs'] = {};
  for (const [i, j, seconds, km] of stored.legs) legs[`${keys[i]}>${keys[j]}`] = { seconds, km };
  const failures: RoutedMatrix['failures'] = {};
  for (const [i, j, reason] of stored.failures) failures[`${keys[i]}>${keys[j]}`] = reason;
  return { source: stored.source, computedAt: stored.computedAt, points, legs, failures };
}

/**
 * Removes every matrix but `keep` that no run can read: one of an older format,
 * one past its 90 days, one that does not parse. Nothing else removed them, and
 * a browser that ran out of room kept none, so every run routed its pool again.
 */
function removeUnreadableMatrices(storage: RoutingDeps['storage'], keep: string, now: Date): void {
  if (!storage?.key || !storage.removeItem || typeof storage.length !== 'number') return;
  try {
    const doomed: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (!key || key === keep || !key.startsWith(MATRIX_FAMILY)) continue;
      if (!key.startsWith(MATRIX_PREFIX) || !readStamped(storage, key, now, isStoredMatrix)) doomed.push(key);
    }
    for (const key of doomed) storage.removeItem(key);
  } catch {
    // Storage refused: nothing is lost but room.
  }
}

async function readMatrix(deps: RoutingDeps, key: string, now: Date): Promise<StoredMatrix | null> {
  const store = deps.matrixStore;
  if (!store) return readStamped(deps.storage, key, now, isStoredMatrix);
  try {
    const raw = await store.get(key);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Partial<Stamped<unknown>>;
    return fresh(entry?.storedAt, now) && isStoredMatrix(entry.value) ? entry.value : null;
  } catch {
    return null;
  }
}

async function writeMatrix(deps: RoutingDeps, key: string, value: StoredMatrix, now: Date): Promise<void> {
  const store = deps.matrixStore;
  if (!store) {
    removeUnreadableMatrices(deps.storage, key, now);
    writeStamped(deps.storage, key, value, now);
    return;
  }
  try {
    for (const other of await store.keys()) {
      if (other === key || !other.startsWith(MATRIX_FAMILY)) continue;
      const raw = await store.get(other);
      let keepIt = false;
      try {
        const entry = raw ? JSON.parse(raw) as Partial<Stamped<unknown>> : null;
        keepIt = other.startsWith(MATRIX_PREFIX) && !!entry && fresh(entry.storedAt, now) && isStoredMatrix(entry.value);
      } catch { /* does not parse: removed */ }
      if (!keepIt) await store.remove(other);
    }
    await store.set(key, JSON.stringify({ storedAt: now.toISOString(), value }));
  } catch {
    // Store full or refused: the answer is asked again next time.
  }
}

/** Every matrix key in the cache but `exclude`, from whichever backend holds them. */
async function matrixKeys(deps: RoutingDeps, exclude: string): Promise<string[]> {
  const store = deps.matrixStore;
  if (store) return (await store.keys()).filter(k => k !== exclude && k.startsWith(MATRIX_PREFIX));
  const storage = deps.storage;
  if (!storage?.key || typeof storage.length !== 'number') return [];
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && k !== exclude && k.startsWith(MATRIX_PREFIX)) keys.push(k);
  }
  return keys;
}

/**
 * Every successful leg of every other fresh matrix in the cache, merged into one
 * lookup by `legKey`. The matrix key is the whole point-set (`matrixCacheKey`),
 * so a grown routed set never hit the cache and re-routed every pair a smaller
 * sibling already held - the bulk of the hour-and-a-half run of 15.12.2026. A
 * leg is the same two points either way and OSRM is deterministic within the
 * cache's 90 days, so a reused leg equals a freshly routed one, as a full cache
 * hit already assumes. Only successful legs are reused, never a stored failure
 * (a sibling may hold a transient one, and re-routing a failed pair is both safe
 * and still deterministic). The first sibling that holds a leg wins.
 */
async function knownLegsFromSiblings(deps: RoutingDeps, exclude: string, now: Date): Promise<{ legs: Record<string, RoutedMatrix['legs'][string]>; source?: string }> {
  const legs: Record<string, RoutedMatrix['legs'][string]> = {};
  let source: string | undefined;
  try {
    for (const key of await matrixKeys(deps, exclude)) {
      const stored = await readMatrix(deps, key, now);
      if (!stored) continue;
      const matrix = fromStored(stored);
      source = source ?? matrix.source;
      for (const [leg, value] of Object.entries(matrix.legs)) {
        if (!(leg in legs)) legs[leg] = value;
      }
    }
  } catch {
    // Any cache trouble: route from scratch, the answer is unchanged.
  }
  return { legs, source };
}

// ── The pipeline ────────────────────────────────────────────────────────────

const mostCommon = (counts: Record<string, number>): string | null =>
  Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

/** Points with at least one measured leg out of them and one into them. */
function usablePoints(points: readonly PoolAddress[], matrix: RoutedMatrix): PoolAddress[] {
  const outgoing = new Set<string>();
  const incoming = new Set<string>();
  for (const key of Object.keys(matrix.legs)) {
    const [from, to] = key.split('>');
    outgoing.add(from);
    incoming.add(to);
  }
  return points.filter(p => outgoing.has(pointKey(p)) && incoming.has(pointKey(p)));
}

function baseRouted(base: GeoPoint, matrix: RoutedMatrix): boolean {
  const key = pointKey(base);
  const keys = Object.keys(matrix.legs);
  return keys.some(k => k.startsWith(`${key}>`)) && keys.some(k => k.endsWith(`>${key}`));
}

type DrawnVerification =
  | { ok: true; kept: PoolAddress[]; dropped: DroppedAddress[]; checked: number; dataUpdated: string | null; cached: boolean; drawnInFull: boolean }
  | { ok: false; detail: string };

async function verifyDrawn(a: {
  ordered: readonly PoolAddress[];
  want: number;
  deps: RoutingDeps;
  now: () => Date;
  pauseMs: number;
  sleep: RoutingDeps['sleep'];
  onProgress: ((p: RoutingProgress) => void) | undefined;
}): Promise<DrawnVerification> {
  const kept: PoolAddress[] = [];
  const dropped: DroppedAddress[] = [];
  // One address per verified point, the first in the fixed order winning: two labels the
  // geocoder puts on one point are one place to drive to. Applied here and not stored with the
  // chunk, so a cached chunk is still exactly what `verifyPool` answered for it.
  const keptAt = new Set<string>();
  let checked = 0;
  let dataUpdated: string | null = null;
  let cached = true;
  let drawn = 0;
  const total = Math.min(a.want, a.ordered.length);
  while (kept.length < a.want && drawn < a.ordered.length) {
    const chunk = a.ordered.slice(drawn, drawn + ROUTING_CHUNK);
    const key = verificationCacheKey(chunk);
    let v = readStamped(a.deps.storage, key, a.now(), isVerification);
    if (!v) {
      cached = false;
      const base = kept.length + dropped.length;
      const verifyOpts = {
        pauseMs: a.pauseMs, sleep: a.sleep, onProgress: (done: number) => a.onProgress?.({ phase: 'verify', done: base + done, total: Math.max(total, base + chunk.length) }),
      };
      const pause = a.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
      let outcome = await verifyPool(chunk, a.deps.geocoder, verifyOpts);
      for (let attempt = 0; !outcome.ok && VERIFY_RETRYABLE.has(outcome.reason) && attempt < VERIFY_RETRY_ATTEMPTS; attempt++) {
        await pause(VERIFY_RETRY_DELAY_MS);
        outcome = await verifyPool(chunk, a.deps.geocoder, verifyOpts);
      }
      if (!outcome.ok) return { ok: false, detail: outcome.reason };
      v = { kept: outcome.kept, dropped: outcome.dropped, checked: outcome.checked, dataUpdated: outcome.dataUpdated };
      writeStamped(a.deps.storage, key, v, a.now());
    }
    for (const address of v.kept) {
      const at = pointKey(address);
      if (keptAt.has(at)) {
        dropped.push({ label: address.label, reason: SAME_POINT_REASON });
        continue;
      }
      keptAt.add(at);
      kept.push(address);
    }
    dropped.push(...v.dropped);
    checked += v.checked;
    dataUpdated = dataUpdated ?? v.dataUpdated;
    drawn += chunk.length;
  }
  return { ok: true, kept, dropped, checked, dataUpdated, cached, drawnInFull: drawn >= a.ordered.length };
}

export async function prepareRouting(args: {
  pool: readonly PoolAddress[];
  base: GeoPoint;
  deps: RoutingDeps;
  /** How many verified addresses to route; `ROUTING_START_POINTS` when absent. Grown by `nextRoutingPoints`. */
  want?: number;
  onProgress?: (progress: RoutingProgress) => void;
}): Promise<RoutingOutcome> {
  const { pool, base, deps, onProgress } = args;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep;
  const pauseMs = deps.pauseMs ?? SERVICE_PAUSE_MS;

  // 1. Which addresses are real: drawn from the whole pool in a fixed order, a chunk at a time,
  // until `want` of them are verified or the pool has no more. Every label is asked about, and
  // points are merged only on the geocoder's answer (`verifyDrawn`): a house-number neighbour
  // carries its source's point until then (25.12.2026).
  const want = Math.max(MIN_ROUTED_POINTS, args.want ?? ROUTING_START_POINTS);
  const ordered = orderForVerification(pool);
  const verification = await verifyDrawn({ ordered, want, deps, now, pauseMs, sleep, onProgress });
  if (!verification.ok) return { ok: false, reason: 'verification_failed', detail: verification.detail, dropped: [] };
  if (verification.kept.length < MIN_ROUTED_POINTS) {
    return { ok: false, reason: 'too_few_addresses', detail: String(verification.kept.length), dropped: verification.dropped };
  }

  // 2. The roads between them: only the drawn points are routed.
  const chosen = verification.kept;
  const mKey = matrixCacheKey([...chosen, base], base);
  const stored = await readMatrix(deps, mKey, now());
  let matrix = stored ? fromStored(stored) : null;
  const matrixCached = matrix !== null;
  if (!matrix) {
    const known = await knownLegsFromSiblings(deps, mKey, now());
    matrix = await buildRoutedMatrix([...chosen, base], deps.router, {
      pauseMs, sleep, now, onProgress: (done, total) => onProgress?.({ phase: 'route', done, total }),
      pairs: selectRoutingPairs(chosen, base, { near: ROUTING_NEAR, spread: ROUTING_SPREAD }),
      known,
    });
    // A matrix with no measured leg at all is the service being away, not a result worth keeping.
    const keep = matrixCoverage(matrix).routed > 0 ? toStored(matrix) : null;
    if (keep) {
      await writeMatrix(deps, mKey, keep, now());
    }
  }

  const cover = matrixCoverage(matrix);
  if (cover.routed === 0) return { ok: false, reason: 'routing_failed', detail: mostCommon(cover.byReason), dropped: verification.dropped };
  if (!baseRouted(base, matrix)) return { ok: false, reason: 'base_unroutable', detail: null, dropped: verification.dropped };
  const points = usablePoints(chosen, matrix);
  if (points.length < MIN_ROUTED_POINTS) {
    return { ok: false, reason: 'too_few_routes', detail: String(points.length), dropped: verification.dropped };
  }

  return {
    ok: true,
    points,
    model: matrixTravelModel(matrix),
    cached: { verification: verification.cached, matrix: matrixCached },
    poolSize: ordered.length,
    poolDrawnInFull: verification.drawnInFull,
    provenance: {
      points: matrix.points.length,
      routedPairs: cover.routed,
      failedPairs: cover.failed,
      failuresByReason: cover.byReason,
      computedAt: matrix.computedAt,
      addressesChecked: verification.checked,
      addressesKept: verification.kept.length,
      addressesDroppedByReason: countDropped(verification.dropped),
      geocoderSource: verification.dataUpdated,
    },
  };
}

// The drives the route check needed beyond the matrix (12.12.2026). One entry
// for the browser, not one per pool: a drive between two points is the same
// drive whatever pool it came from. Kept apart from the matrix on purpose: the
// generator never reads it, so a month never depends on which months were
// generated before it.
const CHECK_DRIVES_KEY = 'simulatedRides.checkDrives.v1';
/** About 65 characters a drive; past this the entry keeps only the month's own. */
export const CHECK_DRIVES_MAX = 4000;

interface StoredDrives {
  source: string;
  /** `from>to` → [seconds, km], as the router answered them. */
  legs: Record<string, [number, number]>;
  failures: Record<string, string>;
}

function isStoredDrives(v: unknown): v is StoredDrives {
  if (!isRecord(v) || typeof v.source !== 'string' || !isRecord(v.legs) || !isRecord(v.failures)) return false;
  const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
  return Object.values(v.legs).every(l => Array.isArray(l) && l.length === 2 && finite(l[0]) && finite(l[1]))
    && Object.values(v.failures).every(r => typeof r === 'string');
}

/** The stored drives and when the entry was started; the 90 days run from then, never from the last write. */
function readCheckDrives(storage: RoutingDeps['storage'], now: Date): Stamped<StoredDrives> | null {
  try {
    const raw = storage?.getItem(CHECK_DRIVES_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as Partial<Stamped<unknown>>;
    return fresh(entry?.storedAt, now) && isStoredDrives(entry.value) ? { storedAt: entry.storedAt as string, value: entry.value } : null;
  } catch {
    return null;
  }
}

function drivesMatrix(drives: StoredDrives, computedAt: string): RoutedMatrix {
  const legs: RoutedMatrix['legs'] = {};
  for (const [key, [seconds, km]] of Object.entries(drives.legs)) legs[key] = { seconds, km };
  return { source: drives.source, computedAt, points: [], legs, failures: { ...drives.failures } };
}

/**
 * A generated month's route check, with the drives between two shifts routed
 * (12.12.2026).
 *
 * The check reads every consecutive pair of a vehicle and of a driver,
 * including the last ride of one shift and the first of the next. The
 * generator never drives that pair (the next shift starts at the base), so the
 * sparse matrix it draws from need not hold it, and a pair it does not hold is
 * UNVERIFIABLE: the month could not be VALIDATED FOR EXPORT. While the matrix
 * was every pair of 64 points it held all of them. Here only the drives the
 * check asks for and the matrix lacks are routed, a few hundred a month, and
 * the check is asked again with both; the rides and everything else the
 * generator decided are untouched (`withRouteChecks`).
 *
 * Every simulated ride's two places are points of the matrix, so a drive
 * routed here is one the full matrix would have held, and the check reads what
 * it read then. What was routed is kept in the browser for 90 days, like the
 * matrix, failures included, so the same drive is not asked twice and a
 * snapshot replays without a network. A drive the service cannot answer stays
 * UNVERIFIABLE. An estimate is returned as it is.
 */
export async function completeRouteChecks(
  result: FullMonthResult,
  travel: TravelModel | undefined,
  deps: {
    router: TravelRouter;
    storage?: RoutingDeps['storage'];
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    pauseMs?: number;
  },
): Promise<FullMonthResult> {
  if (!travel?.measured) return result;
  const needed = routeCheckDrives(result.month.rides).filter(p => travel.drive(p.from, p.to, 0) === null);
  if (needed.length === 0) return result;

  const now = (deps.now ?? (() => new Date()))();
  const kept = readCheckDrives(deps.storage ?? null, now);
  const known = kept?.value ?? { source: travel.source, legs: {}, failures: {} };
  const missing = needed.filter(p => {
    const key = legKey(p.from, p.to);
    return !(key in known.legs) && !(key in known.failures);
  });

  const merged: StoredDrives = { source: known.source, legs: { ...known.legs }, failures: { ...known.failures } };
  if (missing.length > 0) {
    const routed = await buildRoutedMatrix([], deps.router, { pairs: missing, sleep: deps.sleep, pauseMs: deps.pauseMs ?? SERVICE_PAUSE_MS, now: () => now });
    for (const [key, leg] of Object.entries(routed.legs)) merged.legs[key] = [leg.seconds, leg.km];
    for (const [key, reason] of Object.entries(routed.failures)) merged.failures[key] = reason;
    // An answer with no measured drive at all is the service being away, not a result worth keeping.
    if (matrixCoverage(routed).routed > 0) {
      let keep = merged;
      let storedAt = kept?.storedAt ?? now.toISOString();
      if (Object.keys(merged.legs).length + Object.keys(merged.failures).length > CHECK_DRIVES_MAX) {
        const own = new Set(needed.map(p => legKey(p.from, p.to)));
        const pick = <T>(from: Record<string, T>) => Object.fromEntries(Object.entries(from).filter(([key]) => own.has(key)));
        keep = { source: merged.source, legs: pick(merged.legs), failures: pick(merged.failures) };
        storedAt = now.toISOString();
      }
      try {
        deps.storage?.setItem(CHECK_DRIVES_KEY, JSON.stringify({ storedAt, value: keep }));
      } catch {
        // Storage full or refused: the drives are asked again next time.
      }
    }
  }
  return withRouteChecks(result, layeredTravelModel(travel, matrixTravelModel(drivesMatrix(merged, kept?.storedAt ?? now.toISOString()))));
}
