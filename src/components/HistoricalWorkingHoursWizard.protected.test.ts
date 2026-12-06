/**
 * Protected trips (geschützte Fahrten) in the Arbeitsstunden wizard's Inhaber
 * steps, through the three step functions the wizard runs (exported for this
 * test; their bodies are unchanged but for the guard line each gained).
 *
 * Rule preserved (owner, 06.12.2026, PR 2 default 4): a protected trip is
 * carried, not planned. No Inhaber step takes a block holding one, and the
 * blocks the regular assignment carried stay occupancy: the owner's own as the
 * owner's busy time, every one of them as its vehicle's.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - drop the guard line of `runInhaberNonConflictStep`
 *    → "step 3 never gives the Inhaber a block holding a protected trip"
 *  - drop the guard line of `runInhaberLongestConflictStep`
 *    → "step 4 never gives the Inhaber a block holding a protected trip"
 *  - drop the guard line of `runInhaberFreeWindowSearch`
 *    → "the free-window search offers no window to a block holding a protected trip"
 *  - drop the owner's protected occupancy
 *    → "the owner's protected block is the owner's busy time"
 *  - drop the carried blocks from the vehicle occupancy
 *    → "a carried block keeps its vehicle busy"
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import {
  assignRegularDriversToVehicleBlocks,
  buildVehicleBlocksForHistoricalWorkingHours,
} from '../utils/historicalWorkingHoursCleanEngine';
import {
  runInhaberFreeWindowSearch,
  runInhaberLongestConflictStep,
  runInhaberNonConflictStep,
} from './HistoricalWorkingHoursWizard';

const MONTH = 3;
const YEAR = 2026;

function trip(id: string, vehicle: string, date: string, start: string, end: string, driverId: string | null, protectedFor?: string | null): FahrtenbuchTrip {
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
    raw_data_json: {},
    is_canceled: false,
    source_row_index: Number(id.replace(/\D/g, '')) || null,
    ...(protectedFor !== undefined ? { protectedOriginalDriverId: protectedFor } : {}),
  } as unknown as FahrtenbuchTrip;
}

const ids = (blocks: ReadonlyArray<{ rides: ReadonlyArray<{ tripId: string }> }>) => blocks.flatMap(b => b.rides.map(r => r.tripId)).sort();

describe('the Inhaber steps never take a protected trip', () => {
  // t1 is protected for d9, who is not selected; t2 and t3 are ordinary rides nobody takes.
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
    trip('t1', 'V-1', '2026-03-10', '08:00:00', '10:00:00', 'd9', 'd9'),
    trip('t2', 'V-2', '2026-03-10', '08:30:00', '10:30:00', 'd5'),
    trip('t3', 'V-3', '2026-03-11', '14:00:00', '16:00:00', 'd5'),
  ]);

  it('step 3 never gives the Inhaber a block holding a protected trip', () => {
    const step3 = runInhaberNonConflictStep(phase1.blocks, 'Inhaber');
    expect(ids(step3.assignedToInhaberBlocks)).not.toContain('t1');
    expect(ids(step3.remainingConflictedBlocks)).not.toContain('t1');
    // Control: the ordinary rides are still the step's to place.
    expect(ids([...step3.assignedToInhaberBlocks, ...step3.remainingConflictedBlocks])).toEqual(['t2', 't3']);
  });

  it('step 4 never gives the Inhaber a block holding a protected trip', () => {
    const step4 = runInhaberLongestConflictStep(phase1.blocks, [], 'Inhaber');
    expect(ids(step4.selectedBlocks)).not.toContain('t1');
    expect(ids(step4.remainingUnassignedBlocks)).not.toContain('t1');
    expect(ids([...step4.selectedBlocks, ...step4.remainingUnassignedBlocks])).toEqual(['t2', 't3']);
  });

  it('the free-window search offers no window to a block holding a protected trip', () => {
    const fws = runInhaberFreeWindowSearch([], [], phase1.blocks, phase1.blocks, [], MONTH, YEAR);
    expect(ids(fws.remainingOpenBlocks)).toEqual(['t2', 't3']);
    expect(ids(fws.candidateWindowsByBlock.map(c => c.block))).toEqual(['t2', 't3']);
  });
});

describe('carried blocks stay occupancy in the free-window search', () => {
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
    // The owner's protected ride, 10:00–12:00, and d9's, on V-3, 14:00–16:00.
    trip('t1', 'V-1', '2026-03-10', '10:00:00', '12:00:00', 'own', 'own'),
    trip('t2', 'V-3', '2026-03-10', '14:00:00', '16:00:00', 'd9', 'd9'),
    // An ordinary ride on V-3 nobody takes: the Inhaber's to place.
    trip('t3', 'V-3', '2026-03-11', '14:00:00', '15:00:00', 'd5'),
  ]);
  // No regular driver is selected, so the ordinary ride is left for the Inhaber.
  const p2 = assignRegularDriversToVehicleBlocks(phase1, [], 'hours_first', undefined, { ownerDriverId: 'own' });
  const fws = runInhaberFreeWindowSearch([], [], p2.surplusBlocks, phase1.blocks, p2.assignments, MONTH, YEAR, p2.protectedCarried);

  it('the regular assignment carried both protected blocks and left the ordinary one open', () => {
    expect(p2.protectedCarried.map(c => [c.originalDriverId, c.isOwner])).toEqual([['own', true], ['d9', false]]);
    expect(ids(p2.surplusBlocks)).toEqual(['t3']);
  });

  it('the owner’s protected block is the owner’s busy time', () => {
    const owners = fws.inhaberOccupiedIntervals.filter(o => o.sourceStep === 'protected');
    expect(owners.map(o => o.vehicle)).toEqual(['V-1']);
    const start = new Date(YEAR, MONTH - 1, 10, 10).getTime();
    const end = new Date(YEAR, MONTH - 1, 10, 12).getTime();
    for (const w of fws.freeWindows) expect(w.startMs < end && w.endMs > start).toBe(false);
  });

  it('a carried block keeps its vehicle busy', () => {
    const candidacy = fws.candidateWindowsByBlock.find(c => c.block.rides.some(r => r.tripId === 't3'))!;
    const start = new Date(YEAR, MONTH - 1, 10, 14).getTime();
    const end = new Date(YEAR, MONTH - 1, 10, 16).getTime();
    const overlapping = candidacy.candidateWindows.filter(w => w.startMs < end && w.startMs + 3_600_000 > start);
    expect(overlapping.length).toBeGreaterThan(0);
    for (const w of overlapping) expect(w.vehicleFree).toBe(false);
  });

  it('control: without the carried blocks the same window is free', () => {
    const bare = runInhaberFreeWindowSearch([], [], p2.surplusBlocks, phase1.blocks, p2.assignments, MONTH, YEAR);
    expect(bare.inhaberOccupiedIntervals).toEqual([]);
    const candidacy = bare.candidateWindowsByBlock.find(c => c.block.rides.some(r => r.tripId === 't3'))!;
    const start = new Date(YEAR, MONTH - 1, 10, 14).getTime();
    const end = new Date(YEAR, MONTH - 1, 10, 16).getTime();
    expect(candidacy.candidateWindows.some(w => w.startMs < end && w.startMs + 3_600_000 > start && w.vehicleFree)).toBe(true);
  });
});
