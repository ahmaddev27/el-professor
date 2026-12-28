import { addressKey as canonicalAddressKey } from '../../../supabase/functions/_shared/geocode-core';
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
export const isAnchoredNoteRide = (ride: SimRide, base: GeoPoint): boolean =>
  isNoteRide(ride) && pointKey(ride.pickup) === pointKey(base) && pointKey(ride.dropoff) === pointKey(base);
