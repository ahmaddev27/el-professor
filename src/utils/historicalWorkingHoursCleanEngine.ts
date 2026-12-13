/**
 * historicalWorkingHoursCleanEngine
 *
 * Phase 1.6: Build vehicle blocks from raw Fahrtenbuch trips.
 * Steps:
 *   A. Normalize rides (full datetime, preserve seconds)
 *   B. Group by vehicle, sort chronologically
 *   C. Chain into preliminary blocks (gap <= maxGapInsideBlockMinutes)
 *   D. Split too-long blocks (best-first recursive: minimize max half, prefer both-fit)
 *   E. Merge short blocks with nearest safe neighbor
 *
 * Pure functions — no React, no Supabase.
 */

import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
// Type-only: the engine names a dictionary key beside its German text and
// never resolves one. See src/i18n/engineMessage.ts.
import type { EngineMessageKey, EngineMessageVars } from '../i18n/engineMessageTypes';
import { localHourMs } from './localDayWindow';
import { NIGHT_PREMIUM_START_HOUR, premiumDaySegments, spanOverlapMs } from './premiumRates';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CleanHistoricalRide {
  tripId: string;
  sourceRowIndex: number | null;
  vehicle: string;
  originalDriverName: string | null;
  originalStartDatetime: string;
  originalEndDatetime: string;
  originalStartMs: number;
  originalEndMs: number;
  durationSec: number;
  rawTrip: FahrtenbuchTrip;
  /**
   * Present = a protected trip (geschützte Fahrt: a driver note references it),
   * stamped by the loader; the value is the trip's `original_driver_id`, which
   * may be null. Absent = an ordinary trip. Set only when present, so a month
   * without protected trips builds exactly the objects it built before.
   */
  protectedOriginalDriverId?: string | null;
}

export interface VehicleBlockRide {
  tripId: string;
  sourceRowIndex: number | null;
  originalStartDatetime: string;
  originalEndDatetime: string;
  originalStartMs: number;
  originalEndMs: number;
  durationSec: number;
  /** As on `CleanHistoricalRide`: present only for a protected trip. */
  protectedOriginalDriverId?: string | null;
}

/**
 * What a block carries when at least one of its rides is protected. A block
 * never holds protected rides of two original drivers, so the first protected
 * ride names the driver for all of them.
 */
export interface HistoricalProtectedMarker {
  originalDriverId: string | null;
  /** The imported name of that driver, for a block carried under it. */
  originalDriverName: string | null;
  tripIds: string[];
}

export type VehicleBlockWarning =
  | 'missing_vehicle'
  | 'missing_time'
  | 'zero_duration'
  | 'negative_duration'
  | 'original_vehicle_overlap'
  | 'short_block'
  | 'long_block';

export type VehicleBlockStatus = 'valid' | 'short' | 'long' | 'invalid';

// ── Lohnart second buckets ────────────────────────────────────────────────────

export interface LohnartSeconds {
  baseSec: number;       // 1000 Std (06:00–23:00, non-night)
  night25Sec: number;    // 1500 N25% (04:00–06:00 and 23:00–00:00; 00:00–04:00 of a block begun at or after 0 Uhr)
  night40Sec: number;    // 1501 N40% (00:00–04:00, night work begun before 0 Uhr, § 3b Abs. 3 Nr. 1)
  sundaySec: number;     // 1510 Son (any time on Sunday, holiday time excluded; plus 00:00–04:00 after a Sunday, § 3b Abs. 3 Nr. 2)
  holidaySec: number;    // Feiertag (public holiday; plus 24.12. and 31.12. from 14:00; plus 00:00–04:00 after a holiday, Abs. 3 Nr. 2)
  holiday150Sec: number; // subset of holidaySec: 24.12. from 14:00, 25.12., 26.12., 01.05. (and 00:00–04:00 after the last three)
  totalSec: number;      // raw block duration
}

/** Returns German national (federal) public holidays for a given year as YYYY-MM-DD strings. */
export function getGermanNationalHolidays(year: number): Set<string> {
  const set = new Set<string>();
  const pad = (n: number) => String(n).padStart(2, '0');
  const add = (y: number, m: number, d: number) => set.add(`${y}-${pad(m)}-${pad(d)}`);

  // Fixed holidays
  add(year, 1, 1);   // Neujahr
  add(year, 5, 1);   // Tag der Arbeit
  add(year, 10, 3);  // Tag der Deutschen Einheit
  add(year, 12, 25); // 1. Weihnachtstag
  add(year, 12, 26); // 2. Weihnachtstag

  // Easter-based holidays (Gauss algorithm)
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;
  const easterMs = Date.UTC(year, easterMonth - 1, easterDay);

  const easterSunday  = new Date(easterMs);
  const goodFriday    = new Date(easterMs - 2 * 86400000);
  const easterMonday  = new Date(easterMs + 1 * 86400000);
  const ascension     = new Date(easterMs + 39 * 86400000);
  const whitMonday    = new Date(easterMs + 50 * 86400000);

  for (const dt of [easterSunday, goodFriday, easterMonday, ascension, whitMonday]) {
    add(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  return set;
}

function msOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): number {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

/**
 * Computes Lohnart-split seconds for an interval [startMs, endMs].
 * All timestamps are Unix ms (UTC). Uses local calendar day boundaries based
 * on wall-clock time (using local Date methods — suitable since Fahrtenbuch
 * datetimes are already local-time strings stored in UTC-offset Supabase timestamps).
 *
 * § 3b Abs. 3 EStG, applied since 09.12.2026 (owner): 00:00–04:00 of a day is
 * 1501 (40 %) only when the block began before that day's 0 Uhr, otherwise it is
 * 1500 (25 %) (Nr. 1); and 00:00–04:00 of the day after a Sunday or a holiday is
 * Sunday or holiday work when the block began before 0 Uhr (Nr. 2), holiday
 * replacing Sunday for those minutes too. A holiday here is a whole calendar day
 * of holiday time (a listed day), so the 24.12. and 31.12. afternoons do not
 * extend; the day after each is a holiday of its own in both tables.
 *
 * "Began" is the start of the block as the caller passes it, or `begunAtMs`
 * when the caller passes one piece of a longer stretch of work (the plan's
 * Stundennachweis cuts its windows at midnight and says when each began). A
 * break long enough to split a shift into two blocks makes the second block
 * begin after midnight, so its 00:00–04:00 is 25 %: the conservative tax
 * reading, which never over-states the tax-free part. That is an assumption for
 * the Steuerberater, and no "reattach after a break" rule is applied. A
 * `begunAtMs` later than `startMs` means nothing and is read as `startMs`.
 */
export function computeLohnartSeconds(
  startMs: number,
  endMs: number,
  holidaySet: Set<string>,
  begunAtMs: number = startMs,
): LohnartSeconds {
  if (endMs <= startMs) return { baseSec: 0, night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0, totalSec: 0 };
  const begunMs = Math.min(begunAtMs, startMs);

  const totalSec = (endMs - startMs) / 1000;
  let baseSec = 0, night25Sec = 0, night40Sec = 0, sundaySec = 0, holidaySec = 0, holiday150Sec = 0;

  // Walk day-by-day (local time) to classify each segment
  const startDate = new Date(startMs);
  // Find local midnight of the start day
  const dayStart = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate(), 0, 0, 0, 0);

  for (let d = dayStart; d.getTime() < endMs; ) {
    const dMs = d.getTime();
    const nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 0, 0, 0, 0);
    const nextDayMs = nextDay.getTime();

    const isSunday  = d.getDay() === 0;
    // Holiday time (premiumRates.ts): the listed days, plus 24.12. and 31.12. from 14:00.
    // Holiday replaces Sunday, so Sunday seconds exclude it.
    const seg = premiumDaySegments(dMs, holidaySet);
    // § 3b Abs. 3: did the block begin before this day's 0 Uhr? Strictly before:
    // a block starting at 00:00:00 did not.
    const begunBeforeThisMidnight = begunMs < dMs;

    // Windows within this local calendar day, as WALL-CLOCK hours.
    //
    // `dMs + N * 3600000` is one hour wrong on each of the two days a year the
    // offset changes, in opposite directions: a spring-forward day is 23 hours,
    // so `midnight + 4h` is local 05:00 and the 00:00-04:00 band swallows an
    // hour of the next one, moving it from 1500 (25 %) into 1501 (40 %); a
    // fall-back day is 25 hours, so it is local 03:00 and the band gives an hour
    // away to 1500 instead. 26 production trips sit on 29.03.2026 and the next
    // transition is 25.10.2026. `localHourMs` answers the instant local hour N
    // begins, whatever the day is worth. The hours themselves are unchanged —
    // both this engine and the Stundennachweis preview open their night band at
    // NIGHT_PREMIUM_START_HOUR (23:00) from the one source in premiumRates.ts
    // (owner, 13.12.2026); choosing that hour is a §3b EStG decision, not a
    // timezone one.
    // N40: 00:00–04:00
    const n40Start = dMs;
    const n40End   = localHourMs(dMs, 4);
    // N25 early: 04:00–06:00
    const n25eStart = localHourMs(dMs, 4);
    const n25eEnd   = localHourMs(dMs, 6);
    // Base: 06:00–23:00
    const baseStart = localHourMs(dMs, 6);
    const baseEnd   = localHourMs(dMs, NIGHT_PREMIUM_START_HOUR);
    // N25 late: 23:00–24:00
    const n25lStart = localHourMs(dMs, NIGHT_PREMIUM_START_HOUR);
    const n25lEnd   = nextDayMs;

    const dayOverlap = msOverlap(startMs, endMs, dMs, nextDayMs);

    const earlyMs = msOverlap(startMs, endMs, n40Start, n40End);
    if (begunBeforeThisMidnight) night40Sec += earlyMs / 1000;
    else night25Sec += earlyMs / 1000;
    night25Sec  += (msOverlap(startMs, endMs, n25eStart, n25eEnd) + msOverlap(startMs, endMs, n25lStart, n25lEnd)) / 1000;
    baseSec     += msOverlap(startMs, endMs, baseStart, baseEnd) / 1000;
    const holidayMs = spanOverlapMs(startMs, endMs, seg.holiday);
    const holiday150Ms = spanOverlapMs(startMs, endMs, seg.holiday150);

    // § 3b Abs. 3 Nr. 2: the 00:00–04:00 minutes of this day that are not
    // already holiday time count for the day before, when that day was a whole
    // holiday (150 or 125) or a Sunday and the block began before 0 Uhr.
    let extHolidayMs = 0;
    let extHoliday150Ms = 0;
    let extSundayMs = 0;
    if (begunBeforeThisMidnight && earlyMs > 0) {
      const prevMs = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, 0, 0, 0, 0).getTime();
      const prevSeg = premiumDaySegments(prevMs, holidaySet);
      const earlyFreeMs = earlyMs - spanOverlapMs(Math.max(startMs, n40Start), Math.min(endMs, n40End), seg.holiday);
      if (prevSeg.holiday?.[0] === prevMs) {
        extHolidayMs = earlyFreeMs;
        if (prevSeg.holiday150?.[0] === prevMs) extHoliday150Ms = earlyFreeMs;
      } else if (new Date(prevMs).getDay() === 0) {
        extSundayMs = earlyFreeMs;
      }
    }

    if (isSunday)  sundaySec  += (dayOverlap - holidayMs - extHolidayMs) / 1000;
    sundaySec     += extSundayMs / 1000;
    holidaySec    += (holidayMs + extHolidayMs) / 1000;
    holiday150Sec += (holiday150Ms + extHoliday150Ms) / 1000;

    d = nextDay;
  }

  return { baseSec, night25Sec, night40Sec, sundaySec, holidaySec, holiday150Sec, totalSec };
}

