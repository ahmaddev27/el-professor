/**
 * Protected trips (geschützte Fahrten) in the forward plan and in the three
 * Fahrtenbuch exports.
 *
 * Rule preserved: a trip a driver note refers to keeps its imported driver. The
 * forward plan hands a block with such a trip to that driver before any ordinary
 * choice; when it cannot (a broken hard rule, the driver not selected, no known
 * driver, two drivers) the block is held unassigned, never given to anyone else,
 * and the plan says why with the block's protected and ordinary trip counts. The
 * planned Fahrtenbuch
 * writes the original driver for it, and the two Original-format exports write
 * the same name the import held. Each group has a control that behaves the old
 * way, so the assertions cannot pass for any input.
 */
import { describe, it, expect, vi } from 'vitest';
import * as XLSX from 'xlsx';

const written: XLSX.WorkBook[] = [];
vi.mock('xlsx', async importOriginal => {
  const actual = await importOriginal<typeof import('xlsx')>();
  return { ...actual, writeFile: vi.fn((wb: XLSX.WorkBook) => { written.push(wb); }) };
});

let tripRows: unknown[] = [];
vi.mock('../lib/supabase', () => ({
  supabase: {
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const result = () => ({ data: table === 'fahrtenbuch_trips' ? tripRows : [], error: null });
      for (const m of ['select', 'eq', 'order', 'range']) chain[m] = () => chain;
      chain.then = (resolve: (v: unknown) => void) => resolve(result());
      return chain;
    },
  },
}));

import { buildBlocks, type PlanTripInput } from './monthlyPlan/blocks';
import { buildAvailability, type PlanNote } from './monthlyPlan/availability';
import { assignBlocks, protectionAdmits, protectionOf, type PlanDriverInput } from './monthlyPlan/assign';
import { validatePlan } from './monthlyPlan/validate';
import { describePlanViolation, describePlanWarning } from './monthlyPlanMessages';
import { buildPlannedFahrtenbuch, type PlannedFahrtenbuchInput } from './monthlyPlanFahrtenbuchExport';
import { exportFahrtenbuch, FAHRTENBUCH_ORIGINAL_COLUMNS } from './fahrtenbuchExport';
import { exportAppliedRunXlsx, type AppliedRunSummary } from './monatsplanungXlsxExport';

const trip = (id: string, over: Partial<PlanTripInput> = {}): PlanTripInput => ({
  id, vehicleId: 'car-A', vehicleIdentifier: 'B-AA-1', tripDate: '2026-10-05',
  startTime: '08:00', endTime: '12:00', ...over,
});
const driver = (id: string): PlanDriverInput => ({
  id, name: id, isOwner: false, minSalary: 1950, maxSalary: 2100, hourlyRate: 14,
});
const sickNote = (driverId: string): PlanNote => ({
  id: 'n1', driver_id: driverId, note_type: 'sick', note_text: '', note_planning_behavior: 'exclude_from_plan',
  is_full_day: true, start_date: '2026-10-05', end_date: '2026-10-05', note_date: null, start_time: null, end_time: null,
});
function plan(trips: PlanTripInput[], drivers: PlanDriverInput[], notes: PlanNote[] = []) {
  const { blocks } = buildBlocks(trips, { switchMinutes: 30 });
  const availability = buildAvailability(notes, blocks, new Set(drivers.map(d => d.id)));
  return { blocks, result: assignBlocks(blocks, drivers, availability, { switchMinutes: 30, seed: 0 }) };
}

