/**
 * Pure logic of the travel-route function: the one door between the
 * Fahrtenanalyse and the routing container (OSRM, deploy/docker-compose.yml).
 *
 * No Deno, npm: or jsr: import, like oauth-account-core.ts: vitest runs this
 * file in Node, the edge function (supabase/functions/travel-route) runs the
 * same code, and so does the browser (src/lib/travelRouteClient.ts reads the
 * answer with parseRouteResponse). The wire contract is written down once, here.
 *
 *   POST /functions/v1/travel-route
 *   {"pairs":[{"id":"...","from":{"lat":...,"lon":...},"to":{"lat":...,"lon":...}}, ...], "lane"?: "sim"}
 *     1 to 100 pairs; 1 to 2000 on the sim lane while the stack runs osrm-sim (pairLimitFor)
 *     200 {ok:true, data_version: string | null, max_pairs: number, results: RouteResult[]}
 *         max_pairs is how many pairs the next call may carry (maxPairsAfter); a
 *         browser that does not read it keeps sending 100, which is always taken.
 *         one result per pair, in request order, matched by id:
 *         {id, kind:"route", durationSeconds, distanceMeters, snapMeters:[from, to]}
 *         {id, kind:"unavailable", reason: one of ROUTE_FAILURE_REASONS}
 *     4xx/5xx {ok:false, reason: one of ROUTE_REFUSAL_REASONS}
 *
 * ## What it takes and what it never takes
 *
 * COORDINATES, never addresses. OSRM routes between points on a map and has no
 * idea what "Konrad-Adenauer-Strasse 12" is; turning an address into a point is
 * somebody else's job (src/utils/travelRouting names the port, and nothing
 * implements it yet). So a passenger's address never reaches this function or
 * the container, and the function logs counts, never a coordinate.
 *
 * ## It reports facts and leaves the judgement to the browser
 *
 * A result says how long and how far the road is and how far each point had to
 * be moved onto it. Whether a point is "too far from a road" to be believed,
 * and how much confidence a free-flow driving time deserves, are decisions of
 * src/utils/travelRouting/estimate.ts, which is tested against the numbers the
 * Fahrtenanalyse already uses. The departure time is not a parameter on
 * purpose: OSRM has no traffic, so a time of day would only pretend to matter.
 *
 * ## A lookup that fails is not "no"
 *
 * Every failure becomes a reason on the pair it happened to. Nothing in this
 * file answers a duration it did not read from an Ok answer, a timeout is a
 * timeout and not a zero, and a body it cannot read is bad_answer. The caller
 * never sees an exception from here.
 */

// -- Vocabulary ---------------------------------------------------------------

export interface GeoPoint {
  readonly lat: number;
  readonly lon: number;
}

export interface RoutePair {
  /** Chosen by the caller and echoed back; an answer belongs to its request by id and only by id. */
  readonly id: string;
  readonly from: GeoPoint;
  readonly to: GeoPoint;
}

/** One call carries at most this many pairs, so a worker finishes well inside its minute. */
export const MAX_PAIRS_PER_CALL = 100;
/** Trip ids are uuids and an id here is two of them joined: 73 characters. */
const MAX_ID_LENGTH = 80;
/** A hundred pairs are about 15 KB. Anything near this is not a request from the Fahrtenanalyse. */
export const MAX_BODY_CHARS = 64 * 1024;

/**
 * The simulator's lane, while osrm-sim runs, takes this many pairs in one call:
 * they are answered by /table, one call per source, so a call costs a few dozen
 * OSRM requests instead of one per pair (19.12.2026, the owner's measurement:
 * 60x60 in 0.365 s on osrm-sim). Two thousand pairs are about 250 KB of JSON.
 */
export const MAX_SIM_PAIRS_PER_CALL = 2000;
export const MAX_SIM_BODY_CHARS = 512 * 1024;

/**
 * One /table request carries one source and at most this many destinations.
 * OSRM refuses a table with more than max-table-size squared cells (TooBig), so
 * osrm-sim's --max-table-size must be at least the square root of this; a test
 * in tests/deploy/osrm-sim.test.ts reads the compose file and says so.
 */
