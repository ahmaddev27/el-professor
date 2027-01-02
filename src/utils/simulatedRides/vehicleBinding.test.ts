import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { vehicleBindings, type BindingNote } from './simulationConstraints';
import { noRealTrips } from './realTrips';
import { resolveSettings } from './tenantSettings';
import { sourceSheetRows, checksSheetRows } from './monthWorkbook';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 07.12.2026: a note's vehicle binds the driver's operating day. Invented data throughout.
 * The comparisons here are between two months under the same version; the cross-version byte-identity proof is the untouched
 * 1bd45e8 count-and-hash pin (same PIN constants) in fahrtenbuchSheet.test.ts, passing for a month without bindings (the pins moved with 4.7.0).
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR1 = '11111111-1111-4111-8111-111111111111';
const CAR2 = '22222222-2222-4222-8222-222222222222';
const VEHICLES = [
  { id: CAR1, plate: 'XX-TB1', type: 'Mietwagen' },
  { id: CAR2, plate: 'XX-TB2', type: 'Mietwagen' },
];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', ...FULL_TIME }, { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME }];
const SETTINGS = (() => { const r = resolveSettings(undefined); if (!r.ok) throw new Error('settings'); return r.settings; })();
const PERIOD = { firstDay: '2026-09-01', lastDay: '2026-09-30' };

let seq = 0;
function note(over: Partial<BindingNote> = {}): BindingNote {
  seq += 1;
  return {
    id: `note-${seq}`, driver_id: ID_A, note_type: 'fahrzeug', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
    is_full_day: true, start_date: '2026-09-08', end_date: '2026-09-08', note_date: null, start_time: null, end_time: null,
    car_id: CAR2, ...over,
  };
}
const notesOf = (...list: BindingNote[]) => new Map([[ID_A, list]]);
const read = (...list: BindingNote[]) => vehicleBindings(notesOf(...list), VEHICLES, PERIOD, SETTINGS);

function run(notes: Map<string, BindingNote[]> = new Map(), over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: notes,
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}
const DAY = '2026-09-08'; // a Tuesday
const platesOn = (r: FullMonthResult, driver: string, day: string) =>
  [...new Set(r.month.shifts.filter(s => s.driver.id === driver && s.operatingDay === day).map(s => s.vehicle.plate))];
const rowsOf = (r: FullMonthResult, event: string) => r.constraints.filter(c => c.event === event);

describe('reading a binding', () => {
  it('a must-include note with a run car binds its day', () => {
    const b = read(note()).bindings.get(ID_A)?.get(DAY);
    expect(b).toMatchObject({ carId: CAR2, plate: 'XX-TB2' });
  });
  it('a note with no car, a car outside the run, an exclusion or a rejection binds nothing', () => {
    expect(read(note({ car_id: null })).bindings.size).toBe(0);
    expect(read(note({ car_id: '99999999-9999-4999-8999-999999999999' })).bindings.size).toBe(0);
    expect(read(note({ note_planning_behavior: 'exclude_from_plan' })).bindings.size).toBe(0);
    expect(read(note({ verification_status: 'rejected' } as Partial<BindingNote>)).bindings.size).toBe(0);
  });
  it('a range binds each day of it, clipped to the month', () => {
    const days = read(note({ start_date: '2026-08-30', end_date: '2026-09-02' })).bindings.get(ID_A)!;
    expect([...days.keys()]).toEqual(['2026-09-01', '2026-09-02']);
  });
  it('two different cars for one day cancel each other and are reported with both plates', () => {
    const r = read(note(), note({ car_id: CAR1 }));
    expect(r.bindings.size).toBe(0);
    expect(r.conflicts).toHaveLength(1);
    expect(r.conflicts[0].plates.sort()).toEqual(['XX-TB1', 'XX-TB2']);
  });
  it('the same car twice is one binding, not a conflict', () => {
    const r = read(note(), note());
    expect(r.conflicts).toEqual([]);
    expect(r.bindings.get(ID_A)?.size).toBe(1);
  });
  it('a ride at 01:30 belongs to the previous operating day (the 04:00 cut)', () => {
    const b = read(note({ start_date: '2026-09-09', end_date: '2026-09-09', is_full_day: false, ride_start_at: '2026-09-08T23:30:00Z' })); // dated the 9th, 01:30 on the 9th in Berlin
    expect([...b.bindings.get(ID_A)!.keys()]).toEqual([DAY]);
    expect(b.bindings.get(ID_A)!.get(DAY)!.at?.toISOString()).toBe('2026-09-08T23:30:00.000Z');
  });
});