export interface VehicleBlock {
  blockId: string;
  vehicle: string;
  blockStartMs: number;
  blockEndMs: number;
  blockDurationSec: number;
  rides: VehicleBlockRide[];
  status: VehicleBlockStatus;
  /** @deprecated use status */
  validity: 'valid' | 'invalid';
  warnings: VehicleBlockWarning[];
  /** Only set when status === 'long' */
  longReason?: string;
  /** Lohnart-split seconds for this block */
  lohnart: LohnartSeconds;
  /** Set only when the block holds a protected ride; carried, not planned. */
  protected?: HistoricalProtectedMarker;
}

export interface OriginalOverlapRecord {
  vehicle: string;
  rowA: number | null;
  rowB: number | null;
  startA: string;
  endA: string;
  startB: string;
  endB: string;
  overlapMs: number;
}

export interface BuildVehicleBlocksOptions {
  maxGapInsideBlockMinutes?: number;
  minBlockDurationMinutes?: number;
  maxBlockDurationMinutes?: number;
  shortMergeGapMinutes?: number;
}

export interface PerVehicleSummary {
  vehicle: string;
  rideCount: number;
  blockCount: number;
  blockHours: number;
  shortBlocks: number;
  longBlocks: number;
  originalDataWarnings: number;
}

export interface RowCoverageDiagnostic {
  ridesConsidered: number;
  ridesInBlocks: number;
  uniqueRowsInBlocks: number;
  duplicateRows: number;
  missingRows: number;
  duplicateSourceRows: (number | null)[];
  missingSourceRows: (number | null)[];
}

export interface BuildVehicleBlocksResult {
  blocks: VehicleBlock[];
  options: Required<BuildVehicleBlocksOptions>;
  totalRides: number;
  canceledRides: number;
  consideredRides: number;
  vehicleCount: number;
  validBlockCount: number;
  shortBlockCount: number;
  longBlockCount: number;
  invalidBlockCount: number;
  assignableBlockCount: number;
  totalBlockHours: number;
  avgBlockDurationSec: number;
  shortestBlockSec: number;
  longestBlockSec: number;
  originalOverlaps: OriginalOverlapRecord[];
  perVehicle: PerVehicleSummary[];
  rowCoverage: RowCoverageDiagnostic;
  normalizedRides: CleanHistoricalRide[];
}

// ── Datetime resolution ────────────────────────────────────────────────────────

export function resolveFullDatetime(trip: FahrtenbuchTrip, which: 'start' | 'end'): string {
  const raw = (trip.raw_data_json ?? {}) as Record<string, unknown>;
  const startKeys = ['Uhrzeit des Fahrtbeginns', 'Fahrtbeginn', 'start_datetime', 'StartDatetime', 'Fahrt_Beginn', 'FahrtBeginn'];
  const endKeys   = ['Uhrzeit des Fahrtendes',   'Fahrtende',   'end_datetime',   'EndDatetime',   'Fahrt_Ende',   'FahrtEnde'];
  const candidates = which === 'start' ? startKeys : endKeys;

  for (const key of candidates) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim()) {
      const v = val.trim();
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v)) return v;
      if (/^\d{2}\.\d{2}\.\d{4}\s+\d{2}:\d{2}/.test(v)) {
        const m = v.match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}:\d{2}(?::\d{2})?)$/);
        if (m) return `${m[3]}-${m[2]}-${m[1]}T${m[4]}`;
      }
    }
  }

  const date = trip.trip_date;
  const time = which === 'start' ? trip.start_time : trip.end_time;
  if (!date || !time) return '';
  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(time)) return time;
  const timePart = /^(\d{2}:\d{2}(?::\d{2})?)/.exec(time)?.[1] ?? time;
  return `${date}T${timePart}`;
}

export function parseFullDatetimeMs(dt: string): number {
  if (!dt) return 0;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(dt)) {
    const ms = Date.parse(dt.replace(' ', 'T'));
    return isNaN(ms) ? 0 : ms;
  }
  return 0;
}

// ── Block ID generation ───────────────────────────────────────────────────────

let globalSeq = 0;
function nextBlockId(): string {
  globalSeq++;
  return `blk-${String(globalSeq).padStart(4, '0')}`;
}

// ── Internal building block ────────────────────────────────────────────────────

interface RideChain {
  vehicle: string;
  rides: CleanHistoricalRide[];
}

function chainDurationMs(chain: RideChain): number {
  if (chain.rides.length === 0) return 0;
  const starts = chain.rides.map(r => r.originalStartMs).filter(Boolean);
  const ends   = chain.rides.map(r => r.originalEndMs).filter(Boolean);
  if (starts.length === 0 || ends.length === 0) return 0;
  return Math.max(...ends) - Math.min(...starts);
}

// ── Phase D: best-first recursive split ───────────────────────────────────────
//
// Scoring priority at each split:
//   1. Both halves fit in maxBlockMs  (preferred)
//   2. Minimize max(leftDur, rightDur)
//   3. Maximize gap between the two boundary rides
//   4. Minimize count of resulting short blocks
//
// After picking the best boundary, recursively split both halves.
// A block remains 'long' only when it has a single ride > max or
// every boundary has a timestamp overlap (no safe boundary exists).

