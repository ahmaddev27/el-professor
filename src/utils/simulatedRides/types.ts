export interface GeoPoint {
  lat: number;
  lon: number;
}

/** A real address from the pool, formatted the way the Uber export writes it. */
export interface PoolAddress extends GeoPoint {
  label: string;
  /**
   * The largest distance, in metres, the geocoder's house-level point may sit
   * from this address's seed point before the pool verification drops it as
   * `moved`. Only a neighbour candidate carries it (`expandWithNeighbours`),
   * where the seed is an inherited guess (the source address's point) and a
   * real house farther along the same street is legitimately beyond
   * `SAME_PLACE_METERS`. The geocoder has already proved the house real at the
   * exact number and postal code, so this widens the seed-anchor sanity bound
   * only, never the house-level check. A real pool address leaves it undefined
   * and holds to `SAME_PLACE_METERS`; it is never propagated to a kept address.
   */
  maxMoveMeters?: number;
}

export interface SimVehicle {
  plate: string;
  type: string;
  /** `cars.id`, when the caller knew it; the calendar month always does. */
  id?: string;
}

export interface SimDriver {
  name: string;
  /**
   * `drivers.id`, when the caller knew it.
   *
   * It was always **present at runtime** — `runShift` spreads its `owner` onto
   * every ride, and `generateFullMonth` passes a driver object that carries its
   * id — but the type did not say so, so every reader grouped rides by the
   * driver's **name**. Two drivers of one company with the same name therefore
   * merged into one row of a per-driver total, and the external audit's section
   * 5 is explicit that a driver is matched on the UUID and never on the name
   * alone. Declaring it is what lets a reader group by the id and fall back to
   * the name only when there is none.
   *
   * Optional, because a driver read by name alone has no id, and `undefined`
   * says that where an empty string would not.
   */
  id?: string;
}

export interface GeneratorOptions {
  minShiftMinutes: number;
  maxShiftMinutes: number;
  /** Idle time between two shifts of one vehicle. */
  minVehicleGapMinutes: number;
  /** A driver starts no shift sooner than this after his last one ended. */
  minDriverRestMinutes: number;
  cancellationShare: number;
  tipShare: number;
  /** Share paid through the app; the rest is cash ("Bar"). */
  appPaymentShare: number;
  prebookedShare: number;
  /**
   * The fixed part of the safety margin on every empty drive, in seconds
   * (`repositioning.ts`). A generator option, so the month says which margin
   * built it.
   */
  repositioningMarginSeconds: number;
  /** The proportional part of that margin, in percent of the leg's road time. */
  repositioningMarginPercent: number;
}

export interface SimShift {
  id: string;
  vehicle: SimVehicle;
  driver: SimDriver;
  /** The operating day (starts 04:00), YYYY-MM-DD. */
  operatingDay: string;
  startMs: number;
  /**
   * The shift's real end: the last ride's end or, when the company requires the
   * car back at the base (round 8), its arrival there.
   */
  endMs: number;
  /**
   * The end the shift was planned to, which the driver is on duty until. Set
   * by the calendar month (Round 8), where it decides the driver's hours and
   * his rest; the weeks generator leaves it out.
   */
  plannedEndMs?: number;
  /**
   * A duty over 360 minutes is two shifts, "parts", of one driver on one vehicle
   * and one operating day, with the statutory break between them (Round 8,
   * §4 ArbZG). The parts share `dutyId`; a single shift carries none of the
   * three fields. Rides and legs stay keyed by the shift's own `id`.
   */
  dutyId?: string;
  part?: 1 | 2;
  /** The break after part 1, at the base; on part 1 only. */
  breakAfter?: { startMs: number; endMs: number };
  /** The car is back at the base by the planned end, whatever the company's setting (part 1). */
  endsAtBase?: boolean;
  /**
   * The duty was built around a ride the office typed on a note, so it exists
   * whether or not the driver's weekday plan or window would have put one on
   * that day. Absent on every other shift.
   */
  fromNote?: true;
  /**
   * The real trips this shift was built around (28.12.2026), in time order; absent on every other shift. They
   * stand between its rides at their own times and are never in `month.rides`.
   */
  embedded?: EmbeddedTrip[];
  /** Internal bridge marker for an imported trip kept inside a simulated duty block. */
  bridgedRealTripId?: string;
}

/**
 * A real trip a duty was built around (28.12.2026). Its times are the record's and its places are where its two
 * stored addresses were located; nothing about the trip is changed. It is never in `month.rides`: the totals, the
 * verification and the run id never count it.
 */
export interface EmbeddedTrip {
  tripId: string;
  /** `label` is the stored Abholort text. */
  pickup: PoolAddress;
  /** `label` is the stored Zielort text. */
  dropoff: PoolAddress;
  startMs: number;
  endMs: number;
  /** The routed kilometres from the pickup to the drop-off, for the book's empty Kilometer cell only; null without a route. */
  routeKm: number | null;
}

/** One count per duty: a two-part duty counts at its first part only. */
export const startsDuty = (shift: Pick<SimShift, 'part'>): boolean => shift.part !== 2;

/**
 * What became of an order: a ride that happened, or an accepted one that did
 * not. A declined order (one the driver turned down) is not generated at all
 * since 01.12.2026; a real one is a `RealTrip` and never a `SimRide`.
 */
export type SimRideStatus = 'completed' | 'cancelled';

export interface SimRide {
  /**
   * The ride's stable identity in a generated month, set once the month's ride
   * list is final (`fullMonth.ts`). Optional only because
   * the generator builds a ride before that list exists (`runShift`), so the
   * type cannot be required without a placeholder id. A position in a sheet is
   * not an identity.
   */
  tripId?: string;
  shiftId: string;
  vehicle: SimVehicle;
  driver: SimDriver;
  status: SimRideStatus;
  orderReceivedMs: number;
  orderTransmittedMs: number;
  plannedPickupMs: number | null;
  /** Null for a cancelled ride: it kept no clock times. */
  startMs: number | null;
  endMs: number | null;
  /** The vehicle's position when the order was transmitted. */
  vehiclePosition: GeoPoint;
  pickup: PoolAddress;
  dropoff: PoolAddress;
  fare: number;
  tip: number;
  km: number;
  payment: 'App' | 'Bar';
  prebooked: boolean;
  /**
   * Present only on a ride the office typed on a driver note. Its text, km and
   * instants are the note's, and it has no measured geography: `pickup` and
   * `dropoff` carry the typed address as the label on the base's coordinates (the
   * anchor routing treats it by), and `vehiclePosition` is the base, written as
   * an empty cell. A check that reads a position must ask `isNoteRide` first.
   */
  note?: { noteId: string; noteRideId: string };
}

/** True for a ride typed on a note: nothing about its places is measured. */
export const isNoteRide = (ride: Pick<SimRide, 'note'>): boolean => ride.note !== undefined;

export interface GeneratedMonth {
  shifts: SimShift[];
  rides: SimRide[];
  /** Shifts planned but dropped (no free driver, or a clock reading that is not unique). */
  droppedShifts: number;
}
