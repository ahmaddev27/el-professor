/**
 * Protected trips (geschützte Fahrten) in the clean engine's snapshot and its
 * export validation, through the whole pipeline the engine offers (Phase 1,
 * regular assignment, Inhaber, owner shift, snapshot, validation, preview).
 * The live wizard does not run this pipeline; the guard is the cheap one the
 * brief asks of every engine still in the repository (owner, 06.12.2026, PR 2
 * default 7).
 *
 * Rule preserved: a protected trip is carried, not planned. Its snapshot row
 * keeps the original driver and the original time, the validation refuses a
 * row that does not (`PROTECTED_TRIP_CHANGED`, an error: a defect of ours), a
 * protected row on its own driver is not a disallowed driver, and the preview
 * credits that driver. A row of an ordinary trip carries no protected key.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - the time condition of section 7b reads `false`
 *    → "fires on a protected row whose time changed"
 *  - the driver condition of section 7b reads `false`
 *    → "fires on a protected row given to another driver"
 *  - drop the protected exemption from the disallowed-driver filter
 *    → "a protected row on its own driver is not a disallowed driver"
 *  - drop step 1b (the carried protected blocks)
 *    → "carries every protected trip with its original driver and time"
 */
import { describe, expect, it } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { protectedTestTarget as target, protectedTestTrip as trip, withoutStamps } from '../test-utils/historicalProtectedTrips';
import {
  assignRegularDriversToVehicleBlocks,
  assignSurplusBlocksToInhaberWithoutTimeChange,
  buildFinalBlockAssignmentSnapshot,
  buildVehicleBlocksForHistoricalWorkingHours,
  shiftOverlappingInhaberBlocks,
  validateHistoricalWorkingHoursExportReadiness,
  type FinalBlockAssignmentSnapshotResult,
} from './historicalWorkingHoursCleanEngine';
import { buildStundennachweisPreview } from './historicalWorkingHoursStundennachweisPreview';

const MONTH = 3;
const YEAR = 2026;
const OWNER = { driverId: 'own', driverName: 'Inhaber' };

function pipeline(trips: FahrtenbuchTrip[]) {
  const targets = [target('d1', 40)];
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours(trips);
  const regular = assignRegularDriversToVehicleBlocks(phase1, targets, 'hours_first', undefined, { ownerDriverId: OWNER.driverId });
  const inhaber = assignSurplusBlocksToInhaberWithoutTimeChange(regular, OWNER, phase1);
  const shift = shiftOverlappingInhaberBlocks(phase1, regular, inhaber, { month: MONTH, year: YEAR });
  const snapshot = buildFinalBlockAssignmentSnapshot(phase1, regular, inhaber, shift, { month: MONTH, year: YEAR });
  return { targets, snapshot };
}

const trips = [
  // d9 is not a selected driver: the block is carried under d9.
  trip('t1', 'V-1', '2026-03-10', '08:00:00', '10:00:00', 'd9', 'd9'),
  // The owner's own protected ride: carried as the owner's.
  trip('t2', 'V-2', '2026-03-10', '08:00:00', '10:00:00', 'own', 'own'),
  // d1 is selected: the block is pre-assigned to d1.
  trip('t3', 'V-3', '2026-03-11', '08:00:00', '10:00:00', 'd1', 'd1'),
  // An ordinary ride, planned as before.
  trip('t4', 'V-4', '2026-03-12', '08:00:00', '10:00:00', 'd5'),
];

const rowOf = (snapshot: FinalBlockAssignmentSnapshotResult, tripId: string) => snapshot.rows.find(r => r.tripId === tripId)!;
const allowed = ['d1', OWNER.driverId];

function withRow(snapshot: FinalBlockAssignmentSnapshotResult, tripId: string, change: Record<string, unknown>): FinalBlockAssignmentSnapshotResult {
  return { ...snapshot, rows: snapshot.rows.map(r => (r.tripId === tripId ? { ...r, ...change } : r)) };
}

const protectedIssues = (snapshot: FinalBlockAssignmentSnapshotResult) =>
  validateHistoricalWorkingHoursExportReadiness(snapshot, allowed).issues.filter(i => i.code === 'PROTECTED_TRIP_CHANGED');