function splitChain(chain: RideChain, maxBlockMs: number, minBlockMs: number): RideChain[] {
  if (chainDurationMs(chain) <= maxBlockMs) return [chain];
  if (chain.rides.length <= 1) return [chain];

  const rides = chain.rides;

  interface Candidate {
    idx: number;
    maxDur: number;
    gap: number;
    shortCount: number;
    bothFit: boolean;
  }

  const candidates: Candidate[] = [];

  for (let i = 0; i < rides.length - 1; i++) {
    const prevEnd   = rides[i].originalEndMs;
    const nextStart = rides[i + 1].originalStartMs;
    if (!prevEnd || !nextStart) continue;
    if (prevEnd > nextStart) continue;

    const leftDur  = chainDurationMs({ vehicle: chain.vehicle, rides: rides.slice(0, i + 1) });
    const rightDur = chainDurationMs({ vehicle: chain.vehicle, rides: rides.slice(i + 1) });
    const gap      = nextStart - prevEnd;
    const maxDur   = Math.max(leftDur, rightDur);
    const shortCount =
      (leftDur > 0 && leftDur < minBlockMs ? 1 : 0) +
      (rightDur > 0 && rightDur < minBlockMs ? 1 : 0);

    candidates.push({ idx: i, maxDur, gap, shortCount, bothFit: leftDur <= maxBlockMs && rightDur <= maxBlockMs });
  }

  if (candidates.length === 0) return [chain];

  candidates.sort((a, b) => {
    if (a.bothFit !== b.bothFit) return a.bothFit ? -1 : 1;
    if (a.maxDur !== b.maxDur) return a.maxDur - b.maxDur;
    if (b.gap !== a.gap) return b.gap - a.gap;
    return a.shortCount - b.shortCount;
  });

  const { idx } = candidates[0];
  const left:  RideChain = { vehicle: chain.vehicle, rides: rides.slice(0, idx + 1) };
  const right: RideChain = { vehicle: chain.vehicle, rides: rides.slice(idx + 1) };

  return [
    ...splitChain(left,  maxBlockMs, minBlockMs),
    ...splitChain(right, maxBlockMs, minBlockMs),
  ];
}

// ── Protected rides: one original driver per block ───────────────────────────
//
// Rule preserved (PR 1's Phase 1 rule, owner 06.12.2026): a block never holds
// protected rides of two original drivers, and a block that holds protected
// rides goes whole to that driver. Ordinary rides are untouched by this: a
// chain without a protected ride, or with protected rides of one driver, is
// returned as it came.

/** The key two protected rides are compared by; an unknown driver is its own key. */
export function protectedDriverKey(id: string | null | undefined): string {
  return id ?? '\u0000none';
}

/**
 * Cuts a vehicle's chain of rides wherever the next protected ride belongs to
 * another original driver than a protected ride the current piece already
 * holds. Applied after chaining and before the split and merge steps, which
 * only ever cut further or join across `chainsHoldDifferentProtectedDrivers`.
 */
export function splitRidesByProtectedDriver<T extends { protectedOriginalDriverId?: string | null }>(
  rides: readonly T[],
): T[][] {
  if (rides.length === 0) return [];
  const pieces: T[][] = [];
  let cur: T[] = [];
  let heldKey: string | null = null;
  for (const ride of rides) {
    if (ride.protectedOriginalDriverId !== undefined) {
      const key = protectedDriverKey(ride.protectedOriginalDriverId);
      if (heldKey !== null && key !== heldKey) {
        pieces.push(cur);
        cur = [];
      }
      heldKey = key;
    }
    cur.push(ride);
  }
  pieces.push(cur);
  return pieces;
}

function protectedKeyOfRides(rides: ReadonlyArray<{ protectedOriginalDriverId?: string | null }>): string | null {
  const held = rides.find(r => r.protectedOriginalDriverId !== undefined);
  return held ? protectedDriverKey(held.protectedOriginalDriverId) : null;
}

/** True when both chains hold protected rides, of different original drivers. */
function chainsHoldDifferentProtectedDrivers(a: RideChain, b: RideChain): boolean {
  const ka = protectedKeyOfRides(a.rides);
  const kb = protectedKeyOfRides(b.rides);
  return ka !== null && kb !== null && ka !== kb;
}

// ── Phase E: merge short chains ────────────────────────────────────────────────

function mergeShortChains(
  chains: RideChain[],
  minBlockMs: number,
  maxBlockMs: number,
  maxMergeGapMs: number,
): RideChain[] {
  let arr = [...chains];
  let changed = true;

  while (changed) {
    changed = false;
    for (let i = 0; i < arr.length; i++) {
      if (chainDurationMs(arr[i]) >= minBlockMs) continue;
      if (arr[i].rides.length === 0) continue;

      const shortChain = arr[i];
      const shortStart = Math.min(...shortChain.rides.map(r => r.originalStartMs).filter(Boolean));
      const shortEnd   = Math.max(...shortChain.rides.map(r => r.originalEndMs).filter(Boolean));

      let bestIdx = -1;
      let bestGap = Infinity;

      for (let j = i - 1; j >= 0; j--) {
        if (arr[j].vehicle !== shortChain.vehicle) continue;
        const nEnd   = Math.max(...arr[j].rides.map(r => r.originalEndMs).filter(Boolean));
        const nStart = Math.min(...arr[j].rides.map(r => r.originalStartMs).filter(Boolean));
        const gap = shortStart - nEnd;
        if (gap >= 0 && gap <= maxMergeGapMs && shortEnd - nStart <= maxBlockMs && gap < bestGap
            && !chainsHoldDifferentProtectedDrivers(arr[j], shortChain)) {
          bestGap = gap;
          bestIdx = j;
        }
        break;
      }

      for (let j = i + 1; j < arr.length; j++) {
        if (arr[j].vehicle !== shortChain.vehicle) continue;
        const nEnd   = Math.max(...arr[j].rides.map(r => r.originalEndMs).filter(Boolean));
        const nStart = Math.min(...arr[j].rides.map(r => r.originalStartMs).filter(Boolean));
        const gap = nStart - shortEnd;
        if (gap >= 0 && gap <= maxMergeGapMs && nEnd - shortStart <= maxBlockMs
            && !chainsHoldDifferentProtectedDrivers(arr[j], shortChain)) {
          if (gap < bestGap || (gap === bestGap && bestIdx < i)) { bestGap = gap; bestIdx = j; }
        }
        break;
      }

      if (bestIdx < 0) continue;

      const neighbor = arr[bestIdx];
      const mergedRides = bestIdx < i
        ? [...neighbor.rides, ...shortChain.rides]
        : [...shortChain.rides, ...neighbor.rides];
      const merged: RideChain = { vehicle: shortChain.vehicle, rides: mergedRides };

      const newArr = arr.filter((_, k) => k !== i && k !== bestIdx);
      newArr.splice(Math.min(i, bestIdx), 0, merged);
      arr = newArr;
      changed = true;
      break;
    }
  }

  return arr;
}

/** Holiday set for every calendar year a span touches, so a block running past 31.12. still sees 01.01. */
export function holidaysCoveringSpan(startMs: number, endMs: number): Set<string> {
  const startYear = new Date(startMs).getFullYear();
  const endYear = new Date(Math.max(startMs, endMs)).getFullYear();
  const set = getGermanNationalHolidays(startYear);
  for (let y = startYear + 1; y <= endYear; y++) getGermanNationalHolidays(y).forEach(d => set.add(d));
  return set;
}

// ── Finalize: chain → VehicleBlock ────────────────────────────────────────────