export const TABLE_DESTINATIONS_PER_CALL = 100;

/**
 * The routing service, by its name on the compose network. A constant and not
 * configuration: the function must only ever call a container of this stack's
 * own, and a value that can be typed wrong is a value that can be aimed at the
 * database or the gateway (partner-endpoint.ts has the longer argument). A test
 * ties the host and the port to the compose service.
 *
 * Two compose services answer to this one name, under profiles deploy.sh keeps
 * mutually exclusive: `osrm`, a routing container of our own serving a map we
 * built, and `osrm-gateway`, which takes the name by network alias and forwards
 * to the OSRM ridy runs on this host under a rate limit. Since the owner's
 * decision of 25.10.2026 the second is the one that runs. This file is the same
 * either way, which is the point of not making the address configuration: the
 * decision lives in COMPOSE_PROFILES, where deploy.sh can refuse a bad one.
 */
export const OSRM_ORIGIN = 'http://osrm:5000';

export const ROUTE_LANES = ['default', 'sim'] as const;
export type RouteLane = (typeof ROUTE_LANES)[number];

export const ROUTE_FAILURE_REASONS = [
  'no_route', // the two points are not connected for a car
  'not_on_road', // a point could not be put onto a road at all
  'request_rejected', // OSRM refused the request itself: a limit, an option; ours to fix
  'service_error', // OSRM or the proxy in front of it answered with an error
  'bad_answer', // an answer that is not the shape OSRM documents
  'unreachable', // the connection failed
  'timeout', // no answer in time
] as const;
export type RouteFailureReason = (typeof ROUTE_FAILURE_REASONS)[number];

export const ROUTE_REFUSAL_REASONS = [
  'not_authenticated',
  'no_company',
  'method_not_allowed',
  'invalid_request',
  'bad_coordinate',
  'duplicate_id',
  'too_many_pairs',
  'too_large',
  'server_error',
] as const;
export type RouteRefusalReason = (typeof ROUTE_REFUSAL_REASONS)[number];

export type RouteResult =
  | {
      readonly id: string;
      readonly kind: 'route';
      readonly durationSeconds: number;
      readonly distanceMeters: number;
      /** How far each requested point was from the road it was put on, in metres. */
      readonly snapMeters: readonly [number, number];
    }
  | { readonly id: string; readonly kind: 'unavailable'; readonly reason: RouteFailureReason };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

// -- The request --------------------------------------------------------------

export type RequestProblem = Extract<
  RouteRefusalReason,
  'invalid_request' | 'bad_coordinate' | 'duplicate_id' | 'too_many_pairs' | 'too_large'
>;

/** Whether the stack runs the sim engine, which is what lets the sim lane carry more pairs. */
export interface LaneOptions {
  readonly simEnabled?: boolean;
}

export function pairLimitFor(lane: RouteLane, simEnabled: boolean): number {
  return lane === 'sim' && simEnabled ? MAX_SIM_PAIRS_PER_CALL : MAX_PAIRS_PER_CALL;
}

/**
 * What the answer tells the browser to send next: the lane's limit, unless the
 * gateway had to take over more than a default call's worth of pairs. The gateway
 * routes one pair per request under ridy's rate limit, so a big call it has to
 * carry runs into the deadline; the browser then sends 100 again until the sim
 * engine answers once more.
 */
export function maxPairsAfter(lane: RouteLane, simEnabled: boolean, fallbackAsked: number): number {
  const limit = pairLimitFor(lane, simEnabled);
  return fallbackAsked > MAX_PAIRS_PER_CALL ? MAX_PAIRS_PER_CALL : limit;
}

export type ParsedRouteRequest =
  | { readonly ok: true; readonly pairs: readonly RoutePair[]; readonly lane: RouteLane }
  | { readonly ok: false; readonly problem: RequestProblem };

