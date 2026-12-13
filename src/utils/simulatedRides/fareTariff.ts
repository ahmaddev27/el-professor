import { toCents } from '../money';
import { operatingDayStartIn } from './period';

/**
 * The fare tariff of a calendar month (owner, 01.12.2026): measured from the
 * company's own real, completed, non-simulated trips, never from a figure.
 *
 * A simulated fare is `max(minFare, base + perKm × km + perMin × minutes) × noise` (the floor comes before the noise since 4.7.0, so a floored fare spreads over minFare × [0,90; 1,12]).
 * Until this module the four numbers were constants (4 + 1,15/km + 0,25/min,
 * at least 7). They are now fitted to the trips the company actually drove:
 *
 * - **Window**, one rule for every month: the simulated month and the 5
 *   calendar months before it, by the ride's start instant (`start_at`), cut
 *   at midnight in Europe/Berlin.
 * - **Sample**: a row counts only when it is not simulated, completed and not
 *   cancelled, has both instants with the end after the start, starts inside
 *   the window, has a fare of more than 0 cents and more than 0 km, and is at
 *   most `TARIFF_MAX_KM` and `TARIFF_MAX_MINUTES` long. Every condition is
 *   checked here again, whatever the query returned. The duration comes from
 *   the two instants only, never from `trip_date` and a time-of-day string.
 * - **Fit**: least absolute deviations by iteratively reweighted least squares
 *   (`fitLad`), so a mistyped fare cannot pull the line the way it pulls a
 *   least-squares fit. The minimum fare is the 5th percentile of the usable
 *   fares, nearest rank. The printed values are the applied values: base to
 *   the cent, the two rates to a tenth of a cent.
 * - **Fallback, said out loud**: below `TARIFF_MIN_SAMPLE` usable trips, a fit
 *   that is not finite or has a negative parameter, or no rows read at all, the
 *   month uses `STANDARD_FARE_TARIFF` unchanged and its record says why.
 *   A parameter is never clamped to make a fit pass, and nothing is extrapolated.
 * - **Noise band**: unchanged, 0,90 to 1,12 per ride (centred on 1,01). It is
 *   today's band and is not measured; only the four tariff numbers are.
 *
 * What it never reads, and why: the gap between Uber's turnover and the fares
 * is shown, never closed (CLAUDE.md, the simulator's calendar month). This
 * module reads no Uber figure, no company share, no tip, no cash, no earnings
 * column, and imports nothing that does; the tariff is never scaled, clamped
 * or iterated towards the imported turnover or the turnover plus the share.
 * `fareTariffBoundary.test.ts` holds both rules against this file's source.
 */

export interface FareTariff {
  /** Euros per ride. */
  base: number;
  /** Euros per kilometre. */
  perKm: number;
  /** Euros per minute. */
  perMin: number;
  /** The least a completed ride costs, euros. */
  minFare: number;
}

/** Today's constants, kept as the declared fallback. The weeks generator never leaves them. */
export const STANDARD_FARE_TARIFF: Readonly<FareTariff> = Object.freeze({ base: 4, perKm: 1.15, perMin: 0.25, minFare: 7 });

/** Usable trips below which no tariff is measured. */
export const TARIFF_MIN_SAMPLE = 200;
/** Calendar months before the simulated one that the window reaches back. */
export const TARIFF_MONTHS_BEFORE = 5;
/** A trip longer than this is a typing error, not a tariff point. */
export const TARIFF_MAX_KM = 200;
/** Twelve hours, the shift recommendation's `MAX_RIDE_MINUTES`. */
export const TARIFF_MAX_MINUTES = 720;
/** The minimum fare is this percentile of the usable fares. */
export const TARIFF_MIN_FARE_PERCENTILE = 5;
/** The window is cut at midnight in this zone (the owner's rule, for every month). */
export const TARIFF_TIME_ZONE = 'Europe/Berlin';

/** The Uber export's header of the distance, read out of the stored import row. */
export const TARIFF_KM_KEY = 'Kilometer';