function finalizeBlock(
  chain: RideChain,
  overlapTripIds: Set<string>,
  minBlockMs: number,
  maxBlockMs: number,
): VehicleBlock {
  const vehicle = chain.vehicle;
  const warnings: VehicleBlockWarning[] = [];
  let hasHardWarning = false;

  for (const r of chain.rides) {
    if (!r.vehicle) { warnings.push('missing_vehicle'); hasHardWarning = true; }
    if (!r.originalStartDatetime || !r.originalEndDatetime) {
      if (!warnings.includes('missing_time')) { warnings.push('missing_time'); hasHardWarning = true; }
    }
    if (r.durationSec === 0 && r.originalStartMs > 0) {
      if (!warnings.includes('zero_duration')) { warnings.push('zero_duration'); hasHardWarning = true; }
    }
    if (r.durationSec < 0) {
      if (!warnings.includes('negative_duration')) { warnings.push('negative_duration'); hasHardWarning = true; }
    }
    if (overlapTripIds.has(r.tripId)) {
      if (!warnings.includes('original_vehicle_overlap')) { warnings.push('original_vehicle_overlap'); hasHardWarning = true; }
    }
  }

  const starts = chain.rides.map(r => r.originalStartMs).filter(Boolean);
  const ends   = chain.rides.map(r => r.originalEndMs).filter(Boolean);
  const blockStartMs = starts.length > 0 ? Math.min(...starts) : 0;
  const blockEndMs   = ends.length   > 0 ? Math.max(...ends)   : 0;
  const blockDurMs   = blockStartMs && blockEndMs ? blockEndMs - blockStartMs : 0;
  const blockDurSec  = Math.round(blockDurMs / 1000);

  let longReason: string | undefined;

  if (!hasHardWarning) {
    if (blockDurMs > 0 && blockDurMs < minBlockMs) warnings.push('short_block');
    if (blockDurMs > maxBlockMs) {
      warnings.push('long_block');
      if (chain.rides.length === 1) {
        longReason = 'Einzelfahrt länger als Maximaldauer';
      } else {
        const hasSafeBoundary = chain.rides.some((r, i) => {
          if (i === chain.rides.length - 1) return false;
          const end   = r.originalEndMs;
          const start = chain.rides[i + 1].originalStartMs;
          return end > 0 && start > 0 && end <= start;
        });
        longReason = hasSafeBoundary
          ? 'Keine Trennstelle unter Maximaldauer gefunden'
          : 'Keine sichere Trennstelle gefunden';
      }
    }
  }

  let status: VehicleBlockStatus = 'valid';
  if (hasHardWarning)                        status = 'invalid';
  else if (warnings.includes('long_block'))  status = 'long';
  else if (warnings.includes('short_block')) status = 'short';

  return {
    blockId: nextBlockId(),
    vehicle,
    blockStartMs,
    blockEndMs,
    blockDurationSec: blockDurSec,
    rides: chain.rides.map(r => ({
      tripId: r.tripId,
      sourceRowIndex: r.sourceRowIndex,
      originalStartDatetime: r.originalStartDatetime,
      originalEndDatetime: r.originalEndDatetime,
      originalStartMs: r.originalStartMs,
      originalEndMs: r.originalEndMs,
      durationSec: r.durationSec,
      ...(r.protectedOriginalDriverId !== undefined ? { protectedOriginalDriverId: r.protectedOriginalDriverId } : {}),
    })),
    status,
    validity: hasHardWarning ? 'invalid' : 'valid',
    warnings,
    longReason,
    lohnart: blockStartMs > 0
      ? computeLohnartSeconds(blockStartMs, blockEndMs, holidaysCoveringSpan(blockStartMs, blockEndMs))
      : { baseSec: 0, night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0, totalSec: 0 },
    ...protectedMarkerOfChain(chain),
  };
}

/** `{ protected }` for a chain holding protected rides, `{}` otherwise. */
function protectedMarkerOfChain(chain: RideChain): { protected?: HistoricalProtectedMarker } {
  const own = chain.rides.filter(r => r.protectedOriginalDriverId !== undefined);
  if (own.length === 0) return {};
  return {
    protected: {
      originalDriverId: own[0].protectedOriginalDriverId ?? null,
      originalDriverName: own[0].originalDriverName,
      tripIds: own.map(r => r.tripId),
    },
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

export function buildVehicleBlocksForHistoricalWorkingHours(
  trips: FahrtenbuchTrip[],
  options: BuildVehicleBlocksOptions = {},
): BuildVehicleBlocksResult {
  globalSeq = 0;

  const maxGapMs      = (options.maxGapInsideBlockMinutes ?? 60) * 60_000;
  const minBlockMs    = (options.minBlockDurationMinutes  ?? 60) * 60_000;
  const maxBlockMs    = (options.maxBlockDurationMinutes  ?? 360) * 60_000;
  const maxMergeGapMs = (options.shortMergeGapMinutes     ?? 60) * 60_000;

  const resolvedOptions: Required<BuildVehicleBlocksOptions> = {
    maxGapInsideBlockMinutes: options.maxGapInsideBlockMinutes ?? 60,
    minBlockDurationMinutes:  options.minBlockDurationMinutes  ?? 60,
    maxBlockDurationMinutes:  options.maxBlockDurationMinutes  ?? 360,
    shortMergeGapMinutes:     options.shortMergeGapMinutes     ?? 60,
  };

  const totalRides    = trips.length;
  const canceledRides = trips.filter(t => t.is_canceled).length;

  // A. Normalize
  const rides: CleanHistoricalRide[] = [];
  for (const trip of trips) {
    if (trip.is_canceled) continue;
    const vehicle = (trip.car_identifier ?? '').trim();
    const startDt = resolveFullDatetime(trip, 'start');
    const endDt   = resolveFullDatetime(trip, 'end');
    const startMs = parseFullDatetimeMs(startDt);
    const endMs   = parseFullDatetimeMs(endDt);
    rides.push({
      tripId: trip.id,
      sourceRowIndex: trip.source_row_index ?? null,
      vehicle,
      originalDriverName: trip.original_driver_name ?? null,
      originalStartDatetime: startDt,
      originalEndDatetime: endDt,
      originalStartMs: startMs,
      originalEndMs: endMs,
      durationSec: startMs > 0 && endMs > 0 ? Math.round((endMs - startMs) / 1000) : 0,
      rawTrip: trip,
      ...(trip.protectedOriginalDriverId !== undefined ? { protectedOriginalDriverId: trip.protectedOriginalDriverId } : {}),
    });
  }

  // Detect original vehicle overlaps
  const originalOverlaps: OriginalOverlapRecord[] = [];
  const overlapTripIds = new Set<string>();
  {
    const byVehicle = new Map<string, CleanHistoricalRide[]>();
    for (const r of rides) {
      if (!r.vehicle || !r.originalStartMs || !r.originalEndMs) continue;
      if (!byVehicle.has(r.vehicle)) byVehicle.set(r.vehicle, []);
      byVehicle.get(r.vehicle)!.push(r);
    }
    for (const [, vRides] of byVehicle) {
      const sorted = [...vRides].sort((a, b) => a.originalStartMs - b.originalStartMs);
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          const a = sorted[i], b = sorted[j];
          if (b.originalStartMs >= a.originalEndMs) break;
          const overlapMs = Math.min(a.originalEndMs, b.originalEndMs) - Math.max(a.originalStartMs, b.originalStartMs);
          if (overlapMs > 0) {
            overlapTripIds.add(a.tripId);
            overlapTripIds.add(b.tripId);
            if (originalOverlaps.length < 20) {
              originalOverlaps.push({
                vehicle: a.vehicle,
                rowA: a.sourceRowIndex, rowB: b.sourceRowIndex,
                startA: a.originalStartDatetime, endA: a.originalEndDatetime,
                startB: b.originalStartDatetime, endB: b.originalEndDatetime,
                overlapMs,
              });
            }
          }
        }
      }
    }
  }

  // B. Group by vehicle
  const byVehicle = new Map<string, CleanHistoricalRide[]>();
  for (const r of rides) {
    const key = r.vehicle || '__no_vehicle__';
    if (!byVehicle.has(key)) byVehicle.set(key, []);
    byVehicle.get(key)!.push(r);
  }

  const vehicleCount = byVehicle.size;
  const allChains: RideChain[] = [];

  for (const [vehicleKey, vRides] of byVehicle) {
    const vehicle = vehicleKey === '__no_vehicle__' ? '' : vehicleKey;
    vRides.sort((a, b) => {
      if (!a.originalStartMs && !b.originalStartMs) return 0;
      if (!a.originalStartMs) return 1;
      if (!b.originalStartMs) return -1;
      return a.originalStartMs - b.originalStartMs;
    });
    if (vRides.length === 0) continue;

    // C. Chain
    let cur: CleanHistoricalRide[] = [vRides[0]];
    const vehicleChains: RideChain[] = [];
    for (let i = 1; i < vRides.length; i++) {
      const prev = cur[cur.length - 1];
      const curr = vRides[i];
      const prevEnd = prev.originalEndMs || prev.originalStartMs;
      const gap = (prevEnd && curr.originalStartMs) ? curr.originalStartMs - prevEnd : Infinity;
      if (gap <= maxGapMs) {
        cur.push(curr);
      } else {
        vehicleChains.push({ vehicle, rides: cur });
        cur = [curr];
      }
    }
    vehicleChains.push({ vehicle, rides: cur });

    // C2. One original driver's protected rides per chain (a no-op without them)
    const ownedChains: RideChain[] = [];
    for (const chain of vehicleChains) {
      for (const piece of splitRidesByProtectedDriver(chain.rides)) ownedChains.push({ vehicle, rides: piece });
    }

    // D. Split
    const splitChains: RideChain[] = [];
    for (const chain of ownedChains) splitChains.push(...splitChain(chain, maxBlockMs, minBlockMs));

    // E. Merge
    allChains.push(...mergeShortChains(splitChains, minBlockMs, maxBlockMs, maxMergeGapMs));
  }

  const allBlocks = allChains.map(chain => finalizeBlock(chain, overlapTripIds, minBlockMs, maxBlockMs));

  // Aggregate
  const validBlocks   = allBlocks.filter(b => b.status === 'valid');
  const shortBlocks   = allBlocks.filter(b => b.status === 'short');
  const longBlocks    = allBlocks.filter(b => b.status === 'long');
  const invalidBlocks = allBlocks.filter(b => b.status === 'invalid');

  const allDurations    = allBlocks.map(b => b.blockDurationSec).filter(d => d > 0);
  const totalBlockHours = allDurations.reduce((s, d) => s + d, 0) / 3600;
  const avgBlockDurationSec = allDurations.length > 0
    ? Math.round(allDurations.reduce((s, d) => s + d, 0) / allDurations.length)
    : 0;
  const shortestBlockSec = allDurations.length > 0 ? Math.min(...allDurations) : 0;
  const longestBlockSec  = allDurations.length > 0 ? Math.max(...allDurations) : 0;

  // Per-vehicle
  const vehicleMap = new Map<string, PerVehicleSummary>();
  for (const r of rides) {
    const v = r.vehicle || '(kein Fahrzeug)';
    if (!vehicleMap.has(v)) vehicleMap.set(v, { vehicle: v, rideCount: 0, blockCount: 0, blockHours: 0, shortBlocks: 0, longBlocks: 0, originalDataWarnings: 0 });
    vehicleMap.get(v)!.rideCount++;
  }
  for (const b of allBlocks) {
    const v = b.vehicle || '(kein Fahrzeug)';
    if (!vehicleMap.has(v)) vehicleMap.set(v, { vehicle: v, rideCount: 0, blockCount: 0, blockHours: 0, shortBlocks: 0, longBlocks: 0, originalDataWarnings: 0 });
    const e = vehicleMap.get(v)!;
    e.blockCount++;
    e.blockHours += b.blockDurationSec / 3600;
    if (b.status === 'short')   e.shortBlocks++;
    if (b.status === 'long')    e.longBlocks++;
    if (b.status === 'invalid') e.originalDataWarnings++;
  }

  // Row coverage
  const tripIdCount = new Map<string, number>();
  for (const r of rides) tripIdCount.set(r.tripId, 0);
  for (const block of allBlocks) {
    for (const ride of block.rides) {
      tripIdCount.set(ride.tripId, (tripIdCount.get(ride.tripId) ?? 0) + 1);
    }
  }
  const tripToRow = new Map(rides.map(r => [r.tripId, r.sourceRowIndex]));
  const duplicateTripIds = [...tripIdCount.entries()].filter(([, c]) => c > 1).map(([id]) => id);
  const missingTripIds   = [...tripIdCount.entries()].filter(([, c]) => c === 0).map(([id]) => id);
  const ridesInBlocks    = [...tripIdCount.values()].filter(c => c > 0).length;

  const rowCoverage: RowCoverageDiagnostic = {
    ridesConsidered:    rides.length,
    ridesInBlocks,
    uniqueRowsInBlocks: ridesInBlocks,
    duplicateRows:      duplicateTripIds.length,
    missingRows:        missingTripIds.length,
    duplicateSourceRows: duplicateTripIds.slice(0, 20).map(id => tripToRow.get(id) ?? null),
    missingSourceRows:   missingTripIds.slice(0, 20).map(id => tripToRow.get(id) ?? null),
  };

  return {
    blocks: allBlocks,
    options: resolvedOptions,
    totalRides,
    canceledRides,
    consideredRides: rides.length,
    vehicleCount,
    validBlockCount:      validBlocks.length,
    shortBlockCount:      shortBlocks.length,
    longBlockCount:       longBlocks.length,
    invalidBlockCount:    invalidBlocks.length,
    assignableBlockCount: validBlocks.length,
    totalBlockHours,
    avgBlockDurationSec,
    shortestBlockSec,
    longestBlockSec,
    originalOverlaps,
    perVehicle: [...vehicleMap.values()].sort((a, b) => a.vehicle.localeCompare(b.vehicle)),
    rowCoverage,
    normalizedRides: rides,
  };
}