function readPoint(value: unknown): GeoPoint | RequestProblem {
  if (!isRecord(value) || !('lat' in value) || !('lon' in value)) return 'invalid_request';
  const { lat, lon } = value;
  const usable = typeof lat === 'number' && typeof lon === 'number'
    && Number.isFinite(lat) && Number.isFinite(lon)
    && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  return usable ? { lat: lat as number, lon: lon as number } : 'bad_coordinate';
}

function readPair(entry: unknown): RoutePair | RequestProblem {
  if (!isRecord(entry)) return 'invalid_request';
  const { id } = entry;
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) return 'invalid_request';
  const from = readPoint(entry.from);
  if (typeof from === 'string') return from;
  const to = readPoint(entry.to);
  return typeof to === 'string' ? to : { id, from, to };
}

/** The body as the function reads it: strict about types, silent about fields it does not use. */
export function parseRouteRequest(body: unknown, laneOptions: LaneOptions = {}): ParsedRouteRequest {
  if (!isRecord(body) || !Array.isArray(body.pairs) || body.pairs.length === 0) {
    return { ok: false, problem: 'invalid_request' };
  }
  const lane: RouteLane = body.lane === 'sim' ? 'sim' : 'default';
  if (body.pairs.length > pairLimitFor(lane, laneOptions.simEnabled === true)) return { ok: false, problem: 'too_many_pairs' };
  const pairs: RoutePair[] = [];
  const seen = new Set<string>();
  for (const entry of body.pairs) {
    const read = readPair(entry);
    if (typeof read === 'string') return { ok: false, problem: read };
    if (seen.has(read.id)) return { ok: false, problem: 'duplicate_id' };
    seen.add(read.id);
    pairs.push(read);
  }
  return { ok: true, pairs, lane };
}

/**
 * The same, from the text of the request. The size is judged before anything is
 * parsed, against the larger bound only when the sim engine runs; a body above
 * the default bound is then read, and refused unless it asks for the sim lane.
 */
export function parseRouteBody(text: string, laneOptions: LaneOptions = {}): ParsedRouteRequest {
  const simEnabled = laneOptions.simEnabled === true;
  if (text.length > (simEnabled ? MAX_SIM_BODY_CHARS : MAX_BODY_CHARS)) return { ok: false, problem: 'too_large' };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'invalid_request' };
  }
  const simLane = isRecord(body) && body.lane === 'sim';
  if (text.length > MAX_BODY_CHARS && !simLane) return { ok: false, problem: 'too_large' };
  return parseRouteRequest(body, laneOptions);
}

const REFUSAL_STATUS: Readonly<Record<RouteRefusalReason, number>> = {
  not_authenticated: 401,
  no_company: 403,
  method_not_allowed: 405,
  invalid_request: 400,
  bad_coordinate: 400,
  duplicate_id: 400,
  too_many_pairs: 413,
  too_large: 413,
  server_error: 500,
};

export const refusalStatus = (reason: RouteRefusalReason): number => REFUSAL_STATUS[reason];

// -- OSRM ---------------------------------------------------------------------

// Six decimals are about 10 cm. toFixed never writes an exponent, which a URL path could not carry.
export const coordinate = (value: number): string => value.toFixed(6);
const lonLat = (point: GeoPoint): string => `${coordinate(point.lon)},${coordinate(point.lat)}`;

/**
 * A coordinate as the whole microdegrees of the exact text the URLs carry, so two
 * points that write the same URL share one key (the sim cache's key half).
 */
export const microdegrees = (value: number): number => Math.round(Number(coordinate(value)) * 1e6);

/** A one-cell /table around one point: the cheapest question that makes osrm-sim state its data_version. */
export function probeUrl(baseUrl: string, point: GeoPoint): string {
  return `${baseUrl}/table/v1/driving/${lonLat(point)};${lonLat(point)}?sources=0&destinations=1`;
}

/** OSRM reads longitude first. The route only: no geometry, no steps, no alternatives. */
export function routeUrl(baseUrl: string, pair: RoutePair): string {
  const query = 'overview=false&alternatives=false&steps=false';
  return `${baseUrl}/route/v1/driving/${lonLat(pair.from)};${lonLat(pair.to)}?${query}`;
}

