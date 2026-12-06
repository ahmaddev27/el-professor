/**
 * Protected trips (geschützte Fahrten) in the standard planning pipeline.
 *
 * Rule preserved: a trip a driver note refers to keeps its stored driver. Phase 1
 * never merges protected trips of two drivers, Phase 3 hands the block to its
 * original driver before anyone else and never moves it, and Phase 4 refuses a
 * change row that would change the driver. Every group ends with a control: the
 * same input WITHOUT the protection marker must behave the old way, so a test
 * that passes for any input cannot pass here.
 */
import { describe, it, expect } from 'vitest';
import { buildPhase1VehicleBlocks, type Phase1Trip, type Phase1VehicleBlock } from './monatsplanungPhase1';
import { assignBlocksPhase3, evaluateManualCandidate, unassignBlock } from './monatsplanungPhase3';
import { buildChangeSet } from './monatsplanungPhase4';
import { checkTripTransfer, isTripTransferable } from './tripTransferGuard';
import type { PlanningDriver } from '../components/MonatsplanungDriverPool';
import { translate } from '../i18n';
import type { TranslationKey } from '../i18n';

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

function ride(id: string, startMs: number, endMs: number, protectedOwner?: string | null): Phase1Trip {
  const s = new Date(startMs);
  const e = new Date(endMs);
  return {
    id, trip_date: `${s.getFullYear()}-${pad(s.getMonth() + 1)}-${pad(s.getDate())}`,
    start_time: `${pad(s.getHours())}:${pad(s.getMinutes())}`, end_time: `${pad(e.getHours())}:${pad(e.getMinutes())}`,
    car_id: 'C1', car_identifier: 'C1', is_canceled: false, source_row_index: null,
    actual_start_ms: startMs, actual_end_ms: endMs,
    ...(protectedOwner !== undefined ? { protectedOriginalDriverId: protectedOwner } : {}),
  };
}
const at = (h: number, m = 0) => new Date(2026, 4, 22, h, m).getTime();

function block(id: string, startH: number, endH: number, owner?: string | null): Phase1VehicleBlock {
  const start = new Date(2026, 4, 22, startH);
  const end = new Date(2026, 4, 22, endH);
  return {
    block_id: id, vehicle_id: 'V1', vehicle_identifier: 'V1-AB-1', service_date: '2026-05-22',
    block_start_datetime: iso(start), block_end_datetime: iso(end), duration_minutes: (endH - startH) * 60,
    trip_ids: [`${id}-t1`], trip_count: 1, first_trip_id: `${id}-t1`, last_trip_id: `${id}-t1`,
    first_excel_row: 1, last_excel_row: 1,
    trip_rows: [{ trip_id: `${id}-t1`, excel_row: 1, start_datetime: iso(start), end_datetime: iso(end) }],
    split_reason: 'gap_gt_60', internal_gaps: [], longest_internal_gap_minutes: 0, merge_status: 'none',
    actual_start_ms: start.getTime(), actual_end_ms: end.getTime(),
    ...(owner !== undefined ? { protected: { originalDriverId: owner, tripIds: [`${id}-t1`] } } : {}),
  };
}

const driver = (id: string, over: Partial<PlanningDriver> = {}): PlanningDriver => ({
  id, name: `Fahrer ${id}`, driver_usage_type: 'regular', planning_enabled: true, status: 'active',
  work_window_start: '20:00', work_window_end: '06:00', allowed_weekdays: null, max_daily_hours: 10,
  target_monthly_hours: 160, max_monthly_hours: 300, planning_target_salary: null, planning_min_salary: null,
  planning_max_salary: null, planning_hourly_rate: null, notes: null, is_full_day_available: false,
  employment_type: 'employee', ...over,
});
const NOTES = new Map();

