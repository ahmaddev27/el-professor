import { operatingDayIn } from './period';
import type { SimulationTenantSettings } from './tenantSettings';
import type { SimRide } from './types';

// A leaf of the book's modules: monthWorkbook.ts and realBookRows.ts both read these, neither may import the other for them.

/**
 * What Uber's export writes in a cell that has no value: the two-character null
 * marker the importer reads as an empty cell (`isMissingCell`, and the parser's
 * own fixtures write it in `Geplante Abholzeit`, in the clock times of a
 * cancelled ride and in its driver). Used only where the generator has no value
 * to write, never to hide one it has.
 */
export const FAHRTENBUCH_NO_VALUE = '\\N';

export const dayOfRide = (ride: SimRide, s: SimulationTenantSettings): string =>
  operatingDayIn(ride.startMs ?? ride.orderTransmittedMs, s.timeZone, s.operatingDayStartHour);

export const STATUS_WORD: Record<SimRide['status'], string> = {
  completed: 'abgeschlossen', cancelled: 'storniert',
};
