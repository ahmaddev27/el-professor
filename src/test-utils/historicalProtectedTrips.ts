/**
 * Test fixtures for protected trips (geschützte Fahrten) in the historical
 * engines: one invented ride per call, stamped the way the loader stamps a trip
 * a driver note refers to. Invented names and plates only.
 *
 * Shared by the engine and export test files; no product code imports it.
 */
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import type { RegularDriverTarget } from '../utils/historicalWorkingHoursCleanEngine';

export function protectedTestTrip(
  id: string,
  vehicle: string,
  date: string,
  start: string,
  end: string,
  driverId: string | null,
  protectedFor?: string | null,
): FahrtenbuchTrip {
  return {
    id,
    company_id: 'c-1',
    import_id: 'imp-1',
    trip_date: date,
    start_time: start,
    end_time: end,
    duration_minutes: null,
    original_driver_id: driverId,
    original_driver_name: driverId ? `Fahrer ${driverId}` : '',
    assigned_driver_id: driverId,
    assigned_driver_name: driverId ? `Fahrer ${driverId}` : '',
    car_id: null,
    car_identifier: vehicle,
    // The cells as the import stores them, in the format the engines write back.
    raw_data_json: {
      'Uhrzeit des Fahrtbeginns': `${date} ${start}.000`,
      'Uhrzeit des Fahrtendes': `${date} ${end}.000`,
    },
    is_canceled: false,
    source_row_index: Number(id.replace(/\D/g, '')),
    ...(protectedFor !== undefined ? { protectedOriginalDriverId: protectedFor } : {}),
  } as unknown as FahrtenbuchTrip;
}

/** The same trips with every stamp removed: the month as it was before a note referred to them. */
export function withoutStamps(trips: FahrtenbuchTrip[]): FahrtenbuchTrip[] {
  return trips.map(t => {
    const { protectedOriginalDriverId: _drop, ...rest } = t as FahrtenbuchTrip & { protectedOriginalDriverId?: string | null };
    void _drop;
    return rest as FahrtenbuchTrip;
  });
}

export function protectedTestTarget(driverId: string, hours: number): RegularDriverTarget {
  const sec = hours * 3600;
  return {
    driverId,
    driverName: `Fahrer ${driverId}`,
    targetWorkSec: sec,
    targetHours: hours,
    targetBaseSec1000: sec,
    targetNight25Sec1500: sec,
    targetNight40Sec1501: sec,
    targetSundaySec1510: sec,
    targetHolidaySec: sec,
    targetTotalSec: sec,
  };
}
