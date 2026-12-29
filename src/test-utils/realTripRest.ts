import type { FullMonthResult } from '../utils/simulatedRides/fullMonth';
import type { RealTrip } from '../utils/simulatedRides/realTrips';

/**
 * The shifts of one driver that run into one of that driver's real trips or into the rest around it, measured like
 * `checkRealTrips` (from the start to the planned end). A shift on a real trip's day is allowed since 28.12.2026, and
 * one over the trip or its rest is not. A cancelled trip and a trip without both instants cut nothing, so they are
 * left out. `trips` defaults to the month's own read; a control passes the trips of another run.
 */
export function shiftsIntoRealTripRest(
  result: FullMonthResult,
  driverId: string,
  trips: readonly RealTrip[] = result.realTrips?.trips ?? [],
): FullMonthResult['month']['shifts'] {
  const restMs = result.provenance.options.minDriverRestMinutes * 60_000;
  const held = trips.filter(t => t.driverId === driverId && !t.canceled && t.startMs !== null && t.endMs !== null);
  return result.month.shifts.filter(s => s.driver.id === driverId
    && held.some(t => s.startMs < t.endMs! + restMs && (s.plannedEndMs ?? s.endMs) > t.startMs! - restMs));
}