// ── Formatting helpers ────────────────────────────────────────────────────────

export function formatBlockDuration(totalSec: number): string {
  if (totalSec <= 0) return '—';
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return `${h}h ${String(m).padStart(2, '0')}m`;
}

export function formatBlockHours(totalSec: number): string {
  if (totalSec <= 0) return '0,0';
  return (totalSec / 3600).toFixed(1).replace('.', ',');
}

export function formatBlockDatetime(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function blockStatusLabel(block: VehicleBlock): string {
  switch (block.status) {
    case 'valid':   return 'Gültig';
    case 'short':   return 'Kurz';
    case 'long':    return 'Lang';
    case 'invalid': return 'Ungültig';
  }
}

/** The dictionary key for `blockStatusLabel`. The status itself is the discriminator. */
export function blockStatusLabelKey(block: VehicleBlock): EngineMessageKey {
  return `engine.hwh.blockStatus.${block.status}`;
}

export function blockWarningLabels(block: VehicleBlock): string[] {
  return block.warnings.map(w => {
    switch (w) {
      case 'missing_vehicle':          return 'Kein Fahrzeug';
      case 'missing_time':             return 'Zeit fehlt';
      case 'zero_duration':            return 'Nulldauer';
      case 'negative_duration':        return 'Negative Dauer';
      case 'original_vehicle_overlap': return 'Originaldaten-Überschneidung';
      case 'short_block':              return 'Kurzer Block (<1h)';
      case 'long_block':               return 'Langer Block (>6h)';
    }
  });
}

/**
 * The dictionary keys for `blockWarningLabels`, in the same order. The warning
 * codes are the discriminators and stay exactly as the engine writes them.
 */
export function blockWarningLabelKeys(block: VehicleBlock): EngineMessageKey[] {
  return block.warnings.map(w => `engine.hwh.blockWarning.${w}`);
}

/**
 * Compact source-row range string.
 * Contiguous → "14–22"; non-contiguous → "14, 18–21, 25"; too long → "14, 18–21, … (+3)".
 */
export function blockSourceRowRange(block: VehicleBlock, maxRanges = 5): string {
  const indices = block.rides
    .map(r => r.sourceRowIndex)
    .filter((x): x is number => x !== null);
  if (indices.length === 0) return '—';

  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  let lo = sorted[0], hi = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === hi + 1) { hi = sorted[i]; }
    else { ranges.push([lo, hi]); lo = hi = sorted[i]; }
  }
  ranges.push([lo, hi]);

  const fmt = ([l, h]: [number, number]) => l === h ? `${l}` : `${l}–${h}`;
  if (ranges.length <= maxRanges) return ranges.map(fmt).join(', ');
  return `${ranges.slice(0, maxRanges).map(fmt).join(', ')}, … (+${ranges.length - maxRanges})`;
}

// ── Regular driver assignment types ──────────────────────────────────────────

export interface RegularDriverTarget {
  driverId: string;
  driverName: string;
  targetWorkSec: number;    // kept for compat (sum of all buckets)
  targetHours: number;      // kept for compat
  targetBaseSec1000: number;
  targetNight25Sec1500: number;
  targetNight40Sec1501: number;
  targetSundaySec1510: number;
  targetHolidaySec: number;
  targetTotalSec: number;   // == targetWorkSec
}

export interface RegularBlockAssignment {
  blockId: string;
  driverId: string;
  driverName: string;
  vehicle: string;
  startMs: number;
  endMs: number;
  durationSec: number;
  sourceRowIndices: (number | null)[];
  assignmentType: 'regular_block_assignment_preview';
  /** Set only for a protected block, which went to its original driver rather than through the choice. */
  protectedTrip?: true;
}

/**
 * A protected block whose original driver is not one of the selected regular
 * drivers (the owner, a driver left out, or no known driver). It stays as
 * imported, under the original name, and is never surplus.
 */