describe('forward plan: a protected trip stays with its driver', () => {
  const drivers = [driver('ali'), driver('bob')];
  it('places the block with the owner first', () => {
    const { result } = plan([trip('t1', { protectedTripOwner: 'ali' })], drivers);
    expect(result.assignments.map(a => a.driverId)).toEqual(['ali']);
  });
  it('control: without the protection the plan picks the other driver', () => {
    const { result } = plan([trip('t1')], drivers);
    expect(result.assignments.map(a => a.driverId)).toEqual(['bob']);
  });
  it('a broken hard rule holds the block unassigned, never forced and never given to another driver', () => {
    const { result } = plan([trip('t1', { protectedTripOwner: 'bob' })], drivers, [sickNote('bob')]);
    expect(result.assignments).toHaveLength(0);
    expect(result.pinConflicts).toHaveLength(0);
    expect(result.unassigned.map(u => u.protectedHold)).toEqual([{
      reason: 'owner_refused', driverId: 'bob', brokenRule: 'excluded_by_note', protectedTrips: 1, ordinaryTrips: 0,
    }]);
  });
  it('an owner outside the pool, or no known owner, holds the block unassigned too', () => {
    const notSelected = plan([trip('t1', { protectedTripOwner: 'gone', originalDriverName: 'Gone' })], drivers).result;
    expect(notSelected.assignments).toHaveLength(0);
    expect(notSelected.unassigned[0].protectedHold).toMatchObject({ reason: 'owner_not_selected', driverId: 'gone', driverName: 'Gone' });
    const unknown = plan([trip('t1', { protectedTripOwner: null })], drivers).result;
    expect(unknown.assignments).toHaveLength(0);
    expect(unknown.unassigned[0].protectedHold).toMatchObject({ reason: 'owner_unknown' });
  });
  it('protected trips of two drivers in one block hold it, and the ordinary trips are counted', () => {
    const trips = [
      trip('t1', { startTime: '08:00', endTime: '09:00', protectedTripOwner: 'ali' }),
      trip('t2', { startTime: '09:10', endTime: '10:00' }),
      trip('t3', { startTime: '10:10', endTime: '11:00' }),
      trip('t4', { startTime: '11:10', endTime: '12:00', protectedTripOwner: 'bob' }),
    ];
    const { blocks, result } = plan(trips, drivers);
    // Phase 1 of the forward plan does not split by owner, so this is one block.
    expect(blocks).toHaveLength(1);
    expect(result.assignments).toHaveLength(0);
    expect(result.unassigned[0].protectedHold).toEqual({ reason: 'owners_differ', protectedTrips: 2, ordinaryTrips: 2 });
  });
  it('control: an ordinary neighbour of an admitted protected trip goes with it to the owner', () => {
    const trips = [
      trip('t1', { startTime: '08:00', endTime: '09:00', protectedTripOwner: 'ali' }),
      trip('t2', { startTime: '09:10', endTime: '10:00' }),
    ];
    const { result } = plan(trips, drivers);
    expect(result.assignments.map(a => a.driverId)).toEqual(['ali']);
    expect(result.unassigned).toHaveLength(0);
  });
  it('the ordinary pass refuses every other driver for a protected block', () => {
    const { blocks, result } = plan([trip('t1', { protectedTripOwner: 'gone' })], drivers);
    expect(result.unassigned[0].refusals).toEqual([]);
    expect(protectionAdmits(protectionOf(blocks[0]), 'ali')).toBe(false);
    expect(protectionAdmits(protectionOf(blocks[0]), 'gone')).toBe(true);
  });
  it('protectionOf: one driver, no known driver, two drivers, or no protection at all', () => {
    const mk = (owners: (string | null | undefined)[]) => ({
      trips: owners.map(o => (o === undefined ? {} : { protectedTripOwner: o })),
    }) as never;
    expect(protectionOf(mk(['a', undefined, 'a']))).toEqual({ kind: 'owner', driverId: 'a' });
    expect(protectionOf(mk(['a', 'b']))).toEqual({ kind: 'owners_differ' });
    // A trip whose driver is unknown means no driver can take the block.
    expect(protectionOf(mk(['a', null]))).toEqual({ kind: 'owner_unknown' });
    expect(protectionOf(mk([null]))).toEqual({ kind: 'owner_unknown' });
    expect(protectionOf(mk([undefined]))).toBeNull();
    expect(protectionAdmits(null, 'anyone')).toBe(true);
  });
});