describe('placing a binding', () => {
  const free = run();
  const freePlate = platesOn(free, ID_A, DAY)[0];
  const other = freePlate === 'XX-TB1' ? CAR2 : CAR1;
  const otherPlate = other === CAR1 ? 'XX-TB1' : 'XX-TB2';

  it('the driver takes the bound car, which he would not have taken otherwise', () => {
    expect(freePlate).toBeDefined();
    const bound = run(notesOf(note({ car_id: other })));
    expect(platesOn(bound, ID_A, DAY)).toEqual([otherPlate]);
    expect(bound.provenance.vehicleBindings).toEqual({ seen: 1, honoured: 1, notHonoured: 0 });
    expect(rowsOf(bound, 'vehicle_bound_unavailable')).toEqual([]);
  });

  it('a car that is not free gives no shift and no other car: sheet H says why, with the note id', () => {
    const n = note({ car_id: CAR2 });
    const start = Date.parse('2026-09-07T00:00:00Z');
    const blocked = run(notesOf(n), { vehicleUnavailability: [{ id: 'w', carId: CAR2, startMs: start, endMs: start + 3 * 86_400_000, reason: 'Werkstatt', widened: false, unreadable: false }] });
    expect(platesOn(blocked, ID_A, DAY)).toEqual([]);
    const rows = rowsOf(blocked, 'vehicle_bound_unavailable');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ noteId: n.id, effect: 'human_review' });
    expect(rows[0].reason).toContain('XX-TB2');
    expect(blocked.provenance.vehicleBindings).toEqual({ seen: 1, honoured: 0, notHonoured: 1 });
  });

  it('a bound driver with no duty that day gets a review row and no invented shift', () => {
    // Brief 26.12.2026 (point 8 of the engine review): a ONE-day must-include note opens its closed weekday, so a Saturday
    // note now gets a duty. A range opens no weekday, and the days it leaves closed still get a review row and no shift.
    const saturday = '2026-09-05';
    const sunday = '2026-09-06';
    const r = run(notesOf(note({ start_date: saturday, end_date: sunday })));
    expect(platesOn(r, ID_A, saturday)).toEqual([]);
    expect(platesOn(r, ID_A, sunday)).toEqual([]);
    expect(rowsOf(r, 'vehicle_bound_no_duty').length).toBeGreaterThanOrEqual(1);
  });

  it('a one-day note opens a closed weekday, and the duty runs on the bound car (brief 26.12.2026)', () => {
    const saturday = '2026-09-05';
    const r = run(notesOf(note({ start_date: saturday, end_date: saturday })));
    expect(platesOn(r, ID_A, saturday)).toEqual(['XX-TB2']);
    expect(rowsOf(r, 'vehicle_bound_no_duty')).toEqual([]);
  });

  it('a note time outside the duty the driver would have drawn moves the duty, and a ride on the bound car runs then', () => {
    // Owner, 18.12.2026 ("the notes time must be noted too"): until then the duty never moved for a note's time and the
    // time was only reported. An hour after the free duty's planned end, on the car he did not take that day.
    const f = run();
    const fOther = platesOn(f, ID_A, DAY)[0] === 'XX-TB1' ? CAR2 : CAR1;
    const shifts = f.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === DAY);
    const lateMs = Math.max(...shifts.map(s => s.plannedEndMs ?? s.endMs)) + 3_600_000;
    const bound = run(notesOf(note({ car_id: fOther, is_full_day: false, ride_start_at: new Date(lateMs).toISOString() })));
    expect(rowsOf(bound, 'vehicle_bound_time_outside_duty')).toEqual([]);
    const at = bound.month.rides.filter(r => r.driver.id === ID_A && r.status === 'completed' && r.startMs !== null && r.endMs !== null
      && r.startMs <= lateMs && lateMs <= r.endMs);
    expect(at).toHaveLength(1);
    expect(at[0].vehicle.plate).toBe(fOther === CAR1 ? 'XX-TB1' : 'XX-TB2');
  });

  it('a time on the bound car that no duty can hold is reported with the duty, and nothing is made up for it', () => {
    // Two notes on the same car twelve hours apart: one binding, two times, and a duty of at most 480 minutes holds one.
    const morning = note({ is_full_day: false, ride_start_at: '2026-09-08T05:30:00Z' });
    const evening = note({ is_full_day: false, ride_start_at: '2026-09-08T17:30:00Z' });
    const r = run(notesOf(morning, evening));
    const rows = rowsOf(r, 'vehicle_bound_time_outside_duty');
    expect(rows).toHaveLength(1);
    expect(rows[0].reason).toContain('keine simulierte Fahrt');
    expect(rows[0].reason).toContain('nichts erfunden');
    expect(platesOn(r, ID_A, DAY)).toEqual(['XX-TB2']);
  });

  it('a bound driver is placed before the others, so nobody takes his car first', () => {
    // One car and one shift a day: whoever is placed first has it.
    const days = ['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-14', '2026-09-15', '2026-09-16'];
    const bindings = new Map([[ID_B, days.map(d => note({ driver_id: ID_B, car_id: CAR1, start_date: d, end_date: d }))]]);
    const r = run(bindings, { vehicles: [VEHICLES[0]], shiftsPerVehicleDay: 1 });
    for (const d of days) expect(platesOn(r, ID_B, d)).toEqual(['XX-TB1']);
  });

  it('a conflict writes the review row and binds neither', () => {
    const r = run(notesOf(note(), note({ car_id: CAR1 })));
    expect(rowsOf(r, 'vehicle_bound_conflict')).toHaveLength(1);
    expect(r.provenance.vehicleBindings.notHonoured).toBe(1);
  });

  it('a two-part duty keeps one vehicle', () => {
    const days = ['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-14', '2026-09-15'];
    const r = run(notesOf(...days.map(d => note({ car_id: CAR1, start_date: d, end_date: d }))));
    const twoPart = r.month.shifts.filter(s => s.part === 1 && days.includes(s.operatingDay) && s.driver.id === ID_A);
    expect(twoPart.length).toBeGreaterThan(0);
    for (const p1 of twoPart) {
      const duty = r.month.shifts.filter(s => s.dutyId === p1.dutyId);
      expect(new Set(duty.map(s => s.vehicle.plate)).size).toBe(1);
      expect(duty[0].vehicle.plate).toBe('XX-TB1');
    }
  });
});

