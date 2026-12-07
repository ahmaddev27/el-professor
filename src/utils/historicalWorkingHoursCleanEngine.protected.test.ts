/**
 * Protected trips (geschützte Fahrten) in the clean engine's block building and
 * regular assignment. A protected trip is carried, not planned: a block never
 * holds protected trips of two original drivers, a block holding one goes whole
 * to that driver, it is never surplus, and an overrun it causes is a warning.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - drop the C2 step in `buildVehicleBlocksForHistoricalWorkingHours`
 *    → "splits protected trips of two original drivers into two blocks"
 *  - drop `chainsHoldDifferentProtectedDrivers` from either merge check
 *    → "never merges a short protected piece into another driver's block"
 *  - make `protectedBlocks` empty in `assignRegularDriversToVehicleBlocks`
 *    → "gives a block holding a protected trip whole to its original driver"
 *  - count every overrun in `targetOverrunCount`
 *    → "reports an overrun the protected block causes as a warning, not an error"
 */
import { describe, expect, it } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import {
  assignRegularDriversToVehicleBlocks,
  buildVehicleBlocksForHistoricalWorkingHours,
  splitRidesByProtectedDriver,
  type RegularDriverTarget,
} from './historicalWorkingHoursCleanEngine';

const DATE = '2026-03-10';

function trip(
  id: string,
  vehicle: string,
  start: string,
  end: string,
  driverId: string | null,
  protectedFor?: string | null,
): FahrtenbuchTrip {
  return {
    id,
    company_id: 'c-1',
    import_id: 'imp-1',
    trip_date: DATE,
    start_time: start,
    end_time: end,
    duration_minutes: null,
    original_driver_id: driverId,
    original_driver_name: driverId ? `Fahrer ${driverId}` : '',
    assigned_driver_id: driverId,
    assigned_driver_name: driverId ? `Fahrer ${driverId}` : '',
    car_id: null,
    car_identifier: vehicle,
    raw_data_json: {},
    is_canceled: false,
    source_row_index: Number(id.replace(/\D/g, '')) || null,
    ...(protectedFor !== undefined ? { protectedOriginalDriverId: protectedFor } : {}),
  } as unknown as FahrtenbuchTrip;
}

function target(driverId: string, hours: number): RegularDriverTarget {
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

describe('splitRidesByProtectedDriver', () => {
  it('cuts only where a second original driver’s protected ride follows', () => {
    const rides = [
      { id: 'a' },
      { id: 'b', protectedOriginalDriverId: 'd1' },
      { id: 'c' },
      { id: 'd', protectedOriginalDriverId: 'd1' },
      { id: 'e', protectedOriginalDriverId: 'd2' },
      { id: 'f' },
      { id: 'g', protectedOriginalDriverId: null },
    ];
    expect(splitRidesByProtectedDriver(rides).map(p => p.map(r => r.id))).toEqual([
      ['a', 'b', 'c', 'd'],
      ['e', 'f'],
      ['g'],
    ]);
  });

  it('returns an ordinary chain as it came', () => {
    const rides: Array<{ id: string; protectedOriginalDriverId?: string | null }> = [{ id: 'a' }, { id: 'b' }];
    expect(splitRidesByProtectedDriver(rides)).toEqual([rides]);
  });
});

describe('protected trips in the block building', () => {
  it('splits protected trips of two original drivers into two blocks', () => {
    const result = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '09:00:00', 'd1', 'd1'),
      trip('t2', 'V-1', '09:20:00', '10:30:00', 'd2', 'd2'),
    ]);
    expect(result.blocks).toHaveLength(2);
    expect(result.blocks.map(b => b.protected?.originalDriverId)).toEqual(['d1', 'd2']);
    expect(result.blocks.map(b => b.rides.map(r => r.tripId))).toEqual([['t1'], ['t2']]);
  });

  it('never merges a short protected piece into another driver’s block', () => {
    const result = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '08:20:00', 'd1', 'd1'),
      trip('t2', 'V-1', '08:30:00', '09:40:00', 'd2', 'd2'),
    ]);
    expect(result.blocks.map(b => b.rides.map(r => r.tripId))).toEqual([['t1'], ['t2']]);
    expect(result.blocks[0].status).toBe('short');

    const later = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '09:10:00', 'd1', 'd1'),
      trip('t2', 'V-1', '09:20:00', '09:40:00', 'd2', 'd2'),
    ]);
    expect(later.blocks.map(b => b.rides.map(r => r.tripId))).toEqual([['t1'], ['t2']]);
    expect(later.blocks[1].status).toBe('short');
  });

  it('keeps a protected trip with the ordinary rides around it, under that trip’s driver', () => {
    const result = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '08:30:00', 'd5'),
      trip('t2', 'V-1', '08:40:00', '09:10:00', 'd1', 'd1'),
      trip('t3', 'V-1', '09:20:00', '10:00:00', 'd5'),
    ]);
    expect(result.blocks).toHaveLength(1);
    expect(result.blocks[0].rides.map(r => r.tripId)).toEqual(['t1', 't2', 't3']);
    expect(result.blocks[0].protected).toEqual({ originalDriverId: 'd1', originalDriverName: 'Fahrer d1', tripIds: ['t2'] });
    expect(result.blocks[0].rides[1].protectedOriginalDriverId).toBe('d1');
    expect('protectedOriginalDriverId' in result.blocks[0].rides[0]).toBe(false);
  });

  it('builds exactly what it built before when no trip is protected', () => {
    const trips = [
      trip('t1', 'V-1', '08:00:00', '08:30:00', 'd5'),
      trip('t2', 'V-1', '08:40:00', '09:10:00', 'd1'),
      trip('t3', 'V-2', '09:20:00', '10:00:00', 'd5'),
    ];
    const result = buildVehicleBlocksForHistoricalWorkingHours(trips);
    for (const block of result.blocks) {
      expect('protected' in block).toBe(false);
      for (const ride of block.rides) expect('protectedOriginalDriverId' in ride).toBe(false);
    }
  });
});

