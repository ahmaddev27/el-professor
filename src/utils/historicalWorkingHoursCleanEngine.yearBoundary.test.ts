/**
 * A block that runs across 31.12. into 01.01. must see 01.01. as a holiday:
 * the holiday set covers every calendar year the block touches.
 *
 * Mutation control (run by hand): use only the start year's set in
 * `holidaysCoveringSpan` -> "prices a Silvester night with 01.01. as a holiday" fails.
 */
import { describe, expect, it } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { buildVehicleBlocksForHistoricalWorkingHours } from './historicalWorkingHoursCleanEngine';

function trip(): FahrtenbuchTrip {
  return {
    id: 'demo-1', company_id: 'c-1', import_id: 'imp-1',
    trip_date: '2026-12-31', start_time: '22:00:00', end_time: '05:00:00',
    duration_minutes: null, original_driver_id: 'd1', original_driver_name: 'Demo Fahrer',
    assigned_driver_id: 'd1', assigned_driver_name: 'Demo Fahrer',
    car_id: null, car_identifier: 'DEMO-1',
    raw_data_json: { 'Uhrzeit des Fahrtbeginns': '2026-12-31T22:00', 'Uhrzeit des Fahrtendes': '2027-01-01T05:00' }, is_canceled: false,
    source_row_index: 1,
  } as unknown as FahrtenbuchTrip;
}

describe('year boundary in finalizeBlock', () => {
  it('prices a Silvester night with 01.01. as a holiday', () => {
    const { blocks } = buildVehicleBlocksForHistoricalWorkingHours([trip()]);
    expect(blocks).toHaveLength(1);
    const l = blocks[0].lohnart;
    const h = (n: number) => n * 3600;
    // 31.12. 22:00 -> 01.01. 05:00: 31.12. from 14:00 is holiday (2 h), 01.01. whole day (5 h)
    expect(l.totalSec).toBe(h(7));
    expect(l.holidaySec).toBe(h(7));
    expect(l.holiday150Sec).toBe(0);
    expect(l.night25Sec).toBe(h(3));   // 22-24 on 31.12. and 04-05 on 01.01.
    expect(l.night40Sec).toBe(h(4));   // 00-04 on 01.01., begun before 0 Uhr
  });
});
