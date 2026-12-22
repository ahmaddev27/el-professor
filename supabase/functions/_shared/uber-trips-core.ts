/**
 * The scheduled Uber trips pull: which seven days are due, and a strict reading
 * of Reidey's `GET /api/v1/elprofessor/trips` answer. Decided here and tested
 * without a database or a network.
 *
 * No Deno, `npm:` or `jsr:` import, so vitest runs this file in Node.
 *
 * ## The rules this file is the only place for
 *
 * 1. **"Today" is the Berlin date of (now - 4 h)**, Uber's operating-day start,
 *    and the window is the seven Berlin calendar days `today-7 ... today-1`.
 *    The database's `uber_trip_pull_claim` computes the same date.
 * 2. **A trip's day** (D1) is the date of `dispatched_at` (the order's
 *    transmission to the vehicle, Berlin wall time), else of `ordered_at` when
 *    the ride was cancelled before dispatch. It is the day Uber's own
 *    "Datum der Fahrt" names (measured 09.12.2026: 99.8 % of 14 286 uploaded
 *    rides), and the selection Reidey's route applies. Neither the status nor
 *    the start decides.
 * 3. **Fail closed.** One field that does not match the contract refuses the
 *    whole body: a day with a trip quietly missing reads as a day with no ride.
 *    The problem is a short code, never row content.
 * 4. **One rule, two readers.** `TRIP_CHECKS` and the database's
 *    `app_private.uber_trip_valid` accept and refuse the same trips. The list of
 *    cases both are held to lives once, in `tests/rls/uber-trips-pull.sql`, and
 *    `src/utils/uberTripsValidationParity.test.ts` runs it through this file.
 *    One refusal is this file's alone: a string jsonb cannot hold (U+0000, or
 *    a surrogate without its pair), anywhere in a trip, keys included. Such a
 *    trip never reaches `uber_trip_valid`; the cast to jsonb fails the whole
 *    call first. It is refused here as `trip_text`.
 */
import { addDays, berlinParts } from './abrechnung-schedule-core.ts';

export const TRIPS_WINDOW_DAYS = 7;
const OPERATING_DAY_START_HOURS = 4;

/** The Berlin "today" of the trips pull. */
export function berlinToday(now: Date): string {
  // Wall-clock, not an instant: the database subtracts the four hours from
  // `now() AT TIME ZONE 'Europe/Berlin'`, and the two differ on the change nights.
  const parts = berlinParts(now);
  return parts.minutes < OPERATING_DAY_START_HOURS * 60 ? addDays(parts.day, -1) : parts.day;
}

/** The seven days `today-7 ... today-1`, yesterday first (the claim order). */
export function windowDays(now: Date): { today: string; days: string[] } {
  const today = berlinToday(now);
  const days: string[] = [];
  for (let offset = 1; offset <= TRIPS_WINDOW_DAYS; offset++) days.push(addDays(today, -offset));
  return { today, days };
}

export const DAY_REASONS = [
  'not_generated', 'report_in_progress', 'uber_report_failed', 'uber_report_timeout',
  'no_uber_session', 'no_proxy', 'uber_session_rejected', 'uber_error',
  'unexpected_response', 'bad_request',
] as const;
export type DayReason = typeof DAY_REASONS[number];

/**
 * The statuses the pull has a rule for. Any other word passes the contract
 * (a non-blank string) but has no rule: the day that holds one is held back
 * and settled `unknown_status` (20261209120000), never stored.
 *
 * completed is stored as a completed ride; the five cancellations are stored
 * as a cancellation. The three failed/split words (delivery_failed, failed,
 * fare_split) describe an order that produced no completed ride, so each is
 * stored as a cancellation exactly like the two known cancellations — Storniert,
 * is_canceled true, the fee in Fahrpreis, no clock times, the word kept verbatim
 * in uber_trip_status — and flagged needs_review only for status_suspect, never
 * unknown_status, which the pulled path must not write (20261222120000).
 */
export const KNOWN_TRIP_STATUSES = [
  'completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split',
] as const;
/** A status longer than this, counted in code points as the writer does, breaks the contract. */
export const TRIP_STATUS_MAX_CODEPOINTS = 64;
/** The whitespace set the writer's blank test uses: space, tab, newline, return, form feed, vertical tab. */
const NON_BLANK = /[^ \t\n\r\f\v]/;