describe('protected trips in the regular assignment', () => {
  it('gives a block holding a protected trip whole to its original driver', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '08:30:00', 'd5'),
      trip('t2', 'V-1', '08:40:00', '09:10:00', 'd1', 'd1'),
      trip('t3', 'V-1', '09:20:00', '10:00:00', 'd5'),
    ]);
    // The tightest fit would be d2 (2 h target for a 2 h block).
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 100), target('d2', 2)], 'hours_first');
    expect(result.assignments).toHaveLength(1);
    expect(result.assignments[0]).toMatchObject({ driverId: 'd1', protectedTrip: true });
    expect(result.surplusBlocks).toEqual([]);
  });

  it('never puts a protected block in surplus, whatever its status', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '08:20:00', 'd1', 'd1'),
    ]);
    expect(phase1.blocks[0].status).toBe('short');
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 100)], 'hours_first');
    expect(result.surplusBlocks).toEqual([]);
    expect(result.assignments.map(a => a.driverId)).toEqual(['d1']);
    expect(result.validation.invalidRegularAssignmentCount).toBe(0);
  });

  it('reports an overrun the protected block causes as a warning, not an error', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '10:00:00', 'd1', 'd1'),
    ]);
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 1)], 'hours_first');
    expect(result.assignments.map(a => a.driverId)).toEqual(['d1']);
    expect(result.validation.targetOverrunCount).toBe(0);
    expect(result.protectedWarnings).toEqual([
      expect.objectContaining({
        kind: 'overTarget',
        driverId: 'd1',
        messageKey: 'engine.hwh.protected.overTarget',
        messageVars: { driver: 'Fahrer d1', hours: '1,0' },
        text: 'Geschützte Fahrten bringen Fahrer d1 über das Stundenziel (1,0 Std. darüber).',
      }),
    ]);
  });

  it('gives an ordinary block no ride that overlaps the driver’s protected trip', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '10:00:00', 'd1', 'd1'),
      trip('t2', 'V-2', '09:00:00', '11:00:00', 'd2'),
    ]);
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 100)], 'hours_first');
    expect(result.assignments.map(a => a.driverId)).toEqual(['d1']);
    expect(result.surplusBlocks.map(b => b.rides[0].tripId)).toEqual(['t2']);
  });

  it('carries a protected block of a driver who is not selected, of the owner, and of no known driver', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '09:30:00', 'd9', 'd9'),
      trip('t2', 'V-2', '08:00:00', '09:30:00', 'own', 'own'),
      trip('t3', 'V-3', '08:00:00', '09:30:00', null, null),
    ]);
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 100)], 'hours_first', undefined, { ownerDriverId: 'own' });
    expect(result.assignments).toEqual([]);
    expect(result.surplusBlocks).toEqual([]);
    expect(result.protectedCarried.map(c => [c.originalDriverId, c.role, c.isOwner, c.tripIds])).toEqual([
      ['d9', 'protected_original', false, ['t1']],
      ['own', 'protected_original', true, ['t2']],
      [null, 'protected_original', false, ['t3']],
    ]);
    expect(result.protectedWarnings.map(w => w.kind)).toEqual(['notSelected', 'noOriginalDriver']);
  });

  it('pre-assigns even inside the driver’s own note exclusion window', () => {
    const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
      trip('t1', 'V-1', '08:00:00', '10:00:00', 'd1', 'd1'),
    ]);
    const start = phase1.blocks[0].blockStartMs;
    const excl = new Map([['d1', [{ startMs: start - 3_600_000, endExclusiveMs: start + 86_400_000, label: 'Urlaub' }]]]);
    const result = assignRegularDriversToVehicleBlocks(phase1, [target('d1', 100)], 'hours_first', excl);
    expect(result.assignments.map(a => a.driverId)).toEqual(['d1']);
    expect(result.rejectedAssignments).toEqual([]);
  });
});