describe('the snapshot carries protected trips', () => {
  const { snapshot } = pipeline(trips);

  it('carries every protected trip with its original driver and time', () => {
    const carried = ['t1', 't2', 't3'].map(id => rowOf(snapshot, id));
    expect(carried.map(r => [r.tripId, r.assignmentType, r.finalDriverId, r.finalDriverRole, r.timeChanged, r.protectedTrip, r.protectedOriginalDriverId]))
      .toEqual([
        ['t1', 'protected_original', 'd9', 'regular', false, true, 'd9'],
        ['t2', 'protected_original', 'own', 'inhaber', false, true, 'own'],
        ['t3', 'protected_original', 'd1', 'regular', false, true, 'd1'],
      ]);
    for (const r of carried) {
      expect(r.finalStartMs).toBe(r.originalStartMs);
      expect(r.finalEndMs).toBe(r.originalEndMs);
    }
  });

  it('control: an ordinary row is planned as before and carries no protected key', () => {
    const ordinary = rowOf(snapshot, 't4');
    expect(ordinary.finalDriverId).toBe('d1');
    expect('protectedTrip' in ordinary).toBe(false);
    expect('protectedOriginalDriverId' in ordinary).toBe(false);
  });

  it('a month without protected trips has no protected row', () => {
    const plain = pipeline(withoutStamps(trips));
    for (const r of plain.snapshot.rows) {
      expect('protectedTrip' in r).toBe(false);
      expect(r.assignmentType).not.toBe('protected_original');
    }
  });
});

describe('PROTECTED_TRIP_CHANGED', () => {
  const { snapshot } = pipeline(trips);

  it('does not fire on unchanged protected rows, and the month is export-ready', () => {
    const result = validateHistoricalWorkingHoursExportReadiness(snapshot, allowed);
    expect(result.issues.filter(i => i.code === 'PROTECTED_TRIP_CHANGED')).toEqual([]);
    expect(result.checks).toMatchObject({ noProtectedTripChanged: true });
    expect(result.isExportReady).toBe(true);
  });

  it('fires on a protected row whose time changed', () => {
    const r = rowOf(snapshot, 't3');
    const moved = withRow(snapshot, 't3', { timeChanged: true, finalStartMs: r.originalStartMs + 3_600_000, finalEndMs: r.originalEndMs + 3_600_000 });
    expect(protectedIssues(moved).map(i => [i.severity, i.messageKey])).toEqual([['error', 'engine.hwh.export.protectedTripTimeChanged']]);
    expect(validateHistoricalWorkingHoursExportReadiness(moved, allowed).isExportReady).toBe(false);
  });

  it('fires on a protected row given to another driver', () => {
    const handed = withRow(snapshot, 't1', { finalDriverId: 'd1', finalDriverName: 'Fahrer d1' });
    expect(protectedIssues(handed).map(i => [i.severity, i.messageKey, i.messageVars])).toEqual([
      ['error', 'engine.hwh.export.protectedTripDriverChanged', { driver: 'Fahrer d1' }],
    ]);
    expect(protectedIssues(handed)[0].message).toBe('Geschützte Fahrt (Fahrt zur Notiz) einem anderen Fahrer zugeordnet: Fahrer d1');
  });

  it('a protected row on its own driver is not a disallowed driver', () => {
    const issues = validateHistoricalWorkingHoursExportReadiness(snapshot, allowed).issues;
    expect(issues.filter(i => i.code === 'DRIVER_NOT_ALLOWED')).toEqual([]);
  });

  it('control: an ordinary row on a driver nobody selected is still refused', () => {
    const stray = withRow(snapshot, 't4', { finalDriverId: 'd9', finalDriverName: 'Fahrer d9' });
    const codes = validateHistoricalWorkingHoursExportReadiness(stray, allowed).issues.map(i => i.code);
    expect(codes).toContain('DRIVER_NOT_ALLOWED');
    expect(codes).not.toContain('PROTECTED_TRIP_CHANGED');
  });
});

describe('the Stundennachweis preview credits the original driver', () => {
  it('counts a carried protected block in its driver’s hours', () => {
    const { snapshot, targets } = pipeline(trips);
    const preview = buildStundennachweisPreview(snapshot, targets, OWNER.driverId, OWNER.driverName, YEAR);
    const d1 = preview.driverPreviews.find(p => p.driverId === 'd1')!;
    // t3 (protected, d1's own) and t4 (ordinary, planned to d1): two hours each.
    expect(d1.actualTotalSec).toBe(4 * 3600);
    const owner = preview.driverPreviews.find(p => p.driverId === OWNER.driverId);
    expect(owner?.actualTotalSec).toBe(2 * 3600);
  });
});
