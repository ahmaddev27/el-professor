/**
 * Per-driver working-hour summary of the Arbeitsstunden wizard (wizard A).
 *
 * Rule preserved: totalSec and baseSec of every driver are what the old per-ride
 * summary produced. Only the premium split moves: § 3b Abs. 3 EStG asks when the
 * EMPLOYEE's night work began, so every ride is classified against the start of
 * the driver's duty (rides at most `maxGapInsideBlockMinutes` apart, across
 * vehicles) and not against the start of the ride itself.
 *
 * Pure module: no UI language, no I/O. The Fahrtenbuch export loop in the wizard
 * is the authority for which driver and which times a ride carries; the resolver
 * here follows its rules.
 */
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import {
  computeLohnartSeconds,
  getGermanNationalHolidays,
  parseFullDatetimeMs,
  resolveFullDatetime,
} from './historicalWorkingHoursCleanEngine';
import { isProtectedRide } from './historicalProtectedTrips';

export interface DriverHourSummaryRow {
  driverId: string | null;
  driverName: string;
  hourlyCents: number;       // euro-cents per hour
  baseSec: number;           // 1000 Std
  night25Sec: number;        // 1500 N25%
  night40Sec: number;        // 1501 N40%
  sundaySec: number;         // 1510 Son
  holidaySec: number;        // Feiertag (125 and 150 together)
  holiday150Sec: number;     // subset of holidaySec paid at 150 (absent in plans saved before 09.12.2026)
  totalSec: number;          // Insgesamt
}

export interface SummaryDriverConfig {
  driverId: string;
  driverName: string;
  isOwner: boolean;
  hourlyCents: number;
}

export interface ShiftedRide {
  newStartMs: number;
  newEndMs: number;
  newDriver: string;
}

export interface FinalRide {
  tripId: string;
  driver: string;
  startMs: number;
  endMs: number;
}

const INVALID_DRIVER_NAMES_HS = new Set(['', 'Nicht zugewiesen', 'Inhaber', 'null', 'undefined']);

function validDriverName(raw: string | null | undefined): string | null {
  if (!raw || INVALID_DRIVER_NAMES_HS.has(raw.trim())) return null;
  return raw.trim();
}

/**
 * The ride's imported start and end, read by COLUMN NAME through the clean engine's
 * reader. Never by position: in 96.8% of the 13959 imported rides measured on staging
 * (27.09.2026) raw_data_json lists "Uhrzeit des Fahrtendes" before "Uhrzeit des
 * Fahrtbeginns", and reading the first ISO value as the start once dropped nearly every
 * ride from this summary. An end before the start rolls one day, as the fallback to
 * trip_date + start_time / end_time needs for a ride past midnight.
 */
function importedTimes(trip: FahrtenbuchTrip): { startMs: number; endMs: number } {
  const startMs = parseFullDatetimeMs(resolveFullDatetime(trip, 'start'));
  let endMs = parseFullDatetimeMs(resolveFullDatetime(trip, 'end'));
  if (endMs > 0 && startMs > 0 && endMs < startMs) endMs += 86400000;
  return { startMs, endMs: endMs || startMs };
}

/**
 * The driver and times the Fahrtenbuch export writes for each non-cancelled ride.
 * Export rules: a protected ride is never patched (imported driver and times);
 * a shifted ride takes the owner's name and the new times; a note reassignment
 * applies only to a ride that is neither shifted nor protected.
 */
export function resolveFinalRides(
  trips: FahrtenbuchTrip[],
  shiftMap: Map<string, ShiftedRide>,
  noteReassignments: Map<string, string>,
  resolvedOwnerName: string | null,
): FinalRide[] {
  const rides: FinalRide[] = [];
  for (const trip of trips) {
    if (trip.is_canceled) continue;
    const ride = resolveOneRide(trip, shiftMap, noteReassignments, resolvedOwnerName);
    if (ride) rides.push(ride);
  }
  return rides;
}

function resolveOneRide(
  trip: FahrtenbuchTrip,
  shiftMap: Map<string, ShiftedRide>,
  noteReassignments: Map<string, string>,
  resolvedOwnerName: string | null,
): FinalRide | null {
  if (isProtectedRide(trip)) {
    const { startMs, endMs } = importedTimes(trip);
    const driver = validDriverName(trip.original_driver_name);
    return startMs && driver ? { tripId: trip.id, driver, startMs, endMs } : null;
  }
  const shifted = shiftMap.get(trip.id);
  if (shifted) {
    const driver = validDriverName(resolvedOwnerName);
    return driver
      ? { tripId: trip.id, driver, startMs: shifted.newStartMs, endMs: shifted.newEndMs }
      : null;
  }
  const { startMs, endMs } = importedTimes(trip);
  if (!startMs) return null;
  const driver = validDriverName(
    noteReassignments.get(trip.id)
      ?? (trip.assigned_driver_name !== 'Inhaber' ? trip.assigned_driver_name : resolvedOwnerName)
      ?? resolvedOwnerName
      ?? trip.original_driver_name,
  );
  return driver ? { tripId: trip.id, driver, startMs, endMs } : null;
}