describe('Phase 1 splits on a protected driver change', () => {
  const trips = (a?: string | null, b?: string | null) => [
    ride('t1', at(10), at(10, 30), a),
    ride('t2', at(10, 35), at(11), b),
  ];
  const opts = { minBlockDurationMinutes: 0 };

  it('two protected trips of different drivers never share a block', () => {
    const r = buildPhase1VehicleBlocks(trips('A', 'B'), opts);
    expect(r.blocks).toHaveLength(2);
    expect(r.blocks.map(b => b.protected?.originalDriverId)).toEqual(['A', 'B']);
    expect(r.blocks.some(b => b.split_reason === 'protected_driver_change')).toBe(true);
  });
  it('control: the same rides with no protection form one block', () => {
    expect(buildPhase1VehicleBlocks(trips(), opts).blocks).toHaveLength(1);
  });
  it('control: protected trips of the same driver stay together', () => {
    expect(buildPhase1VehicleBlocks(trips('A', 'A'), opts).blocks).toHaveLength(1);
  });
});

describe('Phase 3 keeps a protected block with its original driver', () => {
  const owner = driver('D1');
  const other = driver('D2', { is_full_day_available: true, work_window_start: null, work_window_end: null });

  it('assigns it to the owner even outside the owner window, as a warning not a violation', () => {
    const r = assignBlocksPhase3([block('B1', 10, 12, 'D1')], [owner], { protectedDriverPool: [owner] });
    expect(r.assigned.map(a => [a.block_id, a.driver_id])).toEqual([['B1', 'D1']]);
    expect(r.protected_warnings.length).toBeGreaterThan(0);
    expect(r.validation.working_time_window_violations).toBe(0);
  });
  it('control: without the marker the same block is refused for that driver', () => {
    const r = assignBlocksPhase3([block('B1', 10, 12)], [owner], { protectedDriverPool: [owner] });
    expect(r.validation.working_time_window_violations).toBe(1);
    expect(r.protected_warnings).toHaveLength(0);
  });
  it('does not give it to another driver who would fit', () => {
    const r = assignBlocksPhase3([block('B1', 10, 12, 'D1')], [other], { protectedDriverPool: [owner, other] });
    expect(r.assigned.find(a => a.block_id === 'B1')?.driver_id).toBe('D1');
    expect(r.driverStates.some(s => s.driver_id === 'D1')).toBe(true);
  });
  it('an owner who is unknown or inactive leaves the block out and says so', () => {
    const gone = driver('D1', { status: 'inactive' });
    for (const [o, pool] of [[null, [other]], ['D1', [gone]]] as const) {
      const r = assignBlocksPhase3([block('B1', 10, 12, o)], [other], { protectedDriverPool: [...pool] });
      expect(r.assigned).toHaveLength(0);
      expect(r.protected_without_driver.map(p => p.block_id)).toEqual(['B1']);
    }
  });
  it('names how many ordinary trips of the block went open with the protected ones', () => {
    const three = {
      ...block('B1', 10, 12, null),
      trip_ids: ['B1-t1', 'B1-t2', 'B1-t3'], trip_count: 3,
      protected: { originalDriverId: null, tripIds: ['B1-t2'] },
    } as Phase1VehicleBlock;
    const r = assignBlocksPhase3([three], [other], { protectedDriverPool: [other] });
    const p = r.protected_without_driver[0];
    expect(p.ordinary_trip_count).toBe(2);
    expect(p.reasonVars).toEqual({ ordinary: 2 });
    expect(p.reason).toContain(': 2)');
    // The German dictionary entry renders exactly what the engine wrote.
    expect(translate('de', p.reasonKey as TranslationKey, p.reasonVars)).toBe(p.reason);
    expect(translate('en', p.reasonKey as TranslationKey, p.reasonVars)).toContain('2');
    expect(translate('ar', p.reasonKey as TranslationKey, p.reasonVars)).toContain('2');
  });
  it('control: an ordinary open block is not reported as protected', () => {
    const r = assignBlocksPhase3([block('B1', 10, 12)], [owner], { protectedDriverPool: [owner] });
    expect(r.protected_without_driver).toHaveLength(0);
  });
  it('the manual dialog and the unassign action refuse to move it', () => {
    const r = assignBlocksPhase3([block('B1', 10, 12, 'D1')], [owner, other], { protectedDriverPool: [owner, other] });
    expect(unassignBlock(r, [owner, other], 'B1')).toBe(r);
    const open = assignBlocksPhase3([block('B2', 10, 12, null)], [other], { protectedDriverPool: [other] });
    expect(open.unassigned).toHaveLength(0);
    // Hand the dialog a protected block as if it were open: it must still refuse.
    const forced = { ...open, unassigned: [{ ...block('B2', 10, 12, null), reasons: [], rejected_candidates: [] }] } as never;
    const ev = evaluateManualCandidate(forced, 'B2', 'D2', { allowDienstzeit: true, allowDaily: true, allowMonthly: true }, NOTES);
    expect(ev.feasible).toBe(false);
    expect(ev.blockingChecks).toEqual(['Geschützte Fahrt']);
    const plain = { ...open, unassigned: [{ ...block('B2', 10, 12), reasons: [], rejected_candidates: [] }] } as never;
    expect(evaluateManualCandidate(plain, 'B2', 'D2', { allowDienstzeit: true, allowDaily: true, allowMonthly: true }, NOTES).blockingChecks).not.toEqual(['Geschützte Fahrt']);
  });
  it('control: an ordinary block can be unassigned', () => {
    const r = assignBlocksPhase3([block('B1', 22, 23)], [owner], {});
    expect(unassignBlock(r, [owner], 'B1')).not.toBe(r);
  });
});

