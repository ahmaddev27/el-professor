/**
 * Protected trips (geschützte Fahrten) in the two historical wizards: the guards
 * every step that moves a ride goes through.
 *
 * Rule preserved (owner, 06.12.2026, PR 2 defaults 4, 6 and 8): a protected
 * trip is carried, not planned. No step may put one in the Arbeitsstunden
 * wizard's `shiftMap` (moved to the owner's free time) or `noteReassignments`
 * (handed to another driver because of a note), and no export may patch its
 * row. It stays where it is as occupancy: its vehicle and its driver are busy
 * at its time. A trip is protected exactly when the loader stamped
 * `protectedOriginalDriverId` on it (`stampProtectedTrips`), so for a month
 * without links every guard here passes everything through.
 *
 * Pure: no React, no database, no dictionary. A refusal carries German text
 * and its key beside it, for `engineText` on the screen.
 */
import type { EngineMessageKey, EngineMessageVars } from '../i18n/engineMessageTypes';

export interface ProtectedRideFields {
  protectedOriginalDriverId?: string | null;
}

/** A ride or trip the loader stamped as protected. */
export function isProtectedRide(ride: ProtectedRideFields | null | undefined): boolean {
  return ride != null && ride.protectedOriginalDriverId !== undefined;
}

/** A block whose marker says it holds a protected ride, or any of whose rides is one. */
export function blockHoldsProtectedTrip(block: {
  protected?: unknown;
  rides?: ReadonlyArray<ProtectedRideFields> | null;
}): boolean {
  if (block.protected) return true;
  return (block.rides ?? []).some(isProtectedRide);
}

/** The blocks a mover may consider: every block that holds no protected ride. */
export function withoutProtectedBlocks<T extends { protected?: unknown; rides?: ReadonlyArray<ProtectedRideFields> | null }>(
  blocks: readonly T[],
): T[] {
  return blocks.filter(b => !blockHoldsProtectedTrip(b));
}

/** The ids of the protected trips in a load. */
export function protectedTripIds(trips: ReadonlyArray<{ id: string } & ProtectedRideFields> | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const trip of trips ?? []) if (isProtectedRide(trip)) ids.add(trip.id);
  return ids;
}

/** The trip ids a plan's maps would move or reassign that are protected now. */
export function planProtectedTripIds(
  trips: ReadonlyArray<{ id: string } & ProtectedRideFields>,
  shiftMapEntries: Iterable<readonly [string, unknown]>,
  noteReassignmentsEntries: Iterable<readonly [string, unknown]>,
): string[] {
  const protectedIds = protectedTripIds(trips);
  if (protectedIds.size === 0) return [];
  const named = new Set<string>();
  for (const [tripId] of shiftMapEntries) if (protectedIds.has(tripId)) named.add(tripId);
  for (const [tripId] of noteReassignmentsEntries) if (protectedIds.has(tripId)) named.add(tripId);
  return [...named].sort();
}

export type ProtectedPlanSource = 'saved' | 'live';

/**
 * Refuses an Arbeitsstunden export whose plan would change a protected trip.
 *
 * - `saved` (owner, 06.12.2026, PR 2 default 6): a plan saved before a note
 *   referred to a trip may move that trip. Dropping the move would export a
 *   Fahrtenbuch the plan never made, so no file is written and the operator is
 *   told the two ways out. Old saved plans are not migrated.
 * - `live`: the movers never put a protected trip in a map, so this is a defect
 *   of ours, and like every such defect it writes no file.
 */
export class ProtectedTripPlanError extends Error {
  readonly messageKey: EngineMessageKey;
  readonly messageVars: EngineMessageVars;
  readonly tripIds: string[];

  constructor(tripIds: string[], source: ProtectedPlanSource) {
    const count = tripIds.length;
    super(source === 'saved'
      ? `Dieser gespeicherte Plan ändert ${count} geschützte Fahrt(en) (Fahrten zur Notiz). Es wurde keine Datei erstellt. `
        + 'Entfernen Sie die Verknüpfung auf der Seite Notizen oder planen Sie den Monat neu.'
      : `Der Plan würde ${count} geschützte Fahrt(en) (Fahrten zur Notiz) ändern. Es wurde keine Datei erstellt. Planen Sie den Monat neu.`);
    this.name = 'ProtectedTripPlanError';
    this.messageKey = source === 'saved'
      ? 'engine.hwh.protected.savedPlanRefused'
      : 'engine.hwh.protected.planRefused';
    this.messageVars = { count };
    this.tripIds = tripIds;
  }
}

export function assertPlanSparesProtectedTrips(
  trips: ReadonlyArray<{ id: string } & ProtectedRideFields>,
  shiftMapEntries: Iterable<readonly [string, unknown]>,
  noteReassignmentsEntries: Iterable<readonly [string, unknown]>,
  source: ProtectedPlanSource,
): void {
  const named = planProtectedTripIds(trips, shiftMapEntries, noteReassignmentsEntries);
  if (named.length > 0) throw new ProtectedTripPlanError(named, source);
}

/** The parts of a sheet cell an export writes. */
export interface ExportCellLike {
  t?: string;
  v?: unknown;
  w?: string;
}

/**
 * Is a written cell exactly the source cell? The live export clones every cell
 * of a protected trip's row, so a difference here means a patch reached the row
 * and the file must not be written. An absent source cell is written as an empty
 * one (`t: 'z'`).
 */
export function protectedCellUnchanged(source: ExportCellLike | undefined, written: ExportCellLike): boolean {
  if (!source) return written.t === 'z' && written.v === undefined;
  return written.t === source.t && written.v === source.v && written.w === source.w;
}
