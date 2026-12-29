import type { Context } from './generator';
import { fleetPlateKeys, isEmbeddingCandidate, pointOfAddress, type AddressPoints } from './fixedPlaces';
import { NOTE_RIDE_REASON_TEXT, placesOf, type NoteRideNotPlacedReason, type NoteVehicle, type TypedPlaces } from './noteRides';
import { plateKey, type RealTrip } from './realTrips';

/**
 * Real trips built into a duty (28.12.2026). A trip is embeddable when it is a driving job of a known driver on one car of
 * the fleet, both its address texts are located, and the month's travel model has the drive from the base to its pickup and
 * from its drop-off home. A driver-day's trips are embedded ALL OR NOTHING: if one of its driving jobs cannot be, the day
 * keeps the rule it had (the plan cuts its window around the trips, the guard keeps the rest, `checkRealTrips` reads back).
 */
export interface EmbeddableTrip { trip: RealTrip; vehicle: NoteVehicle; places: TypedPlaces }

export type TripNotEmbeddedReason =
  | NoteRideNotPlacedReason
  | 'trip_incomplete'
  | 'trip_not_driven'
  | 'not_located'
  | 'locator_off'
  | 'locator_failed'
  | 'no_route'
  | 'day_not_embeddable'
  | 'day_refused';

/** German, for sheet H. */
export const TRIP_NOT_EMBEDDED_TEXT: Record<TripNotEmbeddedReason, string> = {
  ...NOTE_RIDE_REASON_TEXT,
  trip_incomplete: 'Die importierte Fahrt hat keinen Fahrer, kein Fahrzeug der Flotte, keine Zeiten oder keine Adressen',
  trip_not_driven: 'Die importierte Fahrt wurde abgelehnt oder storniert, also nicht gefahren',
  not_located: 'Eine Adresse der importierten Fahrt konnte nicht verortet werden',
  locator_off: 'Die Adresssuche ist ausgeschaltet, die Adressen der importierten Fahrt wurden nicht verortet',
  locator_failed: 'Die Adresssuche ist ausgefallen, die Adressen der importierten Fahrt wurden nicht verortet',
  no_route: 'Zwischen Betriebssitz und den Adressen der importierten Fahrt gibt es keine berechnete Strecke',
  day_not_embeddable: 'Eine andere importierte Fahrt desselben Fahrers an diesem Betriebstag kann nicht eingebaut werden',
  day_refused: 'Eine andere importierte Fahrt desselben Fahrers an diesem Betriebstag passt nicht in eine Schicht',
};

export interface EmbeddedTripRow {
  tripId: string;
  driverId: string;
  driverName: string;
  plate: string;
  day: string;
  startMs: number;
  endMs: number;
  placed: boolean;
  reason: TripNotEmbeddedReason | null;
}

/** What became of every real trip the embedding was tried for; absent from the result when nothing was tried. */
export interface EmbeddedTripsReport { seen: number; placed: number; notPlaced: number; rows: EmbeddedTripRow[] }

export interface EmbedSelection {
  embeddable: EmbeddableTrip[];
  /** Trips that cannot be embedded, with the reason; they stay as the guard holds them. */
  refused: Map<string, TripNotEmbeddedReason>;
}

export interface EmbedSelectEnv {
  vehicles: readonly NoteVehicle[];
  addressPoints?: AddressPoints;
  fixedPlacesStop?: 'locator_off' | 'locator_failed';
  /** Trips an earlier pass of the month chose and the placement refused, with its reason: not chosen again. */
  excluded?: ReadonlyMap<string, TripNotEmbeddedReason>;
  ctx: Context;
}

const NOTHING: EmbedSelection = { embeddable: [], refused: new Map() };

function unlocatedReason(env: EmbedSelectEnv): TripNotEmbeddedReason {
  return env.fixedPlacesStop ?? 'not_located';
}

function judge(trip: RealTrip, fleet: ReadonlySet<string>, env: EmbedSelectEnv): EmbeddableTrip | TripNotEmbeddedReason {
  const refusedBefore = env.excluded?.get(trip.tripId);
  if (refusedBefore) return refusedBefore;
  // A declined or status-cancelled order never ran, so it is never built into a duty. It still joins its driver-day
  // (the guard and the plan hold its window, they skip only `canceled`), so that day keeps today's rule.
  if (trip.status === 'cancelled' || trip.status === 'declined') return 'trip_not_driven';
  if (!isEmbeddingCandidate(trip, fleet)) return 'trip_incomplete';
  const from = pointOfAddress(env.addressPoints, trip.pickup as string);
  const to = pointOfAddress(env.addressPoints, trip.destination as string);
  if (!from || !to) return unlocatedReason(env);
  const places = placesOf({ fromAddress: trip.pickup as string, toAddress: trip.destination as string, startMs: trip.startMs as number, endMs: trip.endMs as number }, env);
  const vehicle = env.vehicles.find(v => plateKey(v.plate) === plateKey(trip.plate as string));
  if (!places || !vehicle) return places ? 'trip_incomplete' : 'no_route';
  return { trip, vehicle, places };
}

/**
 * The trips that can be built into a duty, driver-day by driver-day. Nothing is tried (and nothing is reported) when
 * the run has neither located points nor a reason for having none.
 */
export function selectEmbeddable(trips: readonly RealTrip[], env: EmbedSelectEnv): EmbedSelection {
  if (!env.addressPoints && !env.fixedPlacesStop) return NOTHING;
  const fleet = fleetPlateKeys(env.vehicles.map(v => v.plate));
  const days = new Map<string, { trip: RealTrip; verdict: EmbeddableTrip | TripNotEmbeddedReason }[]>();
  for (const trip of trips) {
    if (trip.canceled || trip.driverId === null) continue;
    const key = `${trip.driverId}|${trip.operatingDay}`;
    days.set(key, [...(days.get(key) ?? []), { trip, verdict: judge(trip, fleet, env) }]);
  }
  const embeddable: EmbeddableTrip[] = [];
  const refused = new Map<string, TripNotEmbeddedReason>();
  for (const list of days.values()) {
    const whole = list.every(x => typeof x.verdict !== 'string');
    for (const { trip, verdict } of list) {
      if (typeof verdict === 'string') refused.set(trip.tripId, verdict);
      else if (whole) embeddable.push(verdict);
      else refused.set(trip.tripId, 'day_not_embeddable');
    }
  }
  return { embeddable, refused };
}

/** The report of a selection and the placement's verdicts (`null` = embedded). */
export function embeddedReport(
  trips: readonly RealTrip[], selection: EmbedSelection, verdicts: ReadonlyMap<string, TripNotEmbeddedReason | null>,
  nameOf: (driverId: string) => string,
): EmbeddedTripsReport | null {
  const rows: EmbeddedTripRow[] = [];
  for (const trip of trips) {
    const reason = selection.refused.get(trip.tripId) ?? (verdicts.has(trip.tripId) ? verdicts.get(trip.tripId) ?? null : undefined);
    if (reason === undefined) continue;
    rows.push({
      tripId: trip.tripId, driverId: trip.driverId as string, driverName: nameOf(trip.driverId as string), plate: trip.plate ?? '',
      day: trip.operatingDay, startMs: trip.startMs ?? 0, endMs: trip.endMs ?? 0, placed: reason === null, reason,
    });
  }
  if (rows.length === 0) return null;
  const placed = rows.filter(r => r.placed).length;
  return { seen: rows.length, placed, notPlaced: rows.length - placed, rows };
}