/**
 * The columns the loader selects. The distance has no column of its own, so
 * one key is read out of the imported row; the whole row is never selected.
 */
export const TARIFF_TRIP_COLUMNS =
  `id, trip_date, start_at, end_at, price_amount, trip_status, is_canceled, is_simulated, km:raw_data_json->>${TARIFF_KM_KEY}`;

export interface TariffTripRow {
  id: string;
  trip_date: string;
  start_at: string | null;
  end_at: string | null;
  price_amount: number | string | null;
  km: number | string | null;
  trip_status: string | null;
  is_canceled: boolean | null;
  is_simulated: boolean | null;
}

export interface TariffWindow {
  /** First day of the window, `YYYY-MM-DD`. */
  firstDay: string;
  /** Last day of the simulated month, `YYYY-MM-DD`. */
  lastDay: string;
  timeZone: string;
  /** Midnight starting `firstDay`, inclusive. */
  fromMs: number;
  /** Midnight after `lastDay`, exclusive. */
  toMs: number;
  /** The `trip_date` span to query: two days either side, cut exactly by `start_at` here. */
  query: { from: string; to: string };
}

/** How many rows each condition left out; a row counts in the first one it fails. */
export interface TariffExclusions {
  simulated: number;
  notCompleted: number;
  noTimes: number;
  outsideWindow: number;
  fareUnreadable: number;
  kmUnreadable: number;
  overCap: number;
}

export interface TariffSample { id: string; km: number; minutes: number; fareCents: number }

export interface TariffRead { samples: TariffSample[]; excluded: TariffExclusions }

/** The window as a record prints it. */
export type TariffWindowText = Pick<TariffWindow, 'firstDay' | 'lastDay' | 'timeZone'>;

interface MeasuredBasis { trips: number; window: TariffWindowText; excluded: TariffExclusions }

/**
 * What the company's real completed trips in the window cost (13.12.2026): the
 * mean, and the middle half of them (25th to 75th percentile), in cents. It is
 * a measurement of the trips the tariff was fitted on and nothing else; the
 * calendar month reads it to decide how many rides a gross month holds (the
 * owner's "fewer, dearer rides"), and a reader holds the month's average fare
 * against it.
 */
export interface FareBand {
  meanCents: number;
  lowCents: number;
  highCents: number;
}

/** The percentiles that bound the band. */
export const FARE_BAND_LOW_PERCENTILE = 25;
export const FARE_BAND_HIGH_PERCENTILE = 75;

export type FareTariffRecord =
  | ({ source: 'measured'; tariff: FareTariff; method: 'lad_irls'; fareBand: FareBand } & MeasuredBasis)
  | ({ source: 'standard'; tariff: FareTariff; reason: 'too_few_trips' | 'implausible_fit' } & MeasuredBasis)
  | { source: 'standard'; tariff: FareTariff; reason: 'not_read'; trips: null; window: null; excluded: null };

/** Why a month runs on the standard tariff. */
export type StandardTariffReason = Extract<FareTariffRecord, { source: 'standard' }>['reason'];

// ── Window ──────────────────────────────────────────────────────────────────

const civil = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const shiftDay = (day: string, days: number): string =>
  civil(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10) + days));

function midnight(day: string): number {
  const start = operatingDayStartIn(day, TARIFF_TIME_ZONE, 0);
  // Midnight is a unique reading in Europe/Berlin (the clocks move at 02:00 and 03:00).
  if (start.kind !== 'ok') throw new Error(`fareTariff: midnight of ${day} is not one instant in ${TARIFF_TIME_ZONE}`);
  return start.ms;
}

/** The simulated month and the 5 before it; null for a month that is not 1..12. */
export function tariffWindow(year: number, month: number): TariffWindow | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  const firstDay = civil(Date.UTC(year, month - 1 - TARIFF_MONTHS_BEFORE, 1));
  const nextDay = civil(Date.UTC(year, month, 1));
  const lastDay = civil(Date.UTC(year, month, 0));
  return {
    firstDay, lastDay, timeZone: TARIFF_TIME_ZONE,
    fromMs: midnight(firstDay), toMs: midnight(nextDay),
    query: { from: shiftDay(firstDay, -2), to: shiftDay(lastDay, 2) },
  };
}