describe('forward plan: the held block is shown, and a moved protected trip is a violation', () => {
  const drivers = [driver('ali'), driver('bob')];
  const tr = (key: string, vars?: Record<string, unknown>) => `${key}${vars ? JSON.stringify(vars) : ''}`;
  const ctx = {
    t: tr as never, driverName: (id: string | null | undefined) => `Name(${id})`,
    blockLabel: (id: string | null | undefined) => `Block(${id})`, vehicleLabel: () => null,
  };
  const validate = (trips: PlanTripInput[], notes: PlanNote[] = [], swap?: string) => {
    const { blocks } = buildBlocks(trips, { switchMinutes: 30 });
    const availability = buildAvailability(notes, blocks, new Set(drivers.map(d => d.id)));
    const result = assignBlocks(blocks, drivers, availability, { switchMinutes: 30, seed: 0 });
    const assignments = swap
      ? result.assignments.map(a => ({ ...a, driverId: swap, driverName: swap }))
      : result.assignments;
    return validatePlan({ blocks, drivers, availability, result: { ...result, assignments }, switchMinutes: 30 });
  };

  it('a held block is a warning that names the driver, the rule and both trip counts', () => {
    const v = validate([trip('t1', { protectedTripOwner: 'bob' })], [sickNote('bob')]);
    const held = v.warnings.filter(w => w.kind === 'protected_block_held');
    expect(held).toHaveLength(1);
    expect(held[0].driverId).toBe('bob');
    const text = describePlanWarning(held[0], ctx);
    expect(text).toContain('mplan.warnDetail.protectedHeldRefused');
    expect(text).toContain('"protectedCount":1');
    expect(text).toContain('"ordinaryCount":0');
    expect(text).toContain('mplan.refusal.excludedByNote');
  });
  it('control: an ordinary open block is no protected warning', () => {
    const v = validate([trip('t1')], [sickNote('ali'), sickNote('bob')]);
    expect(v.warnings.some(w => w.kind === 'protected_block_held')).toBe(false);
  });
  it('a plan that gives a protected block to another driver is a violation', () => {
    const moved = validate([trip('t1', { protectedTripOwner: 'ali' })], [], 'bob');
    expect(moved.violations.map(x => x.rule)).toContain('protected_trip_moved');
    const text = describePlanViolation(moved.violations.find(x => x.rule === 'protected_trip_moved')!, ctx);
    expect(text).toContain('mplan.violationDetail.protectedTripMoved');
  });
  it('control: the same plan left with the owner has no such violation', () => {
    const kept = validate([trip('t1', { protectedTripOwner: 'ali' })]);
    expect(kept.violations.map(x => x.rule)).not.toContain('protected_trip_moved');
  });
});

describe('planned Fahrtenbuch: a protected trip keeps its original driver', () => {
  const HEADERS = ['Datum der Fahrt', 'Fahrername'];
  const mkTrip = (id: string) => ({
    id, is_canceled: false, original_driver_name: 'Original', raw_data_json: { 'Datum der Fahrt': '05.10.2026', Fahrername: 'Original' },
    source_row_index: 1, trip_date: '2026-10-05', start_time: '08:00:00',
  });
  const input = (over: Partial<PlannedFahrtenbuchInput> = {}): PlannedFahrtenbuchInput => ({
    headers: HEADERS, trips: [mkTrip('t1')],
    blocks: [{ id: 'b1', block_key: 'k', driver_id: 'd', driver_name: 'Geplant' }],
    blockTrips: [{ block_id: 'b1', trip_id: 't1' }],
    meta: { year: 2026, month: 10, planStatus: 'confirmed', switchMinutes: 30, generation: 1, sourceFileName: 'f.xlsx', sourceSheetName: 'S', generatedAt: new Date(2026, 9, 1) },
    ...over,
  } as PlannedFahrtenbuchInput);

  it('writes the original name and does not count the row as incomplete', () => {
    const s = buildPlannedFahrtenbuch(input({ protectedTripIds: new Set(['t1']) }));
    expect(s.rows[0].driverName).toBe('Original');
    expect(s.rows[0].keptOriginalReason).toBe('protected_trip');
    expect(s.completeness.complete).toBe(true);
  });
  it('also when its block is unassigned, or it sits in no block', () => {
    const noBlock = buildPlannedFahrtenbuch(input({ blocks: [], blockTrips: [], protectedTripIds: new Set(['t1']) }));
    expect(noBlock.rows[0].driverName).toBe('Original');
    expect(noBlock.completeness.complete).toBe(true);
  });
  it('control: the same trip unprotected takes the planned driver', () => {
    const s = buildPlannedFahrtenbuch(input());
    expect(s.rows[0].driverName).toBe('Geplant');
    expect(s.rows[0].keptOriginalReason).toBeNull();
  });
  it('control: unprotected and in no block, the document is incomplete', () => {
    expect(buildPlannedFahrtenbuch(input({ blocks: [], blockTrips: [] })).completeness.complete).toBe(false);
  });
});