/**
 * One source against its destinations. The coordinates are written exactly as
 * routeUrl writes them, so OSRM snaps the same points either way; no fallback
 * speed is sent, so an unreachable cell stays null instead of being guessed.
 */
export function tableUrl(baseUrl: string, source: GeoPoint, destinations: readonly GeoPoint[]): string {
  const points = [source, ...destinations].map(lonLat).join(';');
  const indices = destinations.map((_, n) => n + 1).join(';');
  return `${baseUrl}/table/v1/driving/${points}?sources=0&destinations=${indices}&annotations=duration,distance`;
}

export type OsrmInterpretation =
  | {
      readonly kind: 'route';
      readonly durationSeconds: number;
      readonly distanceMeters: number;
      readonly snapMeters: readonly [number, number];
      readonly dataVersion: string | null;
    }
  | { readonly kind: 'unavailable'; readonly reason: RouteFailureReason };

const unavailable = (reason: RouteFailureReason): OsrmInterpretation => ({ kind: 'unavailable', reason });

/** Codes that say OSRM did not like the request, as opposed to the data not having an answer. */
const REJECTED_CODES: ReadonlySet<string> = new Set([
  'InvalidQuery', 'InvalidValue', 'InvalidOptions', 'InvalidUrl', 'InvalidService', 'InvalidVersion', 'TooBig', 'NotImplemented',
]);

function failureForCode(code: string): RouteFailureReason {
  if (code === 'NoRoute') return 'no_route';
  if (code === 'NoSegment') return 'not_on_road';
  return REJECTED_CODES.has(code) ? 'request_rejected' : 'service_error';
}

function readRoute(body: Record<string, unknown>): OsrmInterpretation {
  const route: unknown = Array.isArray(body.routes) ? body.routes[0] : undefined;
  const waypoints: unknown = body.waypoints;
  if (!isRecord(route) || !isNonNegative(route.duration) || !isNonNegative(route.distance)) return unavailable('bad_answer');
  if (!Array.isArray(waypoints) || waypoints.length !== 2) return unavailable('bad_answer');
  const [from, to] = waypoints.map((waypoint) => (isRecord(waypoint) ? waypoint.distance : undefined));
  if (!isNonNegative(from) || !isNonNegative(to)) return unavailable('bad_answer');
  const version = body.data_version;
  return {
    kind: 'route',
    durationSeconds: route.duration,
    distanceMeters: route.distance,
    snapMeters: [from, to],
    dataVersion: typeof version === 'string' && version !== '' ? version : null,
  };
}

/**
 * What one OSRM answer means. The OSRM `code` decides, not the HTTP status:
 * NoRoute and NoSegment arrive as 400, and a proxy can put any status in front
 * of any body. Only a 200 is believed to carry a route.
 */
export function interpretOsrmAnswer(status: number, body: unknown): OsrmInterpretation {
  if (!isRecord(body) || typeof body.code !== 'string') return unavailable(status >= 500 ? 'service_error' : 'bad_answer');
  if (body.code !== 'Ok') return unavailable(failureForCode(body.code));
  return status === 200 ? readRoute(body) : unavailable('bad_answer');
}

// -- Asking -------------------------------------------------------------------

/** `work` must not throw; whatever it answers lands at its item's position. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = next++; index < items.length; index = next++) {
      results[index] = await work(items[index], index);
    }
  };
  const workers = Math.min(Math.max(1, Math.floor(limit)), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

export interface RoutePairsOptions {
  readonly fetchFn: typeof fetch;
  readonly baseUrl: string;
  /** For one request, answer included. */
  readonly timeoutMs: number;
  readonly concurrency: number;
  /** After this the remaining pairs are not asked for at all: a hung container must not use up the worker's minute. */
  readonly deadlineMs: number;
  readonly now: () => number;
}

export interface RoutePairsOutcome {
  readonly results: readonly RouteResult[];
  /** OSRM's own stamp of the map data (the OSM timestamp of the extract), from the first answer that has one. */
  readonly dataVersion: string | null;
}

