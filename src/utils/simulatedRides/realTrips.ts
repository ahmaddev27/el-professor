import { toCents } from '../money';
import type { FullMonthResult } from './fullMonth';
import { operatingDayIn, dayInRange, type DayRange } from './period';
import { isReideyRow } from './reideyRowWords';

/**
 * The month's real trips (FleetBook round 8, §4 and §12 classes 16 and 17).
 *
 * A trip imported from a real Fahrtenbuch is a record. The simulation reads it
 * and changes nothing about it: id, date, times, driver, vehicle, places, fare,
 * tip and status are carried as they were stored. The driver-day it falls on
 * is actual, and no simulated shift is placed on it. Nothing here bends a
 * fare, and no row is added: a trip the reader cannot attribute to a driver
 * stays a real trip, and the month says that it could not be attributed.
 *
 * A trip whose import is marked simulated is never read as real, whatever the
 * query returned.
 */

/** The columns the loader selects. Every one is read; none is written. */
export const REAL_TRIP_COLUMNS = [
  'id', 'import_id', 'trip_date', 'start_at', 'end_at', 'start_time', 'end_time',
  'original_driver_id', 'original_driver_name', 'car_identifier', 'route_start', 'route_end',
  'price_amount', 'tip_amount', 'cash_amount', 'online_amount', 'action_amount',
  'is_canceled', 'trip_status', 'declined_fee_cents', 'source_row_key', 'is_simulated',
  // The stored row of the file, for the book's IMPORTIERT rows only (26.12.2026); no figure reads it.
  'raw_data_json', 'order_transmitted_at',
].join(', ');

type Amount = number | string | null;

export interface RealTripRow {
  id: string;
  import_id: string;
  trip_date: string;
  start_at: string | null;
  end_at: string | null;
  start_time: string | null;
  end_time: string | null;
  original_driver_id: string | null;
  original_driver_name: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  price_amount: Amount;
  tip_amount: Amount;
  cash_amount: Amount;
  online_amount: Amount;
  action_amount: Amount;
  is_canceled: boolean | null;
  trip_status: string | null;
  /** Integer cents (`20261027170000`): the fee of a declined order, never a fare. */
  declined_fee_cents: number | null;
  source_row_key: string | null;
  is_simulated: boolean | null;
  /** The imported row by header name. Optional: a row read before the book carried real rides has none. */
  raw_data_json?: Record<string, unknown> | null;
  order_transmitted_at?: string | null;
}

export interface RealTripDriverRef {
  id: string;
  name: string;
}

/**
 * How the trip's driver was named: by the stored driver id, by an exact name
 * when the id names nobody, or not at all (two drivers of that name, or none).
 */
export type RealTripIdentity = 'driver_id' | 'name_only' | 'ambiguous' | 'unresolved';

export interface RealTrip {
  /** Always: the row is a record, not a simulation. */
  label: 'IMPORTIERT';
  tripId: string;
  importId: string;
  /** The stored "Datum der Fahrt", unchanged. */
  tripDate: string;
  startMs: number | null;
  endMs: number | null;
  startTime: string | null;
  endTime: string | null;
  /** The operating day the trip belongs to, from its start instant, else from `trip_date`. */
  operatingDay: string;
  dayFrom: 'start_at' | 'trip_date';
  driverId: string | null;
  /** The stored name, unchanged. */
  driverName: string;
  identity: RealTripIdentity;
  plate: string | null;
  pickup: string | null;
  destination: string | null;
  /** Integer cents, exactly as stored; null when the stored value is not an amount. */
  fareCents: number | null;
  tipCents: number | null;
  /** The same two amounts as stored, with no 0 for an absent value: null when the row holds none or an unreadable one. The book reads these. */
  fareStoredCents: number | null;
  tipStoredCents: number | null;
  cashCents: number | null;
  onlineCents: number | null;
  actionCents: number | null;
  /** The stored status, unchanged; `unknown` when the row names none. */
  status: string;
  canceled: boolean;
  /** The stored fee of a declined order, in cents; 0 when the row names none. */
  declinedFeeCents: number;
  sourceRowKey: string | null;
  /**
   * The stored row of the imported file, by header name, exactly as read. Only the book's IMPORTIERT rows
   * read it; the provenance digest and the run id never do. Null when the row stores none.
   */
  raw: Record<string, unknown> | null;
  orderTransmittedMs: number | null;
  /**
   * Only on a trip from Reidey (its stored row carries `uber_trip_uuid`): the type our car list holds for its
   * plate when exactly one car of the list has that plate, else null. The book reads it for a row stored in the
   * old words (`reideyRowWords.ts`); the simulation, the digest and the run id never do.
   */
  carType?: string | null;
}