describe('Original-format exports: a protected trip row equals the imported row', () => {
  const raw = (name: string) => Object.fromEntries(
    FAHRTENBUCH_ORIGINAL_COLUMNS.map(c => [c, c === 'Fahrername' ? name : c === 'Fahrpreis' ? 10.5 : `v:${c}`]),
  );
  const di = FAHRTENBUCH_ORIGINAL_COLUMNS.indexOf('Fahrername');
  const lastSheet = () => {
    const wb = written[written.length - 1];
    return XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1 });
  };

  it('fahrtenbuchExport: assigned equals original, so every cell is the imported one', () => {
    const t = (assigned: string) => ({ raw_data_json: raw('Ali'), assigned_driver_name: assigned, original_driver_name: 'Ali', source_row_index: null, created_at: '2026-09-01', is_simulated: false });
    exportFahrtenbuch({ trips: [t('Ali')] as never, month: 9, year: 2026, importFileName: 'x.xlsx', skipSort: true });
    const protectedRow = lastSheet()[1];
    exportFahrtenbuch({ trips: [t('')] as never, month: 9, year: 2026, importFileName: 'x.xlsx', skipSort: true });
    expect(protectedRow).toEqual(lastSheet()[1]);
    expect(protectedRow[di]).toBe('Ali');
  });
  it('control: a reassigned trip does differ', () => {
    const t = { raw_data_json: raw('Ali'), assigned_driver_name: 'Cem', original_driver_name: 'Ali', source_row_index: null, created_at: '2026-09-01', is_simulated: false };
    exportFahrtenbuch({ trips: [t] as never, month: 9, year: 2026, importFileName: 'x.xlsx', skipSort: true });
    expect(lastSheet()[1][di]).toBe('Cem');
  });

  const run = { id: 'r1', company_id: 'c', month: 10, year: 2026, import_id: 'i', status: 'applied', applied_at: null, applied_by: null,
    apply_summary_json: null, settings_json: null, summary_json: null, file_name: 'f.xlsx',
    source_columns_json: [...FAHRTENBUCH_ORIGINAL_COLUMNS], source_sheet_name: 'S', imported_at: '2026-10-01' } as AppliedRunSummary;
  const dbTrip = (assigned: string) => ({
    id: 't1', trip_date: '2026-10-05', start_time: '08:00', end_time: '09:00', original_driver_id: 'd1', original_driver_name: 'Ali',
    assigned_driver_id: 'd1', assigned_driver_name: assigned, car_identifier: 'C', is_canceled: false, source_row_index: 1,
    assignment_source: 'auto', assignment_block_id: 'b', assignment_planning_run_id: 'r1', raw_data_json: raw('Ali'), is_simulated: false,
  });
  it('monatsplanungXlsxExport original mode: a changed:false row writes the original name, byte for byte', async () => {
    tripRows = [{ ...dbTrip('Ali'), assignment_planning_run_id: null, assigned_driver_name: '' }];
    await exportAppliedRunXlsx(run, 'original');
    const untouched = lastSheet();
    tripRows = [dbTrip('Ali')];
    await exportAppliedRunXlsx(run, 'original');
    expect(lastSheet()).toEqual(untouched);
  });
  it('control: a run row that changes the driver is written', async () => {
    tripRows = [dbTrip('Cem')];
    await exportAppliedRunXlsx(run, 'original');
    expect(lastSheet()[1][di]).toBe('Cem');
  });
});