export function isRuledTripStatus(status: string): boolean {
  return (KNOWN_TRIP_STATUSES as readonly string[]).includes(status);
}

/**
 * The other statuses Uber documents (REPORT_TYPE_TRIP_ACTIVITY on
 * https://developer.uber.com/docs/vehicles/references/api/v1/vehicle-suppliers/suppliers/performance-based-reports-fleet).
 * They have no rule until the owner says what the word means; the card
 * tells them apart from a word Uber does not document. delivery_failed,
 * failed and fare_split were moved into the ruled set in 20261222120000, so
 * only payment_failed and reserved — neither of which occurs in Reidey's
 * data — remain documented but unruled.
 */
export const DOCUMENTED_UNRULED_STATUSES = [
  'payment_failed', 'reserved',
] as const;

/** A status the writer accepts: a non-blank string of at most 64 code points. */
export function isStorableTripStatus(v: unknown): v is string {
  return typeof v === 'string' && NON_BLANK.test(v) && [...v].length <= TRIP_STATUS_MAX_CODEPOINTS;
}

/** One trip, every key of the contract, as Reidey sent it. */
export interface UberTrip {
  uber_trip_uuid: string;
  uber_driver_uuid: string | null;
  uber_vehicle_uuid: string | null;
  driver_first_name: string | null;
  driver_last_name: string | null;
  plate: string | null;
  service_type: string | null;
  pickup_address: string | null;
  dropoff_address: string | null;
  product_type: string | null;
  payment_method: string | null;
  ordered_at: string | null;
  arrived_at: string | null;
  dispatched_at: string | null;
  started_at: string | null;
  distance_km: number | null;
  status: string;
  vehicle_position_at_dispatch: { lat: number; lon: number } | null;
  fare_cents: number | null;
  rider_total_cents: number | null;
}

export type TripDay =
  | { day: string; ready: true; reportCompletedAt: string }
  | { day: string; ready: false; reason: DayReason };

export interface TripsBody {
  days: TripDay[];
  trips: UberTrip[];
}