/** A car of the company's list, as far as the type of a Reidey trip's car is read from it. */
export interface RealTripCarRef {
  plate: string;
  fahrzeugtyp?: string | null;
}

/** The type of the one car of the list with that plate; null for none, two, or a car with no type recorded. */
function carTypeFinder(cars: readonly RealTripCarRef[]): (plate: string | null) => string | null {
  const byPlate = new Map<string, Array<string | null>>();
  for (const car of cars) {
    const key = plateKey(car.plate);
    byPlate.set(key, [...(byPlate.get(key) ?? []), car.fahrzeugtyp?.trim() || null]);
  }
  return plate => {
    if (plate === null || plate.trim() === '') return null;
    const found = byPlate.get(plateKey(plate));
    return found?.length === 1 ? found[0] : null;
  };
}

const storedRowOf = (row: RealTripRow): Record<string, unknown> | null =>
  row.raw_data_json && typeof row.raw_data_json === 'object' && !Array.isArray(row.raw_data_json) ? row.raw_data_json : null;

export interface RealTripsRead {
  /** The month's real trips, by operating day, start and id. */
  trips: RealTrip[];
  /** Operating days that hold a real trip, by driver UUID: never simulated over. */
  days: Map<string, Set<string>>;
  /** Trips whose driver could not be named: their day may be a real driver's day. */
  unattributed: RealTrip[];
  /** Trips with an amount that is not one: the trip is kept, the figure is not guessed. */
  unreadableAmounts: { tripId: string; column: string }[];
  /** Rows of a simulated import that reached the reader and were left out. */
  simulatedSkipped: number;
  /** Rows of the read window whose operating day is not in the month. */
  outsideMonth: number;
}

type AmountColumn = 'price_amount' | 'tip_amount' | 'cash_amount' | 'online_amount' | 'action_amount';

function storedCents(row: RealTripRow, column: AmountColumn): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  try {
    return toCents(value);
  } catch {
    return null;
  }
}

function cents(row: RealTripRow, column: AmountColumn, bad: RealTripsRead['unreadableAmounts']): number | null {
  const value = row[column];
  if (value === null || value === undefined) return 0;
  try {
    return toCents(value);
  } catch {
    bad.push({ tripId: row.id, column });
    return null;
  }
}

const instant = (text: string | null): number | null => {
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
};

/** The driver behind a trip: its stored id when that names a driver, otherwise one exact name. */
function resolverFor(drivers: readonly RealTripDriverRef[]) {
  const byId = new Map(drivers.map(d => [d.id, d]));
  const byName = new Map<string, RealTripDriverRef[]>();
  for (const d of drivers) {
    const name = String(d.name ?? '').trim();
    byName.set(name, [...(byName.get(name) ?? []), d]);
  }
  return (row: RealTripRow): { driverId: string | null; identity: RealTripIdentity } => {
    if (row.original_driver_id && byId.has(row.original_driver_id)) return { driverId: row.original_driver_id, identity: 'driver_id' };
    const named = byName.get((row.original_driver_name ?? '').trim()) ?? [];
    if (named.length === 1) return { driverId: named[0].id, identity: 'name_only' };
    return { driverId: null, identity: named.length > 1 ? 'ambiguous' : 'unresolved' };
  };
}

