/**
 * Protected trips (geschützte Fahrten): the browser's half of the rule that
 * `supabase/migrations/20261206140000_driver_note_protected_trips.sql` enforces.
 *
 * A driver note may reference one or more Fahrtenbuch trips through
 * `public.driver_note_trips`. A trip with a live link (`removed_at IS NULL`) is
 * protected: every derived Fahrtenbuch, every planning run and every export
 * carries it exactly as imported. A protected trip is carried, not planned —
 * the engines plan the other trips around it and never move it, and the
 * database refuses any write that would change its driver.
 *
 * This module is pure (no Supabase, no React), so the engines, the screens and
 * the tests share one definition.
 */

/** Why the database would refuse to protect a trip. Order matters: it is the
 *  order in which the link's INSERT trigger checks, so a trip that is both
 *  cancelled and reassigned reports `trip_canceled` here and there alike. */
export type ProtectableTripProblem = 'trip_canceled' | 'trip_simulated' | 'trip_already_reassigned';

export interface ProtectableTripFields {
  original_driver_id: string | null;
  original_driver_name: string | null;
  assigned_driver_id: string | null;
  assigned_driver_name: string | null;
  is_canceled: boolean | null;
  is_simulated?: boolean | null;
}

/**
 * `null` when the trip can be protected, otherwise the reason the link's
 * INSERT trigger (`app_private.driver_note_trips_check_insert`) refuses it.
 *
 * Only an unchanged trip can be protected (owner, 06.12.2026, default 3):
 * "unchanged" is `assigned_driver_id IS NOT DISTINCT FROM original_driver_id`,
 * and when both ids are NULL the names are compared the same way. A trip whose
 * original driver is unknown CAN be protected; it then stays without a driver.
 *
 * `protectedTrips.test.ts` reads the migration's trigger body and fails when
 * the two part.
 */
export function protectableTripProblem(trip: ProtectableTripFields): ProtectableTripProblem | null {
  if (trip.is_canceled === true) return 'trip_canceled';
  if (trip.is_simulated === true) return 'trip_simulated';
  if (!sameNullable(trip.assigned_driver_id, trip.original_driver_id)) return 'trip_already_reassigned';
  if (trip.assigned_driver_id === null && trip.original_driver_id === null
      && !sameNullable(trip.assigned_driver_name, trip.original_driver_name)) {
    return 'trip_already_reassigned';
  }
  return null;
}

/** SQL's `IS NOT DISTINCT FROM` for two nullable values. `undefined` counts as NULL. */
function sameNullable(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a ?? null) === (b ?? null);
}

/** One live link, as the browser reads it (`removed_at IS NULL` only). */
export interface ProtectedTripLink {
  linkId: string;
  tripId: string;
  noteId: string;
  /** The note's `note_type` (one of the ten in `driver_notes_note_type_known`), or null when unreadable. */
  noteType: string | null;
  noteDriverId: string | null;
  noteVerificationStatus: string | null;
  /** How the link was made: `manual` or `automatic_reidey` (absent in an older answer, read as manual). */
  linkMethod?: string | null;
}

/** Trip id → its live links. A trip is protected exactly when it has an entry. */
export type ProtectedTripIndex = ReadonlyMap<string, readonly ProtectedTripLink[]>;

export function indexProtectedTripLinks(links: readonly ProtectedTripLink[]): Map<string, ProtectedTripLink[]> {
  const byTrip = new Map<string, ProtectedTripLink[]>();
  for (const link of links) {
    const list = byTrip.get(link.tripId);
    if (list) list.push(link);
    else byTrip.set(link.tripId, [link]);
  }
  return byTrip;
}

/**
 * The loaders' stamp (owner, 06.12.2026, PR 2 default 1): a trip the index
 * names that is neither cancelled nor simulated gains
 * `protectedOriginalDriverId` — its `original_driver_id`, which may be null.
 * Every other trip comes back as the same object, so a month without links
 * reaches the engines exactly as it did before. No engine reads the database:
 * this stamp is how they learn which trips are carried, not planned.
 */
export function stampProtectedTrips<T extends {
  id: string;
  original_driver_id: string | null;
  is_canceled: boolean | null;
  is_simulated?: boolean | null;
  protectedOriginalDriverId?: string | null;
}>(trips: readonly T[], index: ProtectedTripIndex): T[] {
  if (index.size === 0) return [...trips];
  return trips.map(trip => {
    if (!index.has(trip.id) || trip.is_canceled === true || trip.is_simulated === true) return trip;
    return { ...trip, protectedOriginalDriverId: trip.original_driver_id ?? null };
  });
}

/**
 * The database's refusals that a screen names in the user's language. The
 * value is a dictionary key; a HINT not in this table shows the database's own
 * German sentence (`error.message`), never a raw code — the platformRpc.ts
 * shape, so a refusal added later in SQL still reads as a sentence.
 */
export const PROTECTED_TRIP_HINT_KEYS = {
  trip_canceled: 'protectedTrips.error.tripCanceled',
  trip_simulated: 'protectedTrips.error.tripSimulated',
  trip_already_reassigned: 'protectedTrips.error.tripAlreadyReassigned',
  company_mismatch: 'protectedTrips.error.companyMismatch',
  trip_protected: 'protectedTrips.error.tripProtected',
  protected_trip_in_change_set: 'protectedTrips.error.protectedTripInChangeSet',
  note_has_protected_trips: 'protectedTrips.error.noteHasProtectedTrips',
  import_has_protected_trips: 'protectedTrips.error.importHasProtectedTrips',
  link_removal_only: 'protectedTrips.error.linkRemovalOnly',
} as const;

export type ProtectedTripHint = keyof typeof PROTECTED_TRIP_HINT_KEYS;

/** The dictionary key for a database refusal, or null when the HINT is not ours. */
export function protectedTripHintKey(hint: string | null | undefined): (typeof PROTECTED_TRIP_HINT_KEYS)[ProtectedTripHint] | null {
  if (!hint) return null;
  return Object.prototype.hasOwnProperty.call(PROTECTED_TRIP_HINT_KEYS, hint)
    ? PROTECTED_TRIP_HINT_KEYS[hint as ProtectedTripHint]
    : null;
}

/**
 * The sentence a screen shows for a failed write: the translated refusal when
 * the HINT is one of ours, otherwise the database's own message.
 */
export function protectedTripErrorText(
  t: (key: (typeof PROTECTED_TRIP_HINT_KEYS)[ProtectedTripHint] | 'protectedTrips.error.generic') => string,
  error: { message?: string | null; hint?: string | null } | null | undefined,
): string {
  const key = protectedTripHintKey(error?.hint);
  if (key) return t(key);
  // Never an empty sentence: a caller that shows it as a toast would show nothing.
  return error?.message?.trim() || t('protectedTrips.error.generic');
}

/**
 * The protected blocks a Phase 3 result kept with their original driver, and
 * what they carried: the protected trips and the block's ordinary trips, which
 * went with them rather than through the planner's choice.
 */
export function protectedCarriedCounts(
  assigned: ReadonlyArray<{ trip_ids: readonly string[]; protected?: { tripIds: readonly string[] } }>,
): { blocks: number; protectedTrips: number; ordinaryTrips: number } {
  let blocks = 0;
  let protectedTrips = 0;
  let ordinaryTrips = 0;
  for (const block of assigned) {
    if (!block.protected) continue;
    blocks++;
    protectedTrips += block.protected.tripIds.length;
    ordinaryTrips += block.trip_ids.length - block.protected.tripIds.length;
  }
  return { blocks, protectedTrips, ordinaryTrips };
}