const isAbort = (error: unknown): boolean => isRecord(error) && error.name === 'AbortError';

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text(); // an abort lands here as AbortError and is the caller's timeout
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type OsrmReply =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | { readonly kind: 'no_answer'; readonly reason: 'timeout' | 'unreachable' };

async function fetchOsrm(url: string, options: RoutePairsOptions): Promise<OsrmReply> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.fetchFn(url, { signal: controller.signal, headers: { accept: 'application/json' } });
    return { kind: 'answer', status: response.status, body: await readJson(response) };
  } catch (error) {
    return { kind: 'no_answer', reason: isAbort(error) ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

async function askOsrm(url: string, options: RoutePairsOptions): Promise<OsrmInterpretation> {
  const reply = await fetchOsrm(url, options);
  return reply.kind === 'answer' ? interpretOsrmAnswer(reply.status, reply.body) : unavailable(reply.reason);
}

interface PairAnswer {
  readonly result: RouteResult;
  readonly dataVersion: string | null;
}

function answerFor(id: string, found: OsrmInterpretation): PairAnswer {
  if (found.kind === 'unavailable') return { result: { id, kind: 'unavailable', reason: found.reason }, dataVersion: null };
  const { durationSeconds, distanceMeters, snapMeters, dataVersion } = found;
  return { result: { id, kind: 'route', durationSeconds, distanceMeters, snapMeters }, dataVersion };
}

/** Routes the pairs, a few at a time. Never throws; a pair that failed says why and the others go on. */
export async function routePairs(pairs: readonly RoutePair[], options: RoutePairsOptions): Promise<RoutePairsOutcome> {
  const startedAt = options.now();
  const answers = await mapWithConcurrency(pairs, options.concurrency, async (pair) => {
    const late = options.now() - startedAt > options.deadlineMs;
    return answerFor(pair.id, late ? unavailable('timeout') : await askOsrm(routeUrl(options.baseUrl, pair), options));
  });
  const dataVersion = answers.find((answer) => answer.dataVersion !== null)?.dataVersion ?? null;
  return { results: answers.map((answer) => answer.result), dataVersion };
}

// -- /table, the sim lane's way of asking -------------------------------------

export interface RoutePairsTableOptions extends RoutePairsOptions {
  /** Destinations per /table request; never more than TABLE_DESTINATIONS_PER_CALL. */
  readonly tableDestinations?: number;
}

/** One /table request: a source, its distinct destinations, and the input pairs each destination answers. */
interface TableBlock {
  readonly source: GeoPoint;
  readonly destinations: GeoPoint[];
  /** Per destination, the indices of the input pairs it answers. */
  readonly pairsAt: number[][];
}

/** Groups by the coordinates as OSRM receives them, so two pairs that would send the same URL share a cell. */
function tableBlocks(pairs: readonly RoutePair[], perCall: number): TableBlock[] {
  const bySource = new Map<string, { source: GeoPoint; destinations: Map<string, { point: GeoPoint; pairs: number[] }> }>();
  pairs.forEach((pair, index) => {
    const sourceKey = lonLat(pair.from);
    let group = bySource.get(sourceKey);
    if (!group) {
      group = { source: pair.from, destinations: new Map() };
      bySource.set(sourceKey, group);
    }
    const destinationKey = lonLat(pair.to);
    const destination = group.destinations.get(destinationKey);
    if (destination) destination.pairs.push(index);
    else group.destinations.set(destinationKey, { point: pair.to, pairs: [index] });
  });
  const blocks: TableBlock[] = [];
  for (const group of bySource.values()) {
    const destinations = [...group.destinations.values()];
    for (let start = 0; start < destinations.length; start += perCall) {
      const chunk = destinations.slice(start, start + perCall);
      blocks.push({ source: group.source, destinations: chunk.map((d) => d.point), pairsAt: chunk.map((d) => d.pairs) });
    }
  }
  return blocks;
}

/** What one block gave: a cell per destination, or the destinations to ask again one by one with /route. */
type TableCell =
  | { readonly kind: 'answered'; readonly found: OsrmInterpretation }
  | { readonly kind: 'ask_route' };

interface TableReading {
  readonly cells: readonly TableCell[];
  readonly dataVersion: string | null;
}

const ASK_ROUTE: TableCell = { kind: 'ask_route' };
const tableRow = (value: unknown, width: number): readonly unknown[] | null => {
  const row: unknown = Array.isArray(value) ? value[0] : undefined;
  return Array.isArray(row) && row.length === width ? row : null;
};

function readTableCell(duration: unknown, distance: unknown, sourceSnap: number, destinationSnap: unknown): TableCell {
  if (!isNonNegative(destinationSnap)) return ASK_ROUTE;
  if (duration === null && distance === null) return { kind: 'answered', found: unavailable('no_route') };
  if (!isNonNegative(duration) || !isNonNegative(distance)) return ASK_ROUTE;
  return {
    kind: 'answered',
    found: { kind: 'route', durationSeconds: duration, distanceMeters: distance, snapMeters: [sourceSnap, destinationSnap], dataVersion: null },
  };
}

/**
 * Reads a /table reply for `width` destinations. Only an answer that never came,
 * or a server error, fails the block outright, as it would fail every /route
 * request; OSRM refusing the table (a point off the road fails the whole request
 * with NoSegment), a shape it should not have, or a cell it cannot read sends
 * those pairs back to /route, so each keeps the exact reason it has always had.
 */
function readTable(reply: OsrmReply, width: number): TableReading {
  const everyCell = (cell: TableCell): TableReading => ({ cells: Array.from({ length: width }, () => cell), dataVersion: null });
  if (reply.kind === 'no_answer') return everyCell({ kind: 'answered', found: unavailable(reply.reason) });
  const { status, body } = reply;
  if (status >= 500) return everyCell({ kind: 'answered', found: unavailable('service_error') });
  if (!isRecord(body) || body.code !== 'Ok' || status !== 200) return everyCell(ASK_ROUTE);
  const durations = tableRow(body.durations, width);
  const distances = tableRow(body.distances, width);
  const source: unknown = Array.isArray(body.sources) ? body.sources[0] : undefined;
  const sourceSnap = isRecord(source) ? source.distance : undefined;
  const destinations = Array.isArray(body.destinations) && body.destinations.length === width ? body.destinations : null;
  if (!durations || !distances || !destinations || !isNonNegative(sourceSnap)) return everyCell(ASK_ROUTE);
  const version = body.data_version;
  return {
    cells: destinations.map((destination: unknown, n) =>
      readTableCell(durations[n], distances[n], sourceSnap, isRecord(destination) ? destination.distance : undefined)),
    dataVersion: typeof version === 'string' && version !== '' ? version : null,
  };
}

/**
 * Routes the pairs with /table: one request per source and up to
 * TABLE_DESTINATIONS_PER_CALL destinations, a few requests at a time. Each pair
 * gets exactly the answer routePairs would give it, in input order: the numbers
 * are OSRM's own, unrounded, the snaps are the source's and that destination's,
 * and a pair /table could not answer is asked with /route on the same engine.
 * Never throws.
 */
export async function routePairsTable(pairs: readonly RoutePair[], options: RoutePairsTableOptions): Promise<RoutePairsOutcome> {
  const startedAt = options.now();
  const perCall = Math.max(1, Math.min(Math.floor(options.tableDestinations ?? TABLE_DESTINATIONS_PER_CALL), TABLE_DESTINATIONS_PER_CALL));
  const blocks = tableBlocks(pairs, perCall);
  const readings = await mapWithConcurrency(blocks, options.concurrency, async (block): Promise<TableReading> => {
    const late = options.now() - startedAt > options.deadlineMs;
    const reply: OsrmReply = late
      ? { kind: 'no_answer', reason: 'timeout' }
      : await fetchOsrm(tableUrl(options.baseUrl, block.source, block.destinations), options);
    return readTable(reply, block.destinations.length);
  });

  const results = new Array<RouteResult | undefined>(pairs.length);
  const askAgain: number[] = [];
  blocks.forEach((block, b) => {
    readings[b].cells.forEach((cell, n) => {
      for (const index of block.pairsAt[n]) {
        if (cell.kind === 'ask_route') askAgain.push(index);
        else results[index] = answerFor(pairs[index].id, cell.found).result;
      }
    });
  });
  const tableVersion = readings.find((reading) => reading.dataVersion !== null)?.dataVersion ?? null;
  if (askAgain.length === 0) return { results: results as RouteResult[], dataVersion: tableVersion };

  askAgain.sort((a, b) => a - b);
  const remaining = Math.max(1_000, options.deadlineMs - (options.now() - startedAt));
  const byRoute = await routePairs(askAgain.map((index) => pairs[index]), { ...options, deadlineMs: remaining });
  askAgain.forEach((index, n) => { results[index] = byRoute.results[n]; });
  return { results: results as RouteResult[], dataVersion: tableVersion ?? byRoute.dataVersion };
}

/** The ids of pairs the engine could not route - the set a fallback engine is asked for. */
export function unroutedIds(outcome: RoutePairsOutcome): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const result of outcome.results) {
    if (result.kind === 'unavailable') ids.add(result.id);
  }
  return ids;
}