describe('a month with no binding is the month it was', () => {
  it('is unchanged by a note naming no car, and the sheets stay silent', () => {
    const plain = run();
    const noCar = run(notesOf(note({ car_id: null, note_planning_behavior: 'neutral' })));
    expect(JSON.stringify(noCar.month.rides)).toBe(JSON.stringify(plain.month.rides));
    expect(plain.provenance.vehicleBindings).toEqual({ seen: 0, honoured: 0, notHonoured: 0 });
    expect(JSON.stringify(checksSheetRows(plain))).not.toContain('Fahrzeugbindungen');
  });
  it('prints the binding line on sheet F only when there is one', () => {
    const bound = run(notesOf(note()));
    expect(JSON.stringify(checksSheetRows(bound))).toContain('Fahrzeugbindungen aus Notizen');
    expect(JSON.stringify(sourceSheetRows(bound))).toContain('full-month/4.19.0');
  });
});

describe('the run names the cars that record no Fahrzeugtyp', () => {
  it('sheet I lists their plates, and says nothing when every car has a type', () => {
    const named = run(new Map(), { vehiclesWithoutType: ['XX-TB2'] });
    expect(JSON.stringify(sourceSheetRows(named))).toContain('Fahrzeuge ohne Fahrzeugtyp');
    expect(JSON.stringify(sourceSheetRows(named))).toContain('XX-TB2');
    expect(JSON.stringify(sourceSheetRows(run()))).not.toContain('Fahrzeuge ohne Fahrzeugtyp');
  });
});