export type TripsParse = { ok: true; value: TripsBody } | { ok: false; problem: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WALL = /^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/;
/** A text field holds something: a character outside these six, as the database's regex. */
const CONTENT = /[^ \t\n\r\f\v]/;
/** A UTF-16 surrogate without its pair, which jsonb refuses like U+0000. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Whether jsonb can store a string: no U+0000 and no lone surrogate. */
const storable = (text: string) => !text.includes('\u0000') && !LONE_SURROGATE.test(text);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const UUID_KEYS = ['uber_driver_uuid', 'uber_vehicle_uuid'] as const;
const TEXT_KEYS = [
  'driver_first_name', 'driver_last_name', 'plate', 'service_type', 'pickup_address',
  'dropoff_address', 'product_type', 'payment_method',
] as const;
const WALL_KEYS = ['ordered_at', 'arrived_at', 'dispatched_at', 'started_at'] as const;
const CENT_KEYS = ['fare_cents', 'rider_total_cents'] as const;
const ALL_KEYS = [
  'uber_trip_uuid', ...UUID_KEYS, ...TEXT_KEYS, ...WALL_KEYS, 'distance_km', 'status',
  'vehicle_position_at_dispatch', ...CENT_KEYS,
] as const;

/**
 * The day a trip belongs to (D1): the date of `dispatched_at`, else of
 * `ordered_at`. A ride dispatched 23:55 and started 00:05 belongs to the day it
 * was dispatched. Null when the trip carries neither, or the one it carries is
 * not a wall time, as `app_private.uber_trip_day` answers.
 */
export function tripDay(trip: Pick<UberTrip, 'dispatched_at' | 'ordered_at'>): string | null {
  const text = trip.dispatched_at ?? trip.ordered_at;
  return typeof text === 'string' && isWallTime(text) ? text.slice(0, 10) : null;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * A wall time `YYYY-MM-DD HH:MM:SS` that names a real moment of the calendar:
 * year 1 or later, a real date (no 30 February), hour 00-23, minute and second
 * 00-59. The database's `app_private.uber_trip_wall_ok` is the same rule; a
 * `::timestamp` cast is not, since it takes `24:00:00`.
 */
export function isWallTime(text: string): boolean {
  if (!WALL.test(text)) return false;
  const part = (from: number, to: number) => Number(text.slice(from, to));
  const year = part(0, 4);
  const month = part(5, 7);
  const day = part(8, 10);
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    && part(11, 13) <= 23 && part(14, 16) <= 59 && part(17, 19) <= 59;
}

function validDay(text: string): boolean {
  if (!DAY.test(text)) return false;
  return addDays(text, 0) === text;
}

/** Every calendar day of `from ... to`, in order; null for a reversed or over-long range. */
export function daysOfRange(from: string, to: string): string[] | null {
  if (!validDay(from) || !validDay(to) || to < from) return null;
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    days.push(day);
    if (days.length > 31) return null;
  }
  return days;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDays(raw: unknown, range: string[]): TripDay[] | null {
  if (!Array.isArray(raw) || raw.length !== range.length) return null;
  const out: TripDay[] = [];
  for (let i = 0; i < range.length; i++) {
    const d = raw[i];
    if (!isObject(d) || d.day !== range[i]) return null;
    if (d.ready === true) {
      if (typeof d.report_completed_at !== 'string' || !OFFSET_ISO.test(d.report_completed_at)) return null;
      out.push({ day: range[i], ready: true, reportCompletedAt: d.report_completed_at });
    } else if (d.ready === false) {
      if (typeof d.reason !== 'string' || !(DAY_REASONS as readonly string[]).includes(d.reason)) return null;
      out.push({ day: range[i], ready: false, reason: d.reason as DayReason });
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Whether every string of a JSON value, object keys included, is one jsonb can
 * store. The job hands the whole trip to the writer, a key the contract does
 * not name and the position's own keys included, so every string is read.
 * Walked with a list rather than by recursion, so no nesting depth throws.
 */
function storableInJsonb(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const v = pending.pop();
    if (typeof v === 'string') {
      if (!storable(v)) return false;
    } else if (Array.isArray(v)) {
      for (const item of v) pending.push(item);
    } else if (isObject(v)) {
      for (const [key, item] of Object.entries(v)) {
        if (!storable(key)) return false;
        pending.push(item);
      }
    }
  }
  return true;
}

/** The largest amount in cents a trip may carry, as the database checks it. */
const MAX_CENTS = 999_999_999;
/**
 * A distance is below this many kilometres and has at most six decimals.
 * Reidey reads up to seven digits before the point (its column is
 * decimal(10,3)), so the bound sits above anything it can serve: an
 * impossible distance is stored as Reidey has it, never a refused morning.
 */
const DISTANCE_LIMIT_KM = 10_000_000;
const DISTANCE_SCALE = 1_000_000;

/** A key the trip does not carry reads as null, as the database's `t -> key` does. */
const field = (t: Record<string, unknown>, key: string): unknown => (t[key] === undefined ? null : t[key]);

const isNullOrUuid = (v: unknown) => v === null || (typeof v === 'string' && UUID.test(v));
const isNullOrText = (v: unknown) => v === null || (typeof v === 'string' && CONTENT.test(v));
const isNullOrWall = (v: unknown) => v === null || (typeof v === 'string' && isWallTime(v));
const isNullOrCents = (v: unknown) =>
  v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_CENTS);
// The job sends the database `JSON.stringify` of the number it read, so the
// database reads the shortest decimal of the same double: six decimals there
// are six decimals here, and the scaled value rounds back to itself.
const isNullOrDistance = (v: unknown) => v === null || (
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < DISTANCE_LIMIT_KM
  && Math.round(v * DISTANCE_SCALE) / DISTANCE_SCALE === v
);
const isNullOrPosition = (v: unknown) => v === null || (
  isObject(v) && typeof v.lat === 'number' && Number.isFinite(v.lat) && Math.abs(v.lat) <= 90
  && typeof v.lon === 'number' && Number.isFinite(v.lon) && Math.abs(v.lon) <= 180
);

/** One rule of the contract: its problem code and whether a trip keeps it. */
export type TripCheck = readonly [code: string, holds: (t: Record<string, unknown>) => boolean];

/**
 * The contract's rules, in the order a refusal is named. A trip that is not an
 * object is `trip_shape` before any of these runs. Every rule here has its
 * twin in `app_private.uber_trip_valid`.
 */
export const TRIP_CHECKS: readonly TripCheck[] = [
  ['trip_key_missing', (t) => ALL_KEYS.every((k) => k in t)],
  ['trip_uuid', (t) => typeof t.uber_trip_uuid === 'string' && UUID.test(t.uber_trip_uuid)],
  ['trip_ref_uuid', (t) => UUID_KEYS.every((k) => isNullOrUuid(field(t, k)))],
  ['trip_text', (t) => TEXT_KEYS.every((k) => isNullOrText(field(t, k))) && storableInJsonb(t)],
  ['trip_time', (t) => WALL_KEYS.every((k) => isNullOrWall(field(t, k)))],
  ['trip_distance', (t) => isNullOrDistance(field(t, 'distance_km'))],
  ['trip_status', (t) => isStorableTripStatus(t.status)],
  ['trip_position', (t) => isNullOrPosition(field(t, 'vehicle_position_at_dispatch'))],
  ['trip_cents', (t) => CENT_KEYS.every((k) => isNullOrCents(field(t, k)))],
  ['trip_day', (t) => tripDay({
    dispatched_at: field(t, 'dispatched_at') as string | null,
    ordered_at: field(t, 'ordered_at') as string | null,
  }) !== null],
];

/** A problem code for one trip that does not match the contract, or null. */
export function tripProblem(t: unknown, checks: readonly TripCheck[] = TRIP_CHECKS): string | null {
  if (!isObject(t)) return 'trip_shape';
  for (const [code, holds] of checks) {
    if (!holds(t)) return code;
  }
  return null;
}

function readTrips(raw: unknown, range: string[]): { trips: UberTrip[] } | { problem: string } {
  if (!Array.isArray(raw)) return { problem: 'trips_shape' };
  const inRange = new Set(range);
  const seen = new Set<string>();
  for (const t of raw) {
    const problem = tripProblem(t);
    if (problem) return { problem };
    const trip = t as UberTrip;
    const key = trip.uber_trip_uuid.toLowerCase();
    if (seen.has(key)) return { problem: 'trip_duplicated' };
    seen.add(key);
    const day = tripDay(trip);
    if (day === null || !inRange.has(day)) return { problem: 'trip_day_outside' };
  }
  return { trips: raw as UberTrip[] };
}

/**
 * Reads Reidey's 200 body for `from ... to`. The answer must echo the range and
 * `Europe/Berlin`, name every day once in order, and every trip must match the
 * contract; anything else is `partner_malformed` with a short code.
 */
export function parseTripsBody(body: unknown, from: string, to: string): TripsParse {
  const data = isObject(body) ? body.data : undefined;
  if (!isObject(data)) return { ok: false, problem: 'malformed' };
  if (data.from !== from || data.to !== to) return { ok: false, problem: 'range_mismatch' };
  if (data.time_zone !== 'Europe/Berlin') return { ok: false, problem: 'time_zone' };
  const range = daysOfRange(from, to);
  if (range === null) return { ok: false, problem: 'range_invalid' };
  const days = readDays(data.days, range);
  if (days === null) return { ok: false, problem: 'days_invalid' };
  const read = readTrips(data.trips, range);
  if ('problem' in read) return { ok: false, problem: read.problem };
  return { ok: true, value: { days, trips: read.trips } };
}

/** The trips whose day is one of `days`: the part of the answer a run writes. */
export function tripsOfDays(trips: readonly UberTrip[], days: ReadonlySet<string>): UberTrip[] {
  return trips.filter((t) => {
    const day = tripDay(t);
    return day !== null && days.has(day);
  });
}

/**
 * The vocabulary rule, the twin of `app_private.uber_trip_valid` beyond the
 * contract. Kept apart from `TRIP_CHECKS`: a trip that fails it is still a
 * well-formed answer, so `parseTripsBody` accepts it and only its day is held.
 */
export const TRIP_VOCABULARY_CHECKS: readonly TripCheck[] = [
  ['trip_status_word', (t) => typeof t.status === 'string' && isRuledTripStatus(t.status)],
];

/** One day held for a status without a rule: how many trips carry one, and the first such word. */
export interface HeldDay { readonly count: number; readonly word: string }

/** Per day, the trips whose status has no rule: their count and the first such word in trip order. */
export function unruledStatusByDay(trips: readonly UberTrip[]): Map<string, HeldDay> {
  const held = new Map<string, HeldDay>();
  for (const t of trips) {
    const day = tripDay(t);
    if (day === null || isRuledTripStatus(t.status)) continue;
    const prev = held.get(day);
    held.set(day, { count: (prev?.count ?? 0) + 1, word: prev?.word ?? t.status });
  }
  return held;
}

/** The settle detail of a held day, `<count>|<word>`; a `|` in the word would break the card's parser. */
export function unknownStatusDetail(h: HeldDay): string {
  return `${h.count}|${h.word.replace(/\|/g, ' ')}`;
}

/** What one company's claim splits into: the days held for a word, and what the writer is given for the rest. */
export interface ClaimPartition {
  held: Map<string, HeldDay>;
  restDays: string[];
  from: string;
  to: string;
  readyDays: string[];
  trips: UberTrip[];
}

/**
 * A claimed day that is ready and holds an unruled word is held; a day that
 * is not ready stays `partner_not_ready` (it carries no trips to judge). The
 * writer's range runs from the first to the last day left, and a held day
 * inside it is neither ready nor written.
 */
export function partitionClaim(body: TripsBody, claimed: readonly string[]): ClaimPartition {
  const unruled = unruledStatusByDay(body.trips);
  const ready = new Set(readyAmong(body, new Set(claimed)));
  const held = new Map<string, HeldDay>();
  for (const day of claimed) {
    const h = unruled.get(day);
    if (h && ready.has(day)) held.set(day, h);
  }
  const restDays = claimed.filter((d) => !held.has(d)).sort();
  const rest = new Set(restDays);
  return {
    held, restDays, from: restDays[0] ?? '', to: restDays[restDays.length - 1] ?? '',
    readyDays: readyAmong(body, rest), trips: tripsOfDays(body.trips, rest),
  };
}

/** How an apply error settles the company's days: the writer's vocabulary wall, or a plain failure. */
export function applyErrorOutcome(error: { hint?: string | null } | null | undefined): 'unknown_status' | 'failed' {
  return error?.hint === 'unknown_status' ? 'unknown_status' : 'failed';
}


/** The ready days among `days`: what the writer may write. */
export function readyAmong(body: TripsBody, days: ReadonlySet<string>): string[] {
  return body.days.filter((d) => d.ready && days.has(d.day)).map((d) => d.day);
}

/** Reidey's reason for a day it has not produced, or null for a ready or unknown day. */
export function dayReason(body: TripsBody, day: string): DayReason | null {
  const entry = body.days.find((d) => d.day === day);
  return entry && !entry.ready ? entry.reason : null;
}

/** A run claims nothing more after this long; the worker is stopped at 60 s. */
export const RUN_BUDGET_MS = 35_000;
/** Reidey not answering this often in one run stops the run. */
export const MAX_UNAVAILABLE = 3;

/**
 * Whether the run may claim and fetch another company. Checked before each
 * company's claim: a company the run does not reach is never claimed, so the
 * next tick takes it.
 */
export function mayReachNextCompany(startedAtMs: number, nowMs: number, unavailable: number): boolean {
  return unavailable < MAX_UNAVAILABLE && nowMs - startedAtMs <= RUN_BUDGET_MS;
}

/** What one timed GET returned, the body already read. */
export type TimedAnswer =
  | { kind: 'unavailable' }
  | { kind: 'answer'; status: number; ok: boolean; body: unknown; bodyReadable: boolean };

/**
 * One GET whose timer covers the body as well as the headers. A body that
 * stalls after the headers is aborted with the call, so it cannot outlast the
 * call timeout and the run's budget. A network error, a timeout or an abort
 * while reading is `unavailable`; a body that is not JSON is `bodyReadable:
 * false` and the caller decides what that means for the status.
 */
export async function getWithinTimeout(
  url: URL, init: RequestInit, timeoutMs: number, doFetch: typeof fetch = fetch,
): Promise<TimedAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await doFetch(url, { ...init, signal: controller.signal });
    try {
      return { kind: 'answer', status: answer.status, ok: answer.ok, body: await answer.json(), bodyReadable: true };
    } catch (err) {
      if (controller.signal.aborted || !(err instanceof SyntaxError)) return { kind: 'unavailable' };
      return { kind: 'answer', status: answer.status, ok: answer.ok, body: null, bodyReadable: false };
    }
  } catch {
    return { kind: 'unavailable' };
  } finally {
    clearTimeout(timer);
  }
}

/** Reidey's stable refusal code from an error body, or null; the sentence beside it is not kept. */
export function refusalReasonOf(body: unknown): string | null {
  const reason = (body as { reason?: unknown } | null)?.reason;
  return typeof reason === 'string' && /^[a-z][a-z0-9_]{0,59}$/.test(reason) ? reason : null;
}
