/**
 * The browser's half of `public.note_trip_proposals` (protected trips, PR 3):
 * grouping what the database proposes for a driver's ride start, the labels,
 * and the reasons a proposal cannot be ticked. Pure, so the Notes page and the
 * dialog only draw it. Nothing here links a trip: the office confirms.
 *
 * The window and plate rules are twins of the SQL; the database decides, and
 * `noteTripProposals.test.ts` reads the migration so the constants cannot drift.
 */
import { protectableTripProblem, type ProtectableTripFields } from './protectedTrips';
import { TRIP_PROBLEM_KEYS } from './noteTripWindow';

export const PROPOSAL_WINDOW_MINUTES = 90;
export const PROPOSAL_LIMIT = 10;
export const PROPOSAL_MAX_NOTES = 100;
/** 50 notes x 10 proposals = 500 rows, well under PostgREST's silent 1000-row cap. */
export const PROPOSAL_CHUNK = 50;

export type VehicleMatch = 'same_car' | 'same_plate' | 'unchecked';

export interface Proposal extends ProtectableTripFields {
  note_id: string;
  trip_id: string;
  proposal_rank: number;
  distance_seconds: number;
  vehicle_match: VehicleMatch;
  previously_removed: boolean;
  trip_date: string;
  start_at: string | null;
  start_time: string | null;
  end_time: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  assignment_planning_run_id: string | null;
}

/** Note id to its proposals, best first. A note the database did not answer for has no entry. */
export function groupProposals(rows: readonly Proposal[]): Map<string, Proposal[]> {
  const byNote = new Map<string, Proposal[]>();
  for (const row of rows) {
    const list = byNote.get(row.note_id);
    if (list) list.push(row);
    else byNote.set(row.note_id, [row]);
  }
  for (const list of byNote.values()) list.sort((a, b) => a.proposal_rank - b.proposal_rank);
  return byNote;
}

export function proposalCount(map: ReadonlyMap<string, readonly Proposal[]>, noteId: string): number {
  return map.get(noteId)?.length ?? 0;
}

/** Ids in chunks of at most `PROPOSAL_CHUNK`, de-duplicated, first-seen order kept. */
export function chunkNoteIds(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids)];
  const chunks: string[][] = [];
  for (let i = 0; i < unique.length; i += PROPOSAL_CHUNK) chunks.push(unique.slice(i, i + PROPOSAL_CHUNK));
  return chunks;
}

export const PROPOSAL_LABEL_KEYS = {
  same_car: 'noteTrips.proposal.match.sameCar',
  same_plate: 'noteTrips.proposal.match.samePlate',
  unchecked: 'noteTrips.proposal.match.unchecked',
} as const satisfies Record<VehicleMatch, string>;

export function proposalLabelKey(match: VehicleMatch): (typeof PROPOSAL_LABEL_KEYS)[VehicleMatch] {
  return PROPOSAL_LABEL_KEYS[match];
}

/**
 * The dictionary key naming why a proposal cannot be ticked, or null. The
 * trip's own problem comes first (the order of the link trigger); a trip of
 * another original driver is refused here too, though the database never
 * proposes one, so a changed answer cannot tick a stranger's trip.
 */
export function proposalDisabledReason(
  row: ProtectableTripFields,
  noteDriverId: string,
): string | null {
  const problem = protectableTripProblem(row);
  if (problem) return TRIP_PROBLEM_KEYS[problem];
  if (row.original_driver_id !== null && row.original_driver_id !== noteDriverId) return 'noteTrips.warn.otherDriver';
  return null;
}

export type WindowComparator = (distanceMs: number, windowMs: number) => boolean;
const inclusive: WindowComparator = (distance, window) => distance <= window;

/** Both edges count, as in the SQL (`>=` and `<=` around the ride start). */
export function isWithinProposalWindow(
  tripStartMs: number,
  rideStartMs: number,
  windowMinutes: number = PROPOSAL_WINDOW_MINUTES,
  within: WindowComparator = inclusive,
): boolean {
  return within(Math.abs(tripStartMs - rideStartMs), windowMinutes * 60_000);
}

/**
 * The plate key the SQL compares: lower case, letters and digits only, and
 * null for blank text, the import's null spellings and anything without a
 * letter. `normalizePlate` differs (upper case, '' instead of null, no letter
 * rule), so it cannot stand in: a digits-only "1234" is a key there and none here.
 */
export function proposalPlateKey(plate: string | null | undefined): string | null {
  if (plate === null || plate === undefined) return null;
  const trimmed = plate.trim();
  if (trimmed === '' || ['\\n', 'null', 'undefined'].includes(trimmed.toLowerCase())) return null;
  if (!/[a-zA-ZÄÖÜäöü]/.test(plate)) return null;
  return plate.toLowerCase().replace(/[^a-z0-9]/g, '') || null;
}

export interface VehicleSide {
  carId: string | null;
  plate: string | null;
}

/** The SQL's vehicle term: the note's car, or an unknown or equal plate, never a contradiction. */
export function vehicleAllowed(note: VehicleSide, trip: VehicleSide): boolean {
  if (note.carId === null) return true;
  if (trip.carId === note.carId) return true;
  if (trip.carId !== null) return false;
  const tripKey = proposalPlateKey(trip.plate);
  const noteKey = proposalPlateKey(note.plate);
  return tripKey === null || noteKey === null || tripKey === noteKey;
}
