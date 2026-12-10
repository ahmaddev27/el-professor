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
 *
 * The owner's protected blocks are also the Inhaber's fixed occupancy in steps
 * 3 and 4 (review finding F1 of PR #459): without it a surplus block that
 * overlaps the owner's own protected ride on another vehicle went to the
 * Inhaber in step 3 or 4, and the owner was booked twice at once. Mutation
 * controls, each run by hand (results in the PR body):
 *  - drop the occupancy loop of `runInhaberNonConflictStep`
 *    → "step 3 gives the Inhaber no block overlapping the owner's protected block"
 *  - drop `...ownerOccupancy` from `runInhaberLongestConflictStep`'s Inhaber blocks
 *    → "step 4 gives the Inhaber no block overlapping the owner's protected block"
 *  - pass `[]` instead of `ownerProtectedBlocks(...)` at any of the wizard's four
 *    call sites → "every call of steps 3 and 4 in the wizard is fed the owner's
 *    protected blocks"; leaving the argument out is a type error
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import {
  assignRegularDriversToVehicleBlocks,
  buildVehicleBlocksForHistoricalWorkingHours,
} from '../utils/historicalWorkingHoursCleanEngine';
import {
  ownerProtectedBlocks,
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
    const step3 = runInhaberNonConflictStep(phase1.blocks, 'Inhaber', []);
    expect(ids(step3.assignedToInhaberBlocks)).not.toContain('t1');
    expect(ids(step3.remainingConflictedBlocks)).not.toContain('t1');
    // Control: the ordinary rides are still the step's to place.
    expect(ids([...step3.assignedToInhaberBlocks, ...step3.remainingConflictedBlocks])).toEqual(['t2', 't3']);
  });

  it('step 4 never gives the Inhaber a block holding a protected trip', () => {
    const step4 = runInhaberLongestConflictStep(phase1.blocks, [], 'Inhaber', []);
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
    // The owner's protected ride, 10:00–12:00, and d9's, on V-3, 12:00–14:00.
    trip('t1', 'V-1', '2026-03-10', '10:00:00', '12:00:00', 'own', 'own'),
    trip('t2', 'V-3', '2026-03-10', '12:00:00', '14:00:00', 'd9', 'd9'),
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

  // The owner is free again from 12:30 on the 10th; the Inhaber's one-hour ride
  // placed there would run 12:30–13:30, while V-3 carries d9's protected ride.
  const afterOwner = new Date(YEAR, MONTH - 1, 10, 12, 30).getTime();
  const windowAt = (result: typeof fws) => result.candidateWindowsByBlock
    .find(c => c.block.rides.some(r => r.tripId === 't3'))!
    .candidateWindows.find(w => w.startMs === afterOwner)!;

  it('a carried block keeps its vehicle busy', () => {
    expect(windowAt(fws).vehicleFree).toBe(false);
  });

  it('control: the same window is free once d9’s block is not carried', () => {
    const ownerOnly = runInhaberFreeWindowSearch([], [], p2.surplusBlocks, phase1.blocks, p2.assignments, MONTH, YEAR,
      p2.protectedCarried.filter(c => c.isOwner));
    expect(windowAt(ownerOnly).vehicleFree).toBe(true);
  });
});

