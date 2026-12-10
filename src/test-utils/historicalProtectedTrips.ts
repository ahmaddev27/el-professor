/**
 * Test fixtures for protected trips (geschützte Fahrten) in the historical
 * engines: one invented ride per call, stamped the way the loader stamps a trip
 * a driver note refers to. Invented names and plates only.
 *
 * Used by the Brutto-Gehälter wizard's render test; no product code imports it.
 */
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';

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