export function readRealTrips(args: {
  year: number;
  month: number;
  rows: readonly RealTripRow[];
  drivers: readonly RealTripDriverRef[];
  timeZone: string;
  operatingDayStartHour: number;
  /** The company's cars; only the type of a Reidey trip's car is read from them. */
  cars?: readonly RealTripCarRef[];
}): RealTripsRead {
  const carTypeOf = carTypeFinder(args.cars ?? []);
  const prefix = `${args.year}-${String(args.month).padStart(2, '0')}-`;
  const resolve = resolverFor(args.drivers);
  const unreadableAmounts: RealTripsRead['unreadableAmounts'] = [];
  const trips: RealTrip[] = [];
  let simulatedSkipped = 0;
  let outsideMonth = 0;

  for (const row of args.rows) {
    if (row.is_simulated !== false) {
      // A simulated ride is not a record, and a row that does not say is not one either.
      simulatedSkipped += 1;
      continue;
    }
    const startMs = instant(row.start_at);
    const operatingDay = startMs !== null ? operatingDayIn(startMs, args.timeZone, args.operatingDayStartHour) : row.trip_date;
    if (!operatingDay.startsWith(prefix)) {
      outsideMonth += 1;
      continue;
    }
    const who = resolve(row);
    const raw = storedRowOf(row);
    trips.push({
      label: 'IMPORTIERT',
      tripId: row.id,
      importId: row.import_id,
      tripDate: row.trip_date,
      startMs,
      endMs: instant(row.end_at),
      startTime: row.start_time,
      endTime: row.end_time,
      operatingDay,
      dayFrom: startMs !== null ? 'start_at' : 'trip_date',
      driverId: who.driverId,
      driverName: row.original_driver_name ?? '',
      identity: who.identity,
      plate: row.car_identifier,
      pickup: row.route_start,
      destination: row.route_end,
      fareCents: cents(row, 'price_amount', unreadableAmounts),
      tipCents: cents(row, 'tip_amount', unreadableAmounts),
      fareStoredCents: storedCents(row, 'price_amount'),
      tipStoredCents: storedCents(row, 'tip_amount'),
      cashCents: cents(row, 'cash_amount', unreadableAmounts),
      onlineCents: cents(row, 'online_amount', unreadableAmounts),
      actionCents: cents(row, 'action_amount', unreadableAmounts),
      status: row.trip_status ?? 'unknown',
      canceled: row.is_canceled === true,
      declinedFeeCents: Number.isSafeInteger(row.declined_fee_cents) ? row.declined_fee_cents as number : 0,
      sourceRowKey: row.source_row_key,
      raw,
      orderTransmittedMs: instant(row.order_transmitted_at ?? null),
      ...(raw !== null && isReideyRow(raw) ? { carType: carTypeOf(row.car_identifier) } : {}),
    });
  }

  trips.sort((a, b) => a.operatingDay.localeCompare(b.operatingDay)
    || (a.startMs ?? Infinity) - (b.startMs ?? Infinity)
    || a.tripId.localeCompare(b.tripId));
  const days = new Map<string, Set<string>>();
  for (const t of trips) {
    if (t.driverId === null) continue;
    days.set(t.driverId, (days.get(t.driverId) ?? new Set()).add(t.operatingDay));
  }
  return {
    trips,
    days,
    unattributed: trips.filter(t => t.driverId === null),
    unreadableAmounts,
    simulatedSkipped,
    outsideMonth,
  };
}

/** A plate as two systems write it: case, spaces and hyphens do not distinguish one. */
export const plateKey = (plate: string): string => plate.toUpperCase().replace(/[\s-]+/g, '');

/** The minutes a real trip holds its vehicle, where both ends are known instants. */
export function realVehicleWindows(trips: readonly RealTrip[]): Map<string, { start: number; end: number; tripId: string }[]> {
  const out = new Map<string, { start: number; end: number; tripId: string }[]>();
  for (const t of trips) {
    if (!t.plate || t.startMs === null || t.endMs === null || t.endMs <= t.startMs) continue;
    const key = plateKey(t.plate);
    out.set(key, [...(out.get(key) ?? []), { start: t.startMs, end: t.endMs, tripId: t.tripId }]);
  }
  return out;
}

/** The month's real trips were read and there were none: not the same as never having looked. */
export function noRealTrips(): RealTripsRead {
  return { trips: [], days: new Map(), unattributed: [], unreadableAmounts: [], simulatedSkipped: 0, outsideMonth: 0 };
}

/** The same read cut to the chosen days (24.12.2026). The whole month passes through unchanged. */
export function realTripsInRange(read: RealTripsRead, range: DayRange | undefined): RealTripsRead {
  if (!range) return read;
  const trips = read.trips.filter(t => dayInRange(t.operatingDay, range));
  const kept = new Set(trips.map(t => t.tripId));
  const days = new Map<string, Set<string>>();
  for (const [driverId, held] of read.days) {
    const inside = [...held].filter(day => dayInRange(day, range));
    if (inside.length > 0) days.set(driverId, new Set(inside));
  }
  return {
    ...read,
    trips,
    days,
    unattributed: read.unattributed.filter(t => kept.has(t.tripId)),
    unreadableAmounts: read.unreadableAmounts.filter(u => kept.has(u.tripId)),
  };
}

/** A real trip that is no ride of the book: a declined order (spec section 10, sheet 1). */
export const isRealDeclined = (t: RealTrip): boolean => t.status === 'declined';

/**
 * The real trips a book carries: every real trip of the read except declined orders. The one rule for the
 * Monatsabschluss, the downloaded Fahrtenbuch (IMPORTIERT rows) and the screen's count (brief 26.12.2026, D1).
 */
export const bookRealTrips = (result: FullMonthResult): RealTrip[] => (result.realTrips?.trips ?? []).filter(t => !isRealDeclined(t));