export interface ProtectedCarriedBlock {
  blockId: string;
  role: 'protected_original';
  originalDriverId: string | null;
  originalDriverName: string | null;
  /** The original driver is the owner given in the options. */
  isOwner: boolean;
  vehicle: string;
  startMs: number;
  endMs: number;
  durationSec: number;
  sourceRowIndices: (number | null)[];
  tripIds: string[];
}

export type ProtectedAssignmentWarningKind = 'overTarget' | 'notSelected' | 'noOriginalDriver';

/**
 * An Originaldaten-Warnung about a protected block: amber, never an export
 * blocker. German text with its dictionary key beside it; the screen renders
 * `engineText`.
 */
export interface ProtectedAssignmentWarning {
  kind: ProtectedAssignmentWarningKind;
  blockId: string | null;
  driverId: string | null;
  driverName: string | null;
  text: string;
  messageKey: EngineMessageKey;
  messageVars: EngineMessageVars;
}

export interface RegularAssignmentOptions {
  /** The owner's driver id, so a protected block of the owner is carried without a warning. */
  ownerDriverId?: string | null;
}

export interface RegularDriverAssignmentSummary {
  driverId: string;
  driverName: string;
  targetWorkSec: number;
  assignedWorkSec: number;
  remainingWorkSec: number;
  assignedBlockCount: number;
  overlapCount: number;
  status: 'unter_ziel' | 'ziel_erreicht' | 'keine_zuteilung';
  // Per-bucket Lohnart targets and actuals
  targetBaseSec1000: number;
  targetNight25Sec1500: number;
  targetNight40Sec1501: number;
  targetSundaySec1510: number;
  targetHolidaySec: number;
  assignedBaseSec1000: number;
  assignedNight25Sec1500: number;
  assignedNight40Sec1501: number;
  assignedSundaySec1510: number;
  assignedHolidaySec: number;
}

export interface RegularDriverAssignmentValidation {
  assignedBlockCount: number;
  surplusBlockCount: number;
  duplicateAssignedBlockCount: number;
  driverOverlapCount: number;
  targetOverrunCount: number;
  invalidRegularAssignmentCount: number;
  rejectedDueToRowDriverOverlap: number;
}

/** Pre-computed half-open exclusion interval [startMs, endExclusiveMs) for a driver. */
export interface DriverPlanningExclusion {
  startMs: number;
  endExclusiveMs: number;
  label: string;
}

export interface RegularAssignmentRejection {
  blockId: string;
  reason:
    | 'target_full'
    | 'would_exceed_target'
    | 'would_exceed_total_target'
    | 'would_exceed_1000_target'
    | 'would_exceed_1500_night25_target'
    | 'would_exceed_1501_night40_target'
    | 'would_exceed_1510_sunday_target'
    | 'would_exceed_holiday_target'
    | 'driver_overlap'
    | 'driver_excluded_by_note'
    | 'no_driver_available';
  durationSec: number;
  excludedDriverId?: string;
  excludedDriverName?: string;
  exclusionLabel?: string;
}

export interface RegularDriverAssignmentResult {
  assignments: RegularBlockAssignment[];
  driverSummaries: RegularDriverAssignmentSummary[];
  surplusBlocks: VehicleBlock[];
  surplusValidBlocks: VehicleBlock[];
  surplusShortBlocks: VehicleBlock[];
  surplusLongBlocks: VehicleBlock[];
  surplusInvalidBlocks: VehicleBlock[];
  validation: RegularDriverAssignmentValidation;
  rejectedAssignments: RegularAssignmentRejection[];
  /** Protected blocks kept under an original driver who is not a selected regular driver. */
  protectedCarried: ProtectedCarriedBlock[];
  /** Amber warnings about protected blocks; none of them blocks the export. */
  protectedWarnings: ProtectedAssignmentWarning[];
}

// ── Assignment strategy ────────────────────────────────────────────────────────
export type RegularAssignmentStrategy = 'hours_first' | 'rides_first' | 'balanced';

// ── assignRegularDriversToVehicleBlocks ───────────────────────────────────────
//
// Greedy best-fit assignment of valid vehicle blocks to regular drivers.
// Rules:
//   - Only 'valid' blocks are candidates; short/long/invalid stay in surplus.
//   - No block assigned more than once.
//   - No driver may exceed their targetWorkSec (+1s float tolerance).
//   - No driver may receive overlapping block intervals.
//   - Sort candidates largest-first for best coverage.
//   - Pick the driver that minimises remaining-after-assignment (tightest fit).
//
// Protected blocks (rule preserved: PR 1's, owner 06.12.2026 — a protected trip
// is carried, not planned): a block holding a protected ride is never a
// candidate and never surplus. It goes to its original driver before the
// greedy pass and is charged to that driver's buckets first; an original
// driver who is not a selected regular driver keeps it as `protected_original`.
// Every rule such a block breaks (a target, a note's window, an overlap among
// protected rides) is an amber warning, never an error. A month without
// protected rides runs exactly the code it ran before.

