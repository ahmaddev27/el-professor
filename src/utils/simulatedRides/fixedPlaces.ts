import { addressKey as canonicalAddressKey } from '../../../supabase/functions/_shared/geocode-core';
import { isRealDeclined, plateKey, type RealTrip } from './realTrips';
import { reideyRowInUberWords } from './reideyRowWords';
import { pointKey } from './travelModel';
import { isNoteRide, type GeoPoint, type SimRide } from './types';

/**
 * Where a fixed ride stands (28.12.2026): a ride typed on a note, or a real trip, whose two
 * addresses the geocoder located. The run is handed the located points by address text; a text
 * the geocoder did not locate has no point, and the ride then stands where it stood before.
 */
export type AddressPoints = ReadonlyMap<string, GeoPoint>;

/**
 * The key an address text is located under: the geocoder's own (geocode-core), so two spellings the
 * company's address cache holds as one address are one address here too.
 */
export const addressKey = (text: string): string => canonicalAddressKey(text);

/** The located point of an address text, or undefined. */
export const pointOfAddress = (points: AddressPoints | undefined, text: string): GeoPoint | undefined =>
  points?.get(addressKey(text));

/**
 * A typed ride whose places were not located stands at the base anchor: both its places carry
 * the base's point, so nothing is driven to it or from it but the base. A typed ride with located
 * places is driven to and from like any other ride.
 */
/** The plate keys that name exactly one car of the fleet: a trip's car is read from its plate only then. */
export function fleetPlateKeys(plates: readonly string[]): Set<string> {
  const count = new Map<string, number>();
  for (const plate of plates) count.set(plateKey(plate), (count.get(plateKey(plate)) ?? 0) + 1);
  return new Set([...count].filter(([, n]) => n === 1).map(([key]) => key));
}

/**
 * A real trip that may be built into a duty (28.12.2026): a driving job (not cancelled, not declined) with both instants, a
 * driver named by id, one car of the fleet by its plate, and both address texts. Whether its addresses are
 * located, and whether the duty fits, decides the rest. The browser asks the locator for these trips only.
 */
export function isEmbeddingCandidate(t: RealTrip, fleet: ReadonlySet<string>): boolean {
  return !t.canceled && t.status !== 'cancelled' && !isRealDeclined(t) && t.startMs !== null && t.endMs !== null && t.endMs > t.startMs
    && t.driverId !== null && t.plate !== null && fleet.has(plateKey(t.plate))
    && (t.pickup ?? '').trim() !== '' && (t.destination ?? '').trim() !== '';
}

/**
 * Whether the stored row holds a Kilometer cell. Only an EMPTY cell (none, blank, the row stores no row) is filled
 * with the routed kilometres, and only inside the marked file (owner, 28.12.2026); a stored value, 0 included, stays.
 */
export function hasStoredKilometres(t: RealTrip): boolean {
  const raw = t.raw ? reideyRowInUberWords(t.raw, t.carType ?? null) : null;
  const value = raw?.['Kilometer'];
  if (value === null || value === undefined) return false;
  return typeof value === 'number' ? true : String(value).trim() !== '';
}

export const isAnchoredNoteRide = (ride: SimRide, base: GeoPoint): boolean =>
  isNoteRide(ride) && pointKey(ride.pickup) === pointKey(base) && pointKey(ride.dropoff) === pointKey(base);