/**
 * Start of the duty every ride belongs to. A ride joins the current duty while
 * its start is at most `maxGapMinutes` after the LATEST end seen so far in that
 * duty, not only after the previous ride's end, so a long ride that overlaps a
 * later short one cannot split the duty. Rides must be sorted by startMs.
 */
export function dutyStarts(sorted: FinalRide[], maxGapMinutes: number): number[] {
  const maxGapMs = maxGapMinutes * 60_000;
  const starts: number[] = [];
  let dutyStart = 0;
  let latestEnd = -Infinity;
  for (const ride of sorted) {
    if (ride.startMs - latestEnd > maxGapMs) {
      dutyStart = ride.startMs;
      latestEnd = ride.endMs;
    } else {
      latestEnd = Math.max(latestEnd, ride.endMs);
    }
    starts.push(dutyStart);
  }
  return starts;
}

function holidaysAround(year: number): Set<string> {
  const set = getGermanNationalHolidays(year);
  getGermanNationalHolidays(year - 1).forEach(h => set.add(h));
  getGermanNationalHolidays(year + 1).forEach(h => set.add(h));
  return set;
}

function newRow(name: string, configs: SummaryDriverConfig[], ownerName: string | null): DriverHourSummaryRow {
  const cfg = configs.find(c => c.driverName === name || (c.isOwner && name === ownerName));
  return {
    driverId: cfg?.driverId ?? null,
    driverName: name,
    hourlyCents: cfg?.hourlyCents ?? 0,
    baseSec: 0, night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0, totalSec: 0,
  };
}

function sortRows(rows: DriverHourSummaryRow[], ownerName: string | null): DriverHourSummaryRow[] {
  return rows
    .filter(r => r.totalSec > 0)
    .sort((a, b) => {
      const aOwner = a.driverName === ownerName;
      const bOwner = b.driverName === ownerName;
      if (aOwner !== bOwner) return aOwner ? 1 : -1;
      return a.driverName.localeCompare(b.driverName);
    });
}

/**
 * `maxGapInsideBlockMinutes` is the number the wizard hands the block engine.
 * Seconds are counted per ride; the gap between two rides of a duty is not counted.
 */
export function buildDriverHourSummary(
  trips: FahrtenbuchTrip[],
  shiftMap: Map<string, ShiftedRide>,
  noteReassignments: Map<string, string>,
  driverConfigs: SummaryDriverConfig[],
  resolvedOwnerName: string | null,
  year: number,
  maxGapInsideBlockMinutes: number,
): DriverHourSummaryRow[] {
  const holidaySet = holidaysAround(year);
  const byDriver = new Map<string, FinalRide[]>();
  for (const ride of resolveFinalRides(trips, shiftMap, noteReassignments, resolvedOwnerName)) {
    if (ride.endMs <= ride.startMs) continue;
    if (!byDriver.has(ride.driver)) byDriver.set(ride.driver, []);
    byDriver.get(ride.driver)!.push(ride);
  }
  const acc = new Map<string, DriverHourSummaryRow>();
  for (const [name, rides] of byDriver) {
    rides.sort((a, b) => a.startMs - b.startMs);
    const begun = dutyStarts(rides, maxGapInsideBlockMinutes);
    const row = newRow(name, driverConfigs, resolvedOwnerName);
    rides.forEach((r, i) => addSeconds(row, computeLohnartSeconds(r.startMs, r.endMs, holidaySet, begun[i])));
    acc.set(name, row);
  }
  return sortRows(Array.from(acc.values()), resolvedOwnerName);
}

function addSeconds(row: DriverHourSummaryRow, l: ReturnType<typeof computeLohnartSeconds>): void {
  row.baseSec += l.baseSec;
  row.night25Sec += l.night25Sec;
  row.night40Sec += l.night40Sec;
  row.sundaySec += l.sundaySec;
  row.holidaySec += l.holidaySec;
  row.holiday150Sec += l.holiday150Sec;
  row.totalSec += l.totalSec;
}