/**
 * Overlays a fallback outcome onto a primary one: a pair the primary routed keeps
 * the primary's answer, a pair it could not route takes the fallback's (routed or
 * not). The order follows the primary.
 */
export function mergeRouteResults(primary: RoutePairsOutcome, fallback: RoutePairsOutcome): readonly RouteResult[] {
  const replacement = new Map<string, RouteResult>();
  for (const result of fallback.results) replacement.set(result.id, result);
  return primary.results.map((result) =>
    result.kind === 'unavailable' ? replacement.get(result.id) ?? result : result,
  );
}

export interface RoutePairsWithFallbackOptions extends RoutePairsTableOptions {
  /** A second engine for the pairs the first could not route. Undefined, or equal to baseUrl, means no fallback. */
  readonly fallbackBaseUrl?: string;
  /**
   * How the primary engine is asked: 'route' (one request per pair, the default)
   * or 'table' (routePairsTable, the sim lane's osrm-sim). The fallback is always
   * asked with /route: it is the gateway, which forwards /route and nothing else.
   */
  readonly primary?: 'route' | 'table';
}

export interface FallbackOutcome extends RoutePairsOutcome {
  /** How many pairs the fallback engine was asked for. */
  readonly fallbackAsked: number;
  /** The primary engine's own data_version, before the fallback's can stand in for a missing one. */
  readonly primaryDataVersion: string | null;
  /** The ids whose answer (route or not) came from the fallback engine. */
  readonly fallbackAnsweredIds: ReadonlySet<string>;
}