describe('the owner’s protected blocks are the Inhaber’s occupancy in steps 3 and 4', () => {
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours([
    // The owner's protected ride on V-1, 10:00–12:00, and d9's on V-4 at the same time.
    trip('t1', 'V-1', '2026-03-10', '10:00:00', '12:00:00', 'own', 'own'),
    trip('t4', 'V-4', '2026-03-10', '10:00:00', '12:00:00', 'd9', 'd9'),
    // An ordinary ride on V-2 that overlaps the owner's, 11:00–12:30, which nobody takes.
    trip('t2', 'V-2', '2026-03-10', '11:00:00', '12:30:00', 'd5'),
    // An ordinary ride on V-3 the next day, which overlaps nothing.
    trip('t3', 'V-3', '2026-03-11', '14:00:00', '15:00:00', 'd5'),
  ]);
  // No regular driver is selected, so both ordinary rides are surplus.
  const p2 = assignRegularDriversToVehicleBlocks(phase1, [], 'hours_first', undefined, { ownerDriverId: 'own' });
  const unassigned = p2.surplusBlocks.filter(b => !p2.assignments.some(a => a.blockId === b.blockId));
  const occupancy = ownerProtectedBlocks(phase1.blocks, p2.protectedCarried);
  const blockOf = (tripId: string) => phase1.blocks.find(b => b.rides.some(r => r.tripId === tripId))!;

  it('the occupancy is the owner’s protected block alone', () => {
    expect(ids(unassigned)).toEqual(['t2', 't3']);
    expect(ids(occupancy)).toEqual(['t1']);
  });

  it('step 3 gives the Inhaber no block overlapping the owner’s protected block', () => {
    const step3 = runInhaberNonConflictStep(unassigned, 'Inhaber', occupancy);
    expect(ids(step3.assignedToInhaberBlocks)).toEqual(['t3']);
    expect(ids(step3.remainingConflictedBlocks)).toEqual(['t2']);
    expect(step3.blockDetails.find(d => d.block.blockId === blockOf('t2').blockId)!.nzConflictWith)
      .toEqual([blockOf('t1').blockId]);
  });

  it('step 4 gives the Inhaber no block overlapping the owner’s protected block', () => {
    // Step 4 on its own, fed the block step 3 would have kept back.
    const step4 = runInhaberLongestConflictStep([blockOf('t2')], [], 'Inhaber', occupancy);
    expect(ids(step4.selectedBlocks)).toEqual([]);
    expect(ids(step4.remainingUnassignedBlocks)).toEqual(['t2']);
    expect(step4.rejectedCandidates.map(r => r.reason)).toEqual(['Inhaber-Zeitkonflikt']);
  });

  it('steps 3 and 4 together leave the overlapping block to the free-window search', () => {
    const step3 = runInhaberNonConflictStep(unassigned, 'Inhaber', occupancy);
    const step4 = runInhaberLongestConflictStep(step3.remainingConflictedBlocks, step3.assignedToInhaberBlocks, 'Inhaber', occupancy);
    expect(ids([...step3.assignedToInhaberBlocks, ...step4.selectedBlocks])).toEqual(['t3']);
    const fws = runInhaberFreeWindowSearch(step3.assignedToInhaberBlocks, step4.selectedBlocks, step4.remainingUnassignedBlocks,
      phase1.blocks, p2.assignments, MONTH, YEAR, p2.protectedCarried);
    expect(ids(fws.remainingOpenBlocks)).toEqual(['t2']);
  });

  it('control: without the occupancy both steps would give the overlapping block to the Inhaber', () => {
    expect(ids(runInhaberNonConflictStep(unassigned, 'Inhaber', []).assignedToInhaberBlocks)).toEqual(['t2', 't3']);
    expect(ids(runInhaberLongestConflictStep([blockOf('t2')], [], 'Inhaber', []).selectedBlocks)).toEqual(['t2']);
  });

  it('every call of steps 3 and 4 in the wizard is fed the owner’s protected blocks', () => {
    const source = readFileSync(new URL('./HistoricalWorkingHoursWizard.tsx', import.meta.url), 'utf8');
    /** The top-level arguments of every call of `name(` that is not its declaration. */
    const callsOf = (name: string): string[][] => {
      const calls: string[][] = [];
      for (let at = source.indexOf(`${name}(`); at !== -1; at = source.indexOf(`${name}(`, at + 1)) {
        if (source.slice(Math.max(0, at - 9), at) === 'function ') continue;
        const args: string[] = [];
        let depth = 0;
        let current = '';
        for (let i = at + name.length + 1; i < source.length; i++) {
          const ch = source[i];
          if (depth === 0 && ch === ')') { args.push(current); break; }
          if (depth === 0 && ch === ',') { args.push(current); current = ''; continue; }
          if ('([{'.includes(ch)) depth++;
          if (')]}'.includes(ch)) depth--;
          current += ch;
        }
        calls.push(args.map(a => a.trim()).filter(a => a !== ''));
      }
      return calls;
    };
    for (const [name, position] of [['runInhaberNonConflictStep', 2], ['runInhaberLongestConflictStep', 3]] as const) {
      const calls = callsOf(name);
      expect(calls, name).toHaveLength(2);
      for (const args of calls) expect(args[position], name).toMatch(/^ownerProtectedBlocks\(/);
    }
  });
});