export function assignRegularDriversToVehicleBlocks(
  phase1Result: BuildVehicleBlocksResult,
  regularDrivers: RegularDriverTarget[],
  strategy: RegularAssignmentStrategy = 'hours_first',
  driverExclusions?: Map<string, DriverPlanningExclusion[]>,
  options: RegularAssignmentOptions = {},
): RegularDriverAssignmentResult {
  const protectedBlocks    = phase1Result.blocks.filter(b => b.protected);
  const plannableBlocks    = protectedBlocks.length === 0 ? phase1Result.blocks : phase1Result.blocks.filter(b => !b.protected);
  const candidateBlocks    = plannableBlocks.filter(b => b.status === 'valid');
  const nonCandidateBlocks = plannableBlocks.filter(b => b.status !== 'valid');

  // Sort candidates based on strategy
  const sortedCandidates = [...candidateBlocks].sort((a, b) => {
    if (strategy === 'rides_first') {
      // Primary: more rides first; secondary: higher rides/hour; tertiary: earlier start; then blockId
      const aRides = a.rides.length;
      const bRides = b.rides.length;
      if (bRides !== aRides) return bRides - aRides;
      const aRph = a.blockDurationSec > 0 ? aRides / (a.blockDurationSec / 3600) : 0;
      const bRph = b.blockDurationSec > 0 ? bRides / (b.blockDurationSec / 3600) : 0;
      if (Math.abs(bRph - aRph) > 0.001) return bRph - aRph;
      if (a.blockStartMs !== b.blockStartMs) return a.blockStartMs - b.blockStartMs;
      return a.blockId.localeCompare(b.blockId);
    }
    // hours_first: largest duration first → earlier start → blockId
    if (b.blockDurationSec !== a.blockDurationSec) return b.blockDurationSec - a.blockDurationSec;
    if (a.blockStartMs !== b.blockStartMs) return a.blockStartMs - b.blockStartMs;
    return a.blockId.localeCompare(b.blockId);
  });

  interface DriverState {
    target: RegularDriverTarget;
    assignedSec: number;
    assignedBase1000: number;
    assignedNight25: number;
    assignedNight40: number;
    assignedSunday: number;
    assignedHoliday: number;
    // Row-level ride intervals (not block envelopes) for accurate overlap detection
    intervals: Array<{ startMs: number; endMs: number; protectedRide?: true }>;
    rejectedDueToRowDriverOverlap: number;
    /** Seconds charged by protected blocks; the greedy pass never goes past a target, so any overrun is theirs. */
    protectedSec: number;
  }

  const stateMap = new Map<string, DriverState>();
  for (const d of regularDrivers) {
    stateMap.set(d.driverId, {
      target: d,
      assignedSec: 0,
      assignedBase1000: 0,
      assignedNight25: 0,
      assignedNight40: 0,
      assignedSunday: 0,
      assignedHoliday: 0,
      intervals: [],
      rejectedDueToRowDriverOverlap: 0,
      protectedSec: 0,
    });
  }

  const assignments: RegularBlockAssignment[] = [];
  const rejections:  RegularAssignmentRejection[] = [];
  const assignedIds  = new Set<string>();
  const protectedCarried: ProtectedCarriedBlock[] = [];
  const protectedWarnings: ProtectedAssignmentWarning[] = [];

  // Protected blocks first: each to its original driver, whatever the targets say.
  const protectedInOrder = [...protectedBlocks].sort((a, b) =>
    a.blockStartMs !== b.blockStartMs ? a.blockStartMs - b.blockStartMs : a.blockId.localeCompare(b.blockId));
  for (const block of protectedInOrder) {
    const marker = block.protected!;
    const s = marker.originalDriverId !== null ? stateMap.get(marker.originalDriverId) : undefined;
    if (s) {
      const bl = block.lohnart;
      s.assignedSec      += block.blockDurationSec;
      s.assignedBase1000 += bl.baseSec;
      s.assignedNight25  += bl.night25Sec;
      s.assignedNight40  += bl.night40Sec;
      s.assignedSunday   += bl.sundaySec;
      s.assignedHoliday  += bl.holidaySec;
      s.protectedSec     += block.blockDurationSec;
      for (const ride of block.rides) {
        s.intervals.push({ startMs: ride.originalStartMs, endMs: ride.originalEndMs, protectedRide: true });
      }
      assignments.push({
        blockId: block.blockId,
        driverId: s.target.driverId,
        driverName: s.target.driverName,
        vehicle: block.vehicle,
        startMs: block.blockStartMs,
        endMs: block.blockEndMs,
        durationSec: block.blockDurationSec,
        sourceRowIndices: block.rides.map(r => r.sourceRowIndex),
        assignmentType: 'regular_block_assignment_preview',
        protectedTrip: true,
      });
      continue;
    }
    const isOwner = marker.originalDriverId !== null
      && options.ownerDriverId != null
      && marker.originalDriverId === options.ownerDriverId;
    protectedCarried.push({
      blockId: block.blockId,
      role: 'protected_original',
      originalDriverId: marker.originalDriverId,
      originalDriverName: marker.originalDriverName,
      isOwner,
      vehicle: block.vehicle,
      startMs: block.blockStartMs,
      endMs: block.blockEndMs,
      durationSec: block.blockDurationSec,
      sourceRowIndices: block.rides.map(r => r.sourceRowIndex),
      tripIds: block.rides.map(r => r.tripId),
    });
    if (marker.originalDriverId === null) {
      protectedWarnings.push(protectedNoOriginalDriverWarning(block));
    } else if (!isOwner) {
      protectedWarnings.push(protectedNotSelectedWarning(block, marker));
    }
  }
  // Tracks per-block driver exclusions (only emitted if the block is ultimately unassigned)
  const pendingExclusionRejections: RegularAssignmentRejection[] = [];

  for (const block of sortedCandidates) {
    const bStart = block.blockStartMs;
    const bEnd   = block.blockEndMs;
    const bl     = block.lohnart;

    let bestId: string | null = null;
    let bestRemaining = Infinity;
    let bestAssigned  = Infinity;
    let bestName      = '';

    let anyActive    = false;
    let anyHasBudget = false;
    let anyCanFit    = false;
    let bucketRejectReason: RegularAssignmentRejection['reason'] = 'no_driver_available';
    pendingExclusionRejections.length = 0;

    for (const [id, s] of stateMap) {
      const t = s.target;
      if (t.targetTotalSec <= 0 && t.targetWorkSec <= 0) continue;
      anyActive = true;
      const totalTarget = t.targetTotalSec > 0 ? t.targetTotalSec : t.targetWorkSec;
      if (s.assignedSec >= totalTarget) continue;
      anyHasBudget = true;

      // Check all per-bucket constraints (1-second tolerance)
      const TOL = 1;
      if (s.assignedSec + block.blockDurationSec > totalTarget + TOL) {
        bucketRejectReason = 'would_exceed_total_target';
        continue;
      }
      if (t.targetBaseSec1000 >= 0 && s.assignedBase1000 + bl.baseSec > t.targetBaseSec1000 + TOL) {
        bucketRejectReason = 'would_exceed_1000_target';
        continue;
      }
      if (t.targetNight25Sec1500 >= 0 && s.assignedNight25 + bl.night25Sec > t.targetNight25Sec1500 + TOL) {
        bucketRejectReason = 'would_exceed_1500_night25_target';
        continue;
      }
      if (t.targetNight40Sec1501 >= 0 && s.assignedNight40 + bl.night40Sec > t.targetNight40Sec1501 + TOL) {
        bucketRejectReason = 'would_exceed_1501_night40_target';
        continue;
      }
      if (t.targetSundaySec1510 >= 0 && s.assignedSunday + bl.sundaySec > t.targetSundaySec1510 + TOL) {
        bucketRejectReason = 'would_exceed_1510_sunday_target';
        continue;
      }
      if (t.targetHolidaySec >= 0 && s.assignedHoliday + bl.holidaySec > t.targetHolidaySec + TOL) {
        bucketRejectReason = 'would_exceed_holiday_target';
        continue;
      }
      anyCanFit = true;

      // Planning-exclusion check: reject driver if any ride falls in an excluded interval
      if (driverExclusions && driverExclusions.has(id)) {
        const excls = driverExclusions.get(id)!;
        const firstConflict = block.rides.find(ride =>
          excls.some(ex => ride.originalStartMs < ex.endExclusiveMs && ride.originalEndMs > ex.startMs)
        );
        if (firstConflict) {
          const matchedExcl = excls.find(ex => firstConflict.originalStartMs < ex.endExclusiveMs && firstConflict.originalEndMs > ex.startMs)!;
          pendingExclusionRejections.push({
            blockId: block.blockId,
            reason: 'driver_excluded_by_note',
            durationSec: block.blockDurationSec,
            excludedDriverId: id,
            excludedDriverName: t.driverName,
            exclusionLabel: matchedExcl.label,
          });
          continue;
        }
      }

      // Row-level overlap check: every ride in this block must not overlap any already-assigned ride of this driver
      const hasRowOverlap = block.rides.some(ride =>
        s.intervals.some(iv => iv.startMs < ride.originalEndMs && ride.originalStartMs < iv.endMs)
      );
      if (hasRowOverlap) {
        s.rejectedDueToRowDriverOverlap++;
        continue;
      }

      const remaining = totalTarget - (s.assignedSec + block.blockDurationSec);
      let better: boolean;
      if (strategy === 'balanced') {
        // balanced: pick the driver with the lowest current assigned ratio
        // (assignedSec / totalTarget) so workload is spread proportionally.
        // Tie-break: lower absolute assigned seconds, then name.
        const candidateRatio = totalTarget > 0 ? s.assignedSec / totalTarget : 0;
        const bestRatio = bestId
          ? (() => { const bs = stateMap.get(bestId!)!; const bt = bs.target; const btt = bt.targetTotalSec > 0 ? bt.targetTotalSec : bt.targetWorkSec; return btt > 0 ? bs.assignedSec / btt : 0; })()
          : Infinity;
        better =
          candidateRatio < bestRatio - 0.001 ||
          (Math.abs(candidateRatio - bestRatio) <= 0.001 && s.assignedSec < bestAssigned) ||
          (Math.abs(candidateRatio - bestRatio) <= 0.001 && s.assignedSec === bestAssigned && t.driverName < bestName);
      } else if (strategy === 'rides_first') {
        // For rides_first: prefer driver with most remaining budget (keeps options open),
        // tie-break by fewer assigned blocks (spreads rides), then name
        const candidateRemaining = totalTarget - s.assignedSec;
        const bestCandidateRemaining = bestId
          ? (() => { const bs = stateMap.get(bestId!)!; const bt = bs.target; return (bt.targetTotalSec > 0 ? bt.targetTotalSec : bt.targetWorkSec) - bs.assignedSec; })()
          : -Infinity;
        better =
          candidateRemaining > bestCandidateRemaining ||
          (candidateRemaining === bestCandidateRemaining && s.assignedSec < bestAssigned) ||
          (candidateRemaining === bestCandidateRemaining && s.assignedSec === bestAssigned && t.driverName < bestName);
      } else {
        // hours_first: tightest fit
        better =
          remaining < bestRemaining ||
          (remaining === bestRemaining && s.assignedSec < bestAssigned) ||
          (remaining === bestRemaining && s.assignedSec === bestAssigned && t.driverName < bestName);
      }

      if (better) {
        bestId = id;
        bestRemaining = remaining;
        bestAssigned  = s.assignedSec;
        bestName      = t.driverName;
      }
    }

    if (bestId) {
      const s = stateMap.get(bestId)!;
      s.assignedSec     += block.blockDurationSec;
      s.assignedBase1000 += bl.baseSec;
      s.assignedNight25  += bl.night25Sec;
      s.assignedNight40  += bl.night40Sec;
      s.assignedSunday   += bl.sundaySec;
      s.assignedHoliday  += bl.holidaySec;
      // Store individual ride intervals (not block envelope) for accurate row-level overlap detection
      for (const ride of block.rides) {
        s.intervals.push({ startMs: ride.originalStartMs, endMs: ride.originalEndMs });
      }
      assignedIds.add(block.blockId);
      assignments.push({
        blockId: block.blockId,
        driverId: bestId,
        driverName: s.target.driverName,
        vehicle: block.vehicle,
        startMs: bStart,
        endMs: bEnd,
        durationSec: block.blockDurationSec,
        sourceRowIndices: block.rides.map(r => r.sourceRowIndex),
        assignmentType: 'regular_block_assignment_preview',
      });
    } else {
      // Emit the driver-exclusion rejections (deferred, now that we know the block was unassigned)
      for (const excl of pendingExclusionRejections) rejections.push(excl);
      let reason: RegularAssignmentRejection['reason'];
      if (!anyActive)         reason = 'no_driver_available';
      else if (!anyHasBudget) reason = 'target_full';
      else if (!anyCanFit && pendingExclusionRejections.length === 0) reason = bucketRejectReason;
      else if (pendingExclusionRejections.length > 0 && !anyCanFit) reason = 'driver_excluded_by_note';
      else                    reason = 'driver_overlap';
      rejections.push({ blockId: block.blockId, reason, durationSec: block.blockDurationSec });
    }
  }

  // Driver summaries
  const driverSummaries: RegularDriverAssignmentSummary[] = [];
  for (const [id, s] of stateMap) {
    const ivs = s.intervals;
    let overlapCount = 0;
    for (let i = 0; i < ivs.length; i++) {
      for (let j = i + 1; j < ivs.length; j++) {
        // Two protected rides that overlap are the imported record, not a planning error.
        if (ivs[i].protectedRide && ivs[j].protectedRide) continue;
        if (ivs[i].startMs < ivs[j].endMs && ivs[j].startMs < ivs[i].endMs) overlapCount++;
      }
    }

    const totalTarget = s.target.targetTotalSec > 0 ? s.target.targetTotalSec : s.target.targetWorkSec;
    const remaining = Math.max(0, totalTarget - s.assignedSec);
    let status: RegularDriverAssignmentSummary['status'];
    if (totalTarget <= 0 || s.assignedSec === 0) {
      status = 'keine_zuteilung';
    } else if (s.assignedSec + 1 >= totalTarget) {
      status = 'ziel_erreicht';
    } else {
      status = 'unter_ziel';
    }

    driverSummaries.push({
      driverId: id,
      driverName: s.target.driverName,
      targetWorkSec: totalTarget,
      assignedWorkSec: s.assignedSec,
      remainingWorkSec: remaining,
      assignedBlockCount: assignments.filter(a => a.driverId === id).length,
      overlapCount,
      status,
      targetBaseSec1000:     s.target.targetBaseSec1000,
      targetNight25Sec1500:  s.target.targetNight25Sec1500,
      targetNight40Sec1501:  s.target.targetNight40Sec1501,
      targetSundaySec1510:   s.target.targetSundaySec1510,
      targetHolidaySec:      s.target.targetHolidaySec,
      assignedBaseSec1000:   s.assignedBase1000,
      assignedNight25Sec1500: s.assignedNight25,
      assignedNight40Sec1501: s.assignedNight40,
      assignedSundaySec1510: s.assignedSunday,
      assignedHolidaySec:    s.assignedHoliday,
    });
  }
  driverSummaries.sort((a, b) => a.driverName.localeCompare(b.driverName));

  // Surplus
  const surplusValidBlocks   = candidateBlocks.filter(b => !assignedIds.has(b.blockId));
  const surplusShortBlocks   = nonCandidateBlocks.filter(b => b.status === 'short');
  const surplusLongBlocks    = nonCandidateBlocks.filter(b => b.status === 'long');
  const surplusInvalidBlocks = nonCandidateBlocks.filter(b => b.status === 'invalid');
  const surplusBlocks = [...surplusValidBlocks, ...surplusShortBlocks, ...surplusLongBlocks, ...surplusInvalidBlocks];

  // Validation
  const allAssignedIds = new Set(assignments.map(a => a.blockId));
  const duplicateAssignedBlockCount = assignments.length - allAssignedIds.size;
  const nonCandidateIds = new Set(nonCandidateBlocks.map(b => b.blockId));
  let driverOverlapCount = 0;
  let targetOverrunCount = 0;
  let invalidRegularAssignmentCount = 0;
  let totalRejectedDueToRowDriverOverlap = 0;
  for (const s of driverSummaries) {
    driverOverlapCount += s.overlapCount;
    // An overrun the protected blocks cause is a warning (below), not this error count.
    const protectedSec = stateMap.get(s.driverId)?.protectedSec ?? 0;
    if (s.assignedWorkSec > s.targetWorkSec + 1 && s.assignedWorkSec - protectedSec > s.targetWorkSec + 1) targetOverrunCount++;
  }
  for (const [, s] of stateMap) {
    if (s.protectedSec <= 0) continue;
    const overrunSec = protectedOverrunSec(s);
    if (overrunSec > 1) protectedWarnings.push(protectedOverTargetWarning(s.target, overrunSec));
  }
  for (const a of assignments) {
    if (nonCandidateIds.has(a.blockId)) invalidRegularAssignmentCount++;
  }
  for (const [, s] of stateMap) {
    totalRejectedDueToRowDriverOverlap += s.rejectedDueToRowDriverOverlap;
  }

  return {
    assignments,
    driverSummaries,
    surplusBlocks,
    surplusValidBlocks,
    surplusShortBlocks,
    surplusLongBlocks,
    surplusInvalidBlocks,
    validation: {
      assignedBlockCount: assignments.length,
      surplusBlockCount: surplusBlocks.length,
      duplicateAssignedBlockCount,
      driverOverlapCount,
      targetOverrunCount,
      invalidRegularAssignmentCount,
      rejectedDueToRowDriverOverlap: totalRejectedDueToRowDriverOverlap,
    },
    rejectedAssignments: rejections,
    protectedCarried,
    protectedWarnings,
  };
}

