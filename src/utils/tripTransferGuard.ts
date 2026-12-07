/**
 * The check a transfer runs before its first write.
 *
 * A transfer is a loop of `reassign_fahrtenbuch_trip` calls with no transaction,
 * so a refusal part way through leaves the earlier trips already moved. A
 * protected trip (one a driver note refers to) is refused by the database, and a
 * cancelled trip must never be reassigned, so the whole set is checked up front
 * and nothing is written when one of them is in it.
 */

export type TransferGuardReason = 'protected' | 'canceled';

export type TransferGuardResult =
  | { ok: true }
  | { ok: false; reason: TransferGuardReason; tripIds: string[] };

export interface TransferGuardInput {
  tripIds: readonly string[];
  protectedTripIds: ReadonlySet<string>;
  canceledTripIds: ReadonlySet<string>;
}

/** Protected is reported before cancelled: it is the one the operator can act on. */
export function checkTripTransfer(input: TransferGuardInput): TransferGuardResult {
  const protectedHits = input.tripIds.filter(id => input.protectedTripIds.has(id));
  if (protectedHits.length > 0) return { ok: false, reason: 'protected', tripIds: protectedHits };
  const canceledHits = input.tripIds.filter(id => input.canceledTripIds.has(id));
  if (canceledHits.length > 0) return { ok: false, reason: 'canceled', tripIds: canceledHits };
  return { ok: true };
}

/** A trip that can be ticked for a transfer: neither protected nor cancelled. */
export function isTripTransferable(
  tripId: string,
  protectedTripIds: ReadonlySet<string>,
  canceledTripIds: ReadonlySet<string>,
): boolean {
  return !protectedTripIds.has(tripId) && !canceledTripIds.has(tripId);
}
