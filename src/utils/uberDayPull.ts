import { addDaysIso, diffDaysIso, type UnmatchedEarner } from '../../supabase/functions/_shared/uber-earnings-core';
import type { DriverLinks, WeekEarnings } from './uberEarningsImport';

/** Days per request; equals `MAX_DAY_MODE_DAYS` in the shared core. */
export const DAYS_PER_REQUEST = 3;

export interface DayPiece { from: string; to: string }

/** Cuts an inclusive range into requests of at most three days, in date order. */
export function dayPieces(from: string, to: string): DayPiece[] {
  const pieces: DayPiece[] = [];
  for (let start = from; diffDaysIso(start, to) >= 0; start = addDaysIso(start, DAYS_PER_REQUEST)) {
    const end = addDaysIso(start, DAYS_PER_REQUEST - 1);
    pieces.push({ from: start, to: diffDaysIso(end, to) >= 0 ? end : to });
  }
  return pieces;
}

export interface PulledPiece {
  weeks: WeekEarnings[];
  links: DriverLinks;
  unmatched: UnmatchedEarner[];
}

const sameEarner = (a: UnmatchedEarner, b: UnmatchedEarner) =>
  a.uberDriverUuid !== null && b.uberDriverUuid !== null ? a.uberDriverUuid === b.uberDriverUuid : a.name === b.name;

/**
 * One preview out of the pieces: days in order, links joined, an earner met
 * twice listed once with trips summed. Each day keeps its own earners
 * (`WeekEarnings.unmatched`), and those, with their figures, are what is booked
 * without a driver; the joined list names the earners and its figures are the
 * first day's, read by nothing that books.
 */
export function mergePieces(pieces: readonly PulledPiece[]): PulledPiece {
  const unmatched: UnmatchedEarner[] = [];
  for (const earner of pieces.flatMap(p => p.unmatched)) {
    const known = unmatched.find(u => sameEarner(u, earner));
    if (!known) unmatched.push({ ...earner });
    else if (earner.trips !== null) known.trips = (known.trips ?? 0) + earner.trips;
  }
  return {
    weeks: pieces.flatMap(p => p.weeks),
    links: Object.assign({}, ...pieces.map(p => p.links)) as DriverLinks,
    unmatched,
  };
}
