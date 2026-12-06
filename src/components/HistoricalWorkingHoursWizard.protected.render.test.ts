/**
 * Protected trips (geschützte Fahrten) through the Arbeitsstunden wizard's
 * free-window view, rendered as the automatic mode renders it: the plan is
 * applied, the best note alternatives are applied, and the plan data the
 * parent saves arrives through `onPlanDataReady`.
 *
 * Rule preserved (owner, 06.12.2026, PR 2 default 4): a protected trip is
 * carried, not planned. Its id never reaches `shiftMap` (moved to the owner's
 * free time) or `noteReassignments` (handed to another driver because of a
 * note), even when a protected block is offered to the view, and even when the
 * trip lies inside its own driver's note window (default 5: an amber entry,
 * never a block on the export).
 *
 * The guards are layered (the search drops protected blocks, the view drops
 * them again from the selection and from the apply), so each mutation control
 * removes every layer of one path at once. Each was run by hand; the named test
 * fails:
 *  - drop `!blockHoldsProtectedTrip(...)` from `autoSelectionResult` and from
 *    `handleApplyPlan` → "never moves a protected trip into the owner's free time"
 *  - drop the `isProtectedRide(trip)` branch of the exclusion loop, the
 *    `protectedIds` filter of `driverNoteAlternatives` and both loops'
 *    `continue` → "never hands a protected trip to another driver because of a note"
 *  - drop the `isProtectedRide(trip)` branch of the exclusion loop alone
 *    → "counts the protected trips as unchanged and lists the one in a note
 *       window as amber" (the amber entry is gone)
 *  - render the simplified view's old row alone (`return actions;`), the one
 *    the auto-run modal shows → the same test (nothing tells the operator)
 */
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));

import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { buildVehicleBlocksForHistoricalWorkingHours } from '../utils/historicalWorkingHoursCleanEngine';
import type { StructuredNote } from '../utils/monatsplanungPhase3';
import { de } from '../i18n/de';
import { InhaberFreeWindowSearchView, runInhaberFreeWindowSearch } from './HistoricalWorkingHoursWizard';

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
/** The rendered text of the last view `renderPlan` mounted. */
let renderedText = '';

const MONTH = 3;
const YEAR = 2026;

function trip(id: string, vehicle: string, date: string, start: string, end: string, driverId: string, protectedFor?: string): FahrtenbuchTrip {
  const name = `Fahrer ${driverId}`;
  return {
    id,
    company_id: 'c-1',
    import_id: 'imp-1',
    trip_date: date,
    start_time: start,
    end_time: end,
    duration_minutes: null,
    original_driver_id: driverId,
    original_driver_name: name,
    assigned_driver_id: driverId,
    assigned_driver_name: name,
    car_id: null,
    car_identifier: vehicle,
    raw_data_json: {
      'Datum der Fahrt': date,
      'Uhrzeit des Fahrtbeginns': `${date} ${start}`,
      'Uhrzeit des Fahrtendes': `${date} ${end}`,
    },
    is_canceled: false,
    source_row_index: Number(id.replace(/\D/g, '')) || null,
    ...(protectedFor !== undefined ? { protectedOriginalDriverId: protectedFor } : {}),
  } as unknown as FahrtenbuchTrip;
}

function config(driverId: string, isOwner = false) {
  return {
    driverId, driverName: `Fahrer ${driverId}`, personalnummer: null, isOwner, included: true,
    hourlyCents: 1300, minSalaryCents: null, maxSalaryCents: null,
    targetBaseH: 100, targetNacht25H: 0, targetNacht40H: 0, targetSundayH: 0, targetHolidayH: 0, hinweis: '',
  };
}

function driverRow(driverId: string, isOwner = false) {
  return {
    id: driverId, name: `Fahrer ${driverId}`, personalnummer: null,
    employment_type: isOwner ? 'company_owner' : 'minijob',
    planning_hourly_rate: 13, planning_min_salary: null, planning_max_salary: null,
  };
}