// ── Reading ─────────────────────────────────────────────────────────────────

const instant = (text: string | null): number | null => {
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
};

/** `returnCheck/parse.ts`'s `parseKilometres`, copied so this module imports no import-parser code. */
function kilometres(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value).trim();
  if (!/^\d+(?:[.,]\d+)?$/.test(text)) return null;
  const km = Number(text.replace(',', '.'));
  return Number.isFinite(km) ? km : null;
}

function fareCents(value: number | string | null): number | null {
  if (value === null || value === undefined) return null;
  try {
    const cents = toCents(value);
    return cents > 0 ? cents : null;
  } catch {
    return null;
  }
}

type Verdict = { sample: TariffSample } | { excluded: keyof TariffExclusions };

function judge(row: TariffTripRow, window: TariffWindow): Verdict {
  if (row.is_simulated !== false) return { excluded: 'simulated' };
  if (row.is_canceled === true || row.trip_status !== 'completed') return { excluded: 'notCompleted' };
  const start = instant(row.start_at);
  const end = instant(row.end_at);
  if (start === null || end === null || end <= start) return { excluded: 'noTimes' };
  if (start < window.fromMs || start >= window.toMs) return { excluded: 'outsideWindow' };
  const cents = fareCents(row.price_amount);
  if (cents === null) return { excluded: 'fareUnreadable' };
  const km = kilometres(row.km);
  if (km === null || km <= 0) return { excluded: 'kmUnreadable' };
  const minutes = (end - start) / 60_000;
  if (km > TARIFF_MAX_KM || minutes > TARIFF_MAX_MINUTES) return { excluded: 'overCap' };
  return { sample: { id: row.id, km, minutes, fareCents: cents } };
}

const noExclusions = (): TariffExclusions =>
  ({ simulated: 0, notCompleted: 0, noTimes: 0, outsideWindow: 0, fareUnreadable: 0, kmUnreadable: 0, overCap: 0 });

/** Every row judged again, whatever the query filtered; the samples sorted by id, so no sum depends on the query's order. */
export function readTariffTrips(rows: readonly TariffTripRow[], window: TariffWindow): TariffRead {
  const samples: TariffSample[] = [];
  const excluded = noExclusions();
  for (const row of rows) {
    const verdict = judge(row, window);
    if ('sample' in verdict) samples.push(verdict.sample);
    else excluded[verdict.excluded] += 1;
  }
  samples.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { samples, excluded };
}

// ── Fit ─────────────────────────────────────────────────────────────────────

/** base, perKm, perMin in euros. */
export type Line = [number, number, number];

const IRLS_MAX_ITERATIONS = 200;
const IRLS_TOLERANCE = 1e-9;
/** The smallest residual a weight is taken of, in euros, so an exact point does not divide by zero. */
const IRLS_RESIDUAL_FLOOR = 1e-6;