/** The largest amount by which a driver's charges pass the total or any Lohnart target. */
function protectedOverrunSec(s: {
  target: RegularDriverTarget;
  assignedSec: number;
  assignedBase1000: number;
  assignedNight25: number;
  assignedNight40: number;
  assignedSunday: number;
  assignedHoliday: number;
}): number {
  const t = s.target;
  const totalTarget = t.targetTotalSec > 0 ? t.targetTotalSec : t.targetWorkSec;
  const over = (assigned: number, target: number) => (target >= 0 ? Math.max(0, assigned - target) : 0);
  return Math.max(
    over(s.assignedSec, totalTarget),
    over(s.assignedBase1000, t.targetBaseSec1000),
    over(s.assignedNight25, t.targetNight25Sec1500),
    over(s.assignedNight40, t.targetNight40Sec1501),
    over(s.assignedSunday, t.targetSundaySec1510),
    over(s.assignedHoliday, t.targetHolidaySec),
  );
}

function protectedOverTargetWarning(target: RegularDriverTarget, overrunSec: number): ProtectedAssignmentWarning {
  const hours = formatBlockHours(overrunSec);
  return {
    kind: 'overTarget',
    blockId: null,
    driverId: target.driverId,
    driverName: target.driverName,
    text: `Geschützte Fahrten bringen ${target.driverName} über das Stundenziel (${hours} Std. darüber).`,
    messageKey: 'engine.hwh.protected.overTarget',
    messageVars: { driver: target.driverName, hours },
  };
}

function protectedNotSelectedWarning(block: VehicleBlock, marker: HistoricalProtectedMarker): ProtectedAssignmentWarning {
  const driver = marker.originalDriverName ?? '—';
  return {
    kind: 'notSelected',
    blockId: block.blockId,
    driverId: marker.originalDriverId,
    driverName: marker.originalDriverName,
    text: `Geschützter Block ${block.blockId} (${block.vehicle}) bleibt bei ${driver}, obwohl dieser Fahrer nicht zur Planung ausgewählt ist.`,
    messageKey: 'engine.hwh.protected.notSelected',
    messageVars: { block: block.blockId, vehicle: block.vehicle, driver },
  };
}

function protectedNoOriginalDriverWarning(block: VehicleBlock): ProtectedAssignmentWarning {
  return {
    kind: 'noOriginalDriver',
    blockId: block.blockId,
    driverId: null,
    driverName: null,
    text: `Geschützter Block ${block.blockId} (${block.vehicle}) hat keinen bekannten Originalfahrer und bleibt unverändert.`,
    messageKey: 'engine.hwh.protected.noOriginalDriver',
    messageVars: { block: block.blockId, vehicle: block.vehicle },
  };
}