describe('Phase 4 never writes a changed driver for a protected trip', () => {
  const owner = driver('D1');
  const tripRow = (over: Record<string, unknown> = {}) => ({
    id: 'B1-t1', is_canceled: false, assigned_driver_id: 'D1', assigned_driver_name: 'Gespeichert Name', ...over,
  }) as never;
  const run = (stored: Record<string, unknown>) => {
    const p3 = assignBlocksPhase3([block('B1', 10, 12, 'D1')], [owner], { protectedDriverPool: [owner] });
    return buildChangeSet(p3, [tripRow(stored)], [owner]);
  };
  it('carries the stored name with changed false, and stays valid', () => {
    const p4 = run({});
    const row = p4.change_rows.find(r => r.trip_id === 'B1-t1')!;
    expect(row.changed).toBe(false);
    expect(row.new_driver_name).toBe('Gespeichert Name');
    expect(p4.consistencyIssues.some(i => i.type === 'protected_trip_changed')).toBe(false);
  });
  it('a stored driver that differs from the plan is an invalid change set', () => {
    const p4 = run({ assigned_driver_id: 'OTHER' });
    expect(p4.consistencyIssues.some(i => i.type === 'protected_trip_changed')).toBe(true);
    expect(p4.valid).toBe(false);
  });
  it('does not flag a deselected but active owner as non-selected', () => {
    const p3 = assignBlocksPhase3([block('B1', 10, 12, 'D1')], [], { protectedDriverPool: [owner] });
    const p4 = buildChangeSet(p3, [tripRow()], []);
    expect(p4.consistencyIssues.some(i => i.type === 'non_selected_driver_on_change_row')).toBe(false);
  });
});

describe('transfer guard', () => {
  it('refuses protected first, then canceled; passes the rest', () => {
    const p = new Set(['a']); const c = new Set(['b']);
    expect(checkTripTransfer({ tripIds: ['a', 'b', 'x'], protectedTripIds: p, canceledTripIds: c })).toEqual({ ok: false, reason: 'protected', tripIds: ['a'] });
    expect(checkTripTransfer({ tripIds: ['b', 'x'], protectedTripIds: p, canceledTripIds: c })).toEqual({ ok: false, reason: 'canceled', tripIds: ['b'] });
    expect(checkTripTransfer({ tripIds: ['x'], protectedTripIds: p, canceledTripIds: c })).toEqual({ ok: true });
    expect(isTripTransferable('a', p, c)).toBe(false);
    expect(isTripTransferable('x', p, c)).toBe(true);
  });
});