const urlaub = (driverId: string, date: string): StructuredNote => ({
  id: `note-${driverId}`, driver_id: driverId, note_type: 'urlaub', note_text: '',
  note_planning_behavior: 'exclude_from_plan', is_full_day: true,
  start_date: date, end_date: date, note_date: null, start_time: null, end_time: null,
});

type PlanData = { shiftMapJson: Array<[string, object]>; noteReassignmentsJson: Array<[string, string]> };

async function renderPlan(): Promise<PlanData> {
  const trips = [
    // dX is on leave on the 10th: their protected trip stays, their ordinary one needs another driver.
    trip('t1', 'V-1', '2026-03-10', '08:00:00', '09:00:00', 'dX', 'dX'),
    trip('t2', 'V-2', '2026-03-10', '11:00:00', '12:00:00', 'dX'),
    // An ordinary ride nobody took: the owner's to place.
    trip('t3', 'V-3', '2026-03-12', '08:00:00', '09:00:00', 'd5'),
    // A protected ride of the same length, offered to the view as if the search had let it through.
    trip('t4', 'V-4', '2026-03-12', '14:00:00', '15:00:00', 'd6', 'd6'),
  ];
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours(trips);
  const blockOf = (tripId: string) => phase1.blocks.find(b => b.rides.some(r => r.tripId === tripId))!;
  const fws = runInhaberFreeWindowSearch([], [], [blockOf('t3')], phase1.blocks, [], MONTH, YEAR);
  const offered = { ...fws.candidateWindowsByBlock[0], block: blockOf('t4') };
  fws.candidateWindowsByBlock.push(offered);
  fws.remainingOpenBlocks.push(blockOf('t4'));

  const drivers = ['own', 'dX', 'dY', 'd5', 'd6'];
  let latest: PlanData | null = null;
  let root!: ReactTestRenderer;
  await act(async () => {
    root = create(createElement(InhaberFreeWindowSearchView, {
      fwsResult: fws,
      month: MONTH,
      year: YEAR,
      onBack: () => {},
      onRecompute: () => {},
      originalTrips: trips,
      inhaberName: 'Inhaber',
      sourceSheetName: null,
      sourceColumnsJson: null,
      storagePath: null,
      originalFileName: null,
      driverConfigs: drivers.map(d => config(d, d === 'own')),
      allDrivers: drivers.map(d => driverRow(d, d === 'own')),
      driverNotesMap: new Map([['dX', [urlaub('dX', '2026-03-10')]]]),
      simplified: true,
      autoApply: true,
      onPlanDataReady: (data: PlanData) => { latest = data; },
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  renderedText = textOf(root.root);
  expect(latest).not.toBeNull();
  return latest!;
}

describe('the free-window view never plans a protected trip', () => {
  it('never moves a protected trip into the owner’s free time', async () => {
    const plan = await renderPlan();
    const moved = plan.shiftMapJson.map(([id]) => id);
    expect(moved).not.toContain('t4');
    expect(moved).not.toContain('t1');
    // Control: the ordinary ride offered the same window is moved.
    expect(moved).toContain('t3');
  });

  it('never hands a protected trip to another driver because of a note', async () => {
    const plan = await renderPlan();
    const handed = plan.noteReassignmentsJson.map(([id]) => id);
    expect(handed).not.toContain('t1');
    // Control: the ordinary ride inside the same note window is handed on.
    expect(handed).toContain('t2');
  });

  it('counts the protected trips as unchanged and lists the one in a note window as amber', async () => {
    await renderPlan();
    // The test's translator leaves placeholders, so a template shows as itself.
    expect(renderedText).toContain(`${de['hwh.protected.checkRows']}2`);
    expect(renderedText).toContain(de['hwh.protected.inExclusionTitle']);
    expect(renderedText).toContain(de['hwh.protected.inExclusionBody']);
  });
});
