/**
 * Protected trips (geschützte Fahrten) in the row-level Arbeitsstunden engine,
 * which the live wizard does not run; the guard is the cheap one the brief asks
 * of every engine still in the repository (owner, 06.12.2026, PR 2 default 7).
 *
 * Rule preserved: a protected trip is carried, not planned. Its row is never
 * exportable here, which in this engine means "the XLSX keeps the file's
 * value" (the driver and both times as imported), and its block is busy time
 * for its driver and its vehicle, so the Inhaber is never placed over it.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - drop the protected branch of step 6
 *    → "a protected trip keeps the file's driver and time and is never patched"
 *  - drop the carried blocks from the occupancy
 *    → "the Inhaber is never placed over the owner's protected ride"
 */
import { describe, expect, it } from 'vitest';
import { protectedTestTrip as trip, withoutStamps } from '../test-utils/historicalProtectedTrips';
import { runHistoricalArbeitsstundenRowLevelEngine, validateRowLevelOverlapsForExport } from './historicalRowLevelEngine';

const MONTH = 3;
const YEAR = 2026;
const config = { month: MONTH, year: YEAR, regularTargets: [], inhaber: { driverId: 'own', driverName: 'Inhaber' } };

const trips = [
  // The owner's protected ride, 10:00–12:00.
  trip('t1', 'V-1', '2026-03-10', '10:00:00', '12:00:00', 'own', 'own'),
  // An ordinary ride nobody takes, at the same time on another vehicle: the Inhaber's.
  trip('t2', 'V-2', '2026-03-10', '10:30:00', '11:30:00', 'd5'),
  // A protected ride of a driver who is not selected: carried under that driver.
  trip('t3', 'V-3', '2026-03-11', '08:00:00', '10:00:00', 'd9', 'd9'),
];

const rowOf = (rows: ReturnType<typeof runHistoricalArbeitsstundenRowLevelEngine>['finalRows'], id: string) =>
  rows.find(r => r.originalTripId === id)!;

describe('the row-level engine carries protected trips', () => {
  const result = runHistoricalArbeitsstundenRowLevelEngine(trips, config);

  it('a protected trip keeps the file’s driver and time and is never patched', () => {
    for (const id of ['t1', 't3']) {
      const r = rowOf(result.finalRows, id);
      expect([r.assignmentType, r.isExportable, r.validationStatus, r.timeChanged, r.protectedTrip])
        .toEqual(['protected_original', false, 'protected', false, true]);
      expect(r.finalFahrername).toBe(r.originalFahrername);
      expect(r.finalStart).toBe(r.originalStart);
      expect(r.finalEnd).toBe(r.originalEnd);
    }
  });

  it('the Inhaber is never placed over the owner’s protected ride', () => {
    const t2 = rowOf(result.finalRows, 't2');
    expect(t2.finalFahrername).toBe('Inhaber');
    expect(t2.isExportable).toBe(true);
    const busyFrom = new Date(YEAR, MONTH - 1, 10, 10).getTime();
    const busyTo = new Date(YEAR, MONTH - 1, 10, 12).getTime();
    expect(t2.finalStartMs < busyTo && t2.finalEndMs > busyFrom).toBe(false);
    expect(validateRowLevelOverlapsForExport(result.finalRows).driverOverlapCount).toBe(0);
  });

  it('an ordinary row carries no protected key', () => {
    expect('protectedTrip' in rowOf(result.finalRows, 't2')).toBe(false);
  });

  it('control: without the stamps the same rides are planned', () => {
    const plain = runHistoricalArbeitsstundenRowLevelEngine(withoutStamps(trips), config);
    const types = plain.finalRows.map(r => r.assignmentType);
    expect(types).not.toContain('protected_original');
    expect(rowOf(plain.finalRows, 't1').isExportable).toBe(true);
  });
});