/**
 * Routes against the primary engine, then asks a fallback engine only for the
 * pairs the primary left unavailable (for any reason), inside whatever remains of
 * the deadline. The fallback's data_version is used only when the primary had
 * none. With no fallback, or nothing unrouted, this is routePairs.
 */
export async function routePairsWithFallback(
  pairs: readonly RoutePair[],
  options: RoutePairsWithFallbackOptions,
): Promise<FallbackOutcome> {
  const startedAt = options.now();
  const primary = options.primary === 'table' ? await routePairsTable(pairs, options) : await routePairs(pairs, options);
  const { fallbackBaseUrl } = options;
  if (fallbackBaseUrl === undefined || fallbackBaseUrl === options.baseUrl) return { ...primary, fallbackAsked: 0, primaryDataVersion: primary.dataVersion, fallbackAnsweredIds: new Set() };
  const need = unroutedIds(primary);
  if (need.size === 0) return { ...primary, fallbackAsked: 0, primaryDataVersion: primary.dataVersion, fallbackAnsweredIds: new Set() };
  const remaining = Math.max(1_000, options.deadlineMs - (options.now() - startedAt));
  const fallback = await routePairs(
    pairs.filter((pair) => need.has(pair.id)),
    { ...options, baseUrl: fallbackBaseUrl, deadlineMs: remaining },
  );
  return {
    results: mergeRouteResults(primary, fallback),
    dataVersion: primary.dataVersion ?? fallback.dataVersion,
    fallbackAsked: need.size,
    primaryDataVersion: primary.dataVersion,
    fallbackAnsweredIds: need,
  };
}