/** Solves a 3×3 system by Gaussian elimination with partial pivoting; null when it is singular. */
function solve3(matrix: readonly number[][], rhs: readonly number[]): Line | null {
  const a = matrix.map((row, i) => [...row, rhs[i]]);
  const scale = Math.max(...a.flatMap(row => row.slice(0, 3).map(Math.abs)));
  for (let col = 0; col < 3; col += 1) {
    let pivot = col;
    for (let r = col + 1; r < 3; r += 1) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    if (!(Math.abs(a[pivot][col]) > scale * 1e-12)) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    for (let r = col + 1; r < 3; r += 1) {
      const f = a[r][col] / a[col][col];
      for (let c = col; c < 4; c += 1) a[r][c] -= f * a[col][c];
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r -= 1) {
    let sum = a[r][3];
    for (let c = r + 1; c < 3; c += 1) sum -= a[r][c] * x[c];
    x[r] = sum / a[r][r];
  }
  return [x[0], x[1], x[2]];
}

const euros = (s: TariffSample): number => s.fareCents / 100;

/** The weighted least-squares line through the samples. */
function weightedLine(samples: readonly TariffSample[], weights: readonly number[]): Line | null {
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const v = [0, 0, 0];
  samples.forEach((s, i) => {
    const x = [1, s.km, s.minutes];
    for (let r = 0; r < 3; r += 1) {
      v[r] += weights[i] * x[r] * euros(s);
      for (let c = 0; c < 3; c += 1) m[r][c] += weights[i] * x[r] * x[c];
    }
  });
  return solve3(m, v);
}

const predict = (line: Line, s: TariffSample): number => line[0] + line[1] * s.km + line[2] * s.minutes;

/** Least absolute deviations by IRLS, started from ordinary least squares; null when a step is singular. */
export function fitLad(samples: readonly TariffSample[]): Line | null {
  let line = weightedLine(samples, samples.map(() => 1));
  for (let i = 0; line && i < IRLS_MAX_ITERATIONS; i += 1) {
    const current: Line = line;
    const weights = samples.map(s => 1 / Math.max(Math.abs(euros(s) - predict(current, s)), IRLS_RESIDUAL_FLOOR));
    const next = weightedLine(samples, weights);
    if (!next) return null;
    line = next;
    if (next.every((p, k) => Math.abs(p - current[k]) < IRLS_TOLERANCE)) break;
  }
  return line;
}

/** Nearest-rank percentile of the sample fares, in cents. */
function percentileCents(samples: readonly TariffSample[], percentile: number): number {
  const sorted = samples.map(s => s.fareCents).sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[rank - 1];
}

// ── The record ──────────────────────────────────────────────────────────────

const roundTo = (value: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

const plausible = (line: Line | null): line is Line =>
  line !== null && line.every(Number.isFinite) && line.every(p => p >= 0);

/** No rows were read for the month: the standard tariff, and the record says so. */
export function notReadFareTariff(): FareTariffRecord {
  return { source: 'standard', tariff: { ...STANDARD_FARE_TARIFF }, reason: 'not_read', trips: null, window: null, excluded: null };
}

/** The month's tariff from the rows the loader read (`loadTariffTripRows`). */
export function measureFareTariff(input: { rows: readonly TariffTripRow[]; year: number; month: number }): FareTariffRecord {
  const window = tariffWindow(input.year, input.month);
  if (!window) return notReadFareTariff();
  const { samples, excluded } = readTariffTrips(input.rows, window);
  const basis: MeasuredBasis = {
    trips: samples.length, excluded,
    window: { firstDay: window.firstDay, lastDay: window.lastDay, timeZone: window.timeZone },
  };
  const standard = { source: 'standard' as const, tariff: { ...STANDARD_FARE_TARIFF } };
  if (samples.length < TARIFF_MIN_SAMPLE) return { ...standard, reason: 'too_few_trips', ...basis };
  const line = fitLad(samples);
  if (!plausible(line)) return { ...standard, reason: 'implausible_fit', ...basis };
  const tariff: FareTariff = {
    base: roundTo(line[0], 2), perKm: roundTo(line[1], 3), perMin: roundTo(line[2], 3),
    minFare: percentileCents(samples, TARIFF_MIN_FARE_PERCENTILE) / 100,
  };
  return { source: 'measured', tariff, method: 'lad_irls', fareBand: fareBandOf(samples), ...basis };
}

/** The band of the trips the tariff was fitted on; `samples` is never empty here. */
export function fareBandOf(samples: readonly TariffSample[]): FareBand {
  const sum = samples.reduce((n, s) => n + s.fareCents, 0);
  return {
    meanCents: Math.round(sum / samples.length),
    lowCents: percentileCents(samples, FARE_BAND_LOW_PERCENTILE),
    highCents: percentileCents(samples, FARE_BAND_HIGH_PERCENTILE),
  };
}