// -- The answer, as the browser reads it --------------------------------------

export type RouterFailure = RouteRefusalReason | 'function_unreachable' | 'bad_answer';

export type RouteBatchAnswer =
  | {
    readonly ok: true;
    readonly dataVersion: string | null;
    readonly results: readonly RouteResult[];
    /** How many pairs the function takes in the next call (max_pairs); absent from a function that does not say. */
    readonly maxPairs?: number;
    /** How many results came from the server's shared cache (sim lane); absent from a function that does not say. */
    readonly cached?: number;
  }
  | { readonly ok: false; readonly reason: RouterFailure };

function readResult(value: unknown): RouteResult | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  if (value.kind === 'unavailable') {
    const known = (ROUTE_FAILURE_REASONS as readonly unknown[]).includes(value.reason);
    return known ? { id: value.id, kind: 'unavailable', reason: value.reason as RouteFailureReason } : null;
  }
  const snap = value.snapMeters;
  const snapped = Array.isArray(snap) && snap.length === 2 && isNonNegative(snap[0]) && isNonNegative(snap[1]);
  if (value.kind !== 'route' || !snapped || !isNonNegative(value.durationSeconds) || !isNonNegative(value.distanceMeters)) return null;
  return {
    id: value.id,
    kind: 'route',
    durationSeconds: value.durationSeconds,
    distanceMeters: value.distanceMeters,
    snapMeters: [snap[0] as number, snap[1] as number],
  };
}

function readSuccess(body: Record<string, unknown>): RouteBatchAnswer {
  const version = body.data_version;
  const versionOk = version === undefined || version === null || typeof version === 'string';
  if (!versionOk || !Array.isArray(body.results)) return { ok: false, reason: 'bad_answer' };
  const results = body.results.map(readResult);
  if (results.some((result) => result === null)) return { ok: false, reason: 'bad_answer' };
  const answer = { ok: true as const, dataVersion: typeof version === 'string' ? version : null, results: results as RouteResult[] };
  // A max_pairs the browser cannot use is ignored, never a reason to throw the routes away.
  const maxPairs = body.max_pairs;
  const usable = typeof maxPairs === 'number' && Number.isInteger(maxPairs) && maxPairs >= 1 && maxPairs <= MAX_SIM_PAIRS_PER_CALL;
  const withMax = usable ? { ...answer, maxPairs } : answer;
  // Same rule for `cached`: an impossible count reads as absent, never as a reason to drop the routes.
  const cached = body.cached;
  const cachedOk = typeof cached === 'number' && Number.isInteger(cached) && cached >= 0 && cached <= results.length;
  return cachedOk ? { ...withMax, cached } : withMax;
}

function reasonForStatus(status: number): RouterFailure {
  if (status === 401) return 'not_authenticated';
  if (status === 403) return 'no_company';
  if (status === 405) return 'method_not_allowed';
  if (status === 413) return 'too_large';
  if (status === 400) return 'invalid_request';
  return status >= 500 ? 'server_error' : 'bad_answer';
}

/** Reads the function's answer. A body that is not exactly the contract is bad_answer, never half-used. */
export function parseRouteResponse(status: number, body: unknown): RouteBatchAnswer {
  if (isRecord(body) && body.ok === true) return readSuccess(body);
  const reason = isRecord(body) ? body.reason : undefined;
  if ((ROUTE_REFUSAL_REASONS as readonly unknown[]).includes(reason)) {
    return { ok: false, reason: reason as RouteRefusalReason };
  }
  return { ok: false, reason: reasonForStatus(status) };
}
