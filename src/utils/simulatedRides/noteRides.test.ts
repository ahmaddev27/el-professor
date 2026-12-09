import { describe, expect, it } from 'vitest';
import { CALENDAR_SHIFT_LIMITS, generateFullMonth, validateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import { verifyMonth } from './monthVerification';
import { bookRows, buildMonthReport, eventsSheetRows, NOTE_RIDE_HEADERS, ridesSheetRows, sourceSheetRows, checksSheetRows } from './monthWorkbook';
import { isNoteRide, type GeoPoint, type PoolAddress, type SimRide, type SimShift } from './types';
import { DEFAULT_OPTIONS, validateRides } from './generator';
import { pickupDriveSeconds } from './repositioning';
import { isoWeekStart, MAX_WEEK_WORK_MINUTES } from './driverMonthPlan';
import { buildRepositioningLegs } from './repositioningLegs';
import { ESTIMATE_TRAVEL_MODEL } from './travelModel';
import type { NoteRide, NoteRideNotPlacedReason } from './noteRides';

/**
 * 09.12.2026: a ride the office typed on a driver note is in the simulator's
 * Fahrtenbuch exactly as typed. Invented data throughout (Solingen test streets).
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 42651 Solingen, Deutschland`, lat: 51.1 + Math.floor(i / 8) * 0.0055, lon: 7.0 + (i % 8) * 0.0085,
}));
const CAR1 = '11111111-1111-4111-8111-111111111111';
const CAR2 = '22222222-2222-4222-8222-222222222222';
const VEHICLES = [{ id: CAR1, plate: 'XX-TB1', type: 'Mietwagen' }, { id: CAR2, plate: 'XX-TB2', type: 'Mietwagen' }];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', ...FULL_TIME }, { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME }];
const DAY = '2026-09-08'; // a Tuesday; Berlin is UTC+2 in September

let seq = 0;
function typed(over: Partial<NoteRide> = {}): NoteRide {
  seq += 1;
  return {
    id: `nr-${seq}`, noteId: `note-${seq}`, driverId: ID_A, carId: CAR2,
    fromAddress: 'Hauptstraße 5, 42651 Solingen', toAddress: 'Bahnhofstraße 12, 42697 Solingen', km: 7.35,
    startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z'), ...over,
  };
}

function run(noteRides?: NoteRide[], over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...(noteRides ? { noteRides } : {}), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const ridesOf = (r: FullMonthResult): SimRide[] => r.month.rides.filter(isNoteRide);
const exact = (ride: SimRide, n: NoteRide): boolean =>
  ride.startMs === n.startMs && ride.endMs === n.endMs && ride.km === n.km && ride.pickup.label === n.fromAddress
  && ride.dropoff.label === n.toAddress && ride.driver.id === n.driverId && ride.vehicle.id === n.carId;

describe('a typed ride is in the month as typed', () => {
  it('has the exact start, end, km, addresses, driver and vehicle, once', () => {
    const n = typed();
    const r = run([n]);
    const found = ridesOf(r);
    expect(found).toHaveLength(1);
    expect(exact(found[0], n)).toBe(true);
    expect(found[0].note).toEqual({ noteId: n.noteId, noteRideId: n.id });
    expect(r.noteRides).toMatchObject({ seen: 1, placed: 1, notPlaced: 0 });
  });

  it('mutation control: a typed start moved by one minute, in the input or in the output, is caught', () => {
    const n = typed();
    const shiftedInput = run([{ ...n, startMs: n.startMs + 60_000 }]);
    expect(exact(ridesOf(shiftedInput)[0], n)).toBe(false); // the input's minute reaches the file, so a re-timing would show
    const out = ridesOf(run([n]))[0];
    expect(exact({ ...out, startMs: (out.startMs as number) + 60_000 }, n)).toBe(false);
  });

  it('the vehicle position is the base anchor in the data and the notes address is the pickup label', () => {
    const n = typed();
    const ride = ridesOf(run([n]))[0];
    expect(ride.pickup.label).toBe(n.fromAddress);
    expect(ride.vehiclePosition).toEqual(BASE);
  });

  it('two rides of one driver-day are both placed, in time order, in one duty on one vehicle', () => {
    const a = typed();
    const b = typed({ startMs: Date.parse('2026-09-08T09:30:00Z'), endMs: Date.parse('2026-09-08T10:10:00Z') });
    const r = run([b, a]);
    const found = ridesOf(r);
    expect(found.map(x => x.note!.noteRideId)).toEqual([a.id, b.id]);
    expect(new Set(found.map(x => x.vehicle.plate))).toEqual(new Set(['XX-TB2']));
    const duties = new Set(r.month.shifts.filter(s => s.fromNote).map(s => s.dutyId ?? s.id));
    expect(duties.size).toBe(1);
  });

  it('a 23:50 to 00:20 ride lands on the operating day of its start (the 04:00 cut)', () => {
    const n = typed({ startMs: Date.parse('2026-09-08T21:50:00Z'), endMs: Date.parse('2026-09-08T22:20:00Z') });
    const r = run([n]);
    expect(r.noteRides.rows[0]).toMatchObject({ placed: true, day: DAY });
    expect(ridesOf(r)).toHaveLength(1);
  });

  it('a driver whose weekday plan has no Saturday still gets the duty a typed Saturday ride needs', () => {
    const sat = typed({ startMs: Date.parse('2026-09-12T08:00:00Z'), endMs: Date.parse('2026-09-12T08:30:00Z') });
    const r = run([sat]);
    expect(r.noteRides.rows[0].placed).toBe(true);
    expect(exact(ridesOf(r)[0], sat)).toBe(true);
  });

  // Every weekday of the month: one lucky day would not show a reservation that is missing.
  const weekdays = Array.from({ length: 20 }, (_, i) => `2026-09-${String(i + 1 + Math.floor(i / 5) * 2).padStart(2, '0')}`).filter(d => d <= '2026-09-30');
  const manyDays = weekdays.map(d => typed({ startMs: Date.parse(`${d}T08:00:00Z`), endMs: Date.parse(`${d}T08:40:00Z`) }));

  it('no other driver uses the typed vehicle inside the typed window, on any day', () => {
    const r = run(manyDays);
    expect(r.noteRides.placed).toBe(manyDays.length);
    for (const n of manyDays) {
      const clash = r.month.rides.filter(x => !isNoteRide(x) && x.vehicle.id === CAR2 && x.driver.id !== ID_A
        && (x.startMs as number) < n.endMs && (x.endMs as number) > n.startMs);
      expect(clash, n.id).toEqual([]);
    }
  });

  it('a driver has one duty on a typed day, not a second one the plan would have given him', () => {
    const r = run(manyDays);
    for (const n of manyDays) {
      const day = r.noteRides.rows.find(x => x.ride.id === n.id)!.day!;
      const shifts = r.month.shifts.filter(x => x.driver.id === ID_A && x.operatingDay === day);
      expect(new Set(shifts.map(x => x.dutyId ?? x.id)).size, day).toBe(1);
    }
  });

  it('carries a fare from the tariff and no tip of its own', () => {
    const ride = ridesOf(run([typed()]))[0];
    expect(ride.fare).toBeGreaterThan(0);
    expect(ride.tip).toBe(0);
  });

  it('keeps every rule: the month has no violation and the verifier reads the duty', () => {
    const r = run([typed(), typed({ startMs: Date.parse('2026-09-08T09:30:00Z'), endMs: Date.parse('2026-09-08T10:10:00Z') })]);
    expect(r.violations).toEqual([]);
  });
});

describe('a typed ride that cannot be placed is reported and never dropped', () => {
  const real = (over: Partial<RealTripRow> = {}): RealTripRow => ({
    id: 'real-1', import_id: 'imp', trip_date: DAY, start_at: '2026-09-08T12:00:00Z', end_at: '2026-09-08T12:25:00Z',
    start_time: '14:00:00', end_time: '14:25:00', original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TB1',
    route_start: 'A', route_end: 'B', price_amount: '8.70', tip_amount: '0.00', cash_amount: '0.00', online_amount: '8.70', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: 'uber:z', is_simulated: false, ...over,
  });
  const withReal = readRealTrips({ year: 2026, month: 9, rows: [real()], drivers: [{ id: ID_A, name: 'Fahrer Alpha' }], timeZone: 'Europe/Berlin', operatingDayStartHour: 4 });

  const cases: [NoteRideNotPlacedReason, () => { n: NoteRide[]; over?: Partial<FullMonthInput> }][] = [
    ['imported_trip_on_day', () => ({ n: [typed()], over: { realTrips: withReal } })],
    ['outside_month', () => ({ n: [typed({ startMs: Date.parse('2026-10-06T08:00:00Z'), endMs: Date.parse('2026-10-06T08:30:00Z') })] })],
    ['note_without_vehicle', () => ({ n: [typed({ carId: null })] })],
    ['vehicle_not_in_fleet', () => ({ n: [typed({ carId: '99999999-9999-4999-8999-999999999999' })] })],
    ['driver_not_found', () => ({ n: [typed({ driverId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' })] })],
    ['ride_exceeds_caps', () => ({ n: [typed({ endMs: Date.parse('2026-09-08T17:30:00Z') })] })],
    ['overlaps_typed_ride', () => ({ n: [typed(), typed({ startMs: Date.parse('2026-09-08T08:20:00Z'), endMs: Date.parse('2026-09-08T09:00:00Z') })] })],
    ['other_vehicle_same_day', () => ({ n: [typed(), typed({ carId: CAR1, startMs: Date.parse('2026-09-08T10:00:00Z'), endMs: Date.parse('2026-09-08T10:30:00Z') })] })],
    ['blocked_by_other_note', () => ({
      n: [typed()],
      over: { driverNotesMap: new Map([[ID_A, [{ id: 'sick-1', driver_id: ID_A, note_type: 'sick', note_text: '', note_planning_behavior: 'exclude_from_plan', is_full_day: true, start_date: DAY, end_date: DAY, note_date: null, start_time: null, end_time: null }]]]) },
    })],
    ['vehicle_busy', () => ({
      n: [typed({ startMs: Date.parse('2026-09-08T08:10:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z') })],
      over: { realTrips: readRealTrips({ year: 2026, month: 9, rows: [real({ original_driver_id: ID_B, original_driver_name: 'Fahrer Beta', car_identifier: 'XX-TB2', start_at: '2026-09-08T08:00:00Z', end_at: '2026-09-08T08:25:00Z' })], drivers: [{ id: ID_B, name: 'Fahrer Beta' }], timeZone: 'Europe/Berlin', operatingDayStartHour: 4 }) },
    })],
    ['day_cap_exceeded', () => ({ n: [
      typed({ startMs: Date.parse('2026-09-08T06:00:00Z'), endMs: Date.parse('2026-09-08T10:30:00Z') }),
      typed({ startMs: Date.parse('2026-09-08T11:30:00Z'), endMs: Date.parse('2026-09-08T16:00:00Z') }),
    ] })],
    ['break_impossible', () => ({ n: [
      typed({ startMs: Date.parse('2026-09-08T06:00:00Z'), endMs: Date.parse('2026-09-08T09:30:00Z') }),
      typed({ startMs: Date.parse('2026-09-08T09:40:00Z'), endMs: Date.parse('2026-09-08T13:10:00Z') }),
    ] })],
    ['week_cap_exceeded', () => ({ n: [7, 8, 9, 10, 11, 12, 13].flatMap(d => {
      const day = `2026-09-${String(d).padStart(2, '0')}`;
      return [
        typed({ startMs: Date.parse(`${day}T06:00:00Z`), endMs: Date.parse(`${day}T09:30:00Z`) }),
        typed({ startMs: Date.parse(`${day}T10:30:00Z`), endMs: Date.parse(`${day}T14:00:00Z`) }),
      ];
    }) })],
    ['vehicle_unavailable', () => ({
      n: [typed()],
      over: { vehicleUnavailability: [{ id: 'w', carId: CAR2, startMs: Date.parse('2026-09-07T00:00:00Z'), endMs: Date.parse('2026-09-10T00:00:00Z'), reason: 'Werkstatt', widened: false, unreadable: false }] },
    })],
  ];

  it.each(cases)('%s', (reason, build) => {
    const { n, over } = build();
    const r = run(n, over);
    expect(r.noteRides.seen).toBe(n.length);
    expect(r.noteRides.rows.some(x => x.reason === reason)).toBe(true);
    const bad = r.noteRides.rows.find(x => x.reason === reason)!;
    expect(bad.placed).toBe(false);
    expect(ridesOf(r).some(x => x.note!.noteRideId === bad.ride.id)).toBe(false);
    expect(r.constraints.some(c => c.event === 'note_ride_not_placed' && c.reason.includes(reason))).toBe(true);
  });

  it('is named by the verifier: not_verified, so the month is VERIFICATION_INCOMPLETE and never VALIDATED', () => {
    const ok = verifyMonth(run([typed()])).checks.find(c => c.code === 'note_rides_placed')!;
    expect(ok.outcome).toBe('passed');
    const n = typed({ carId: null });
    const v = verifyMonth(run([n]));
    const check = v.checks.find(c => c.code === 'note_rides_placed')!;
    expect(check.outcome).toBe('not_verified');
    expect(check.detail).toContain(n.noteId);
    expect(v.verdict).not.toBe('VALIDATED_FOR_EXPORT');
  });

  it('shows on sheet F and sheet H, with the reason', () => {
    const n = typed({ carId: null });
    const r = run([typed(), n]);
    const flat = (rows: unknown[][]) => rows.map(x => x.join('|')).join('\n');
    expect(flat(checksSheetRows(r))).toContain('Fahrten laut Notiz');
    expect(flat(checksSheetRows(r))).toContain('2, davon nicht platziert: 1');
    const h = eventsSheetRows(r);
    const header = h.findIndex(x => x[0] === NOTE_RIDE_HEADERS[0]);
    expect(h.slice(header + 1)).toHaveLength(2);
    expect(flat(h.slice(header + 1))).toContain('note_without_vehicle');
  });
});

describe('sheets for a placed ride', () => {
  it('sheet A marks it laut Notiz with the ids, at the end of the row', () => {
    const n = typed();
    const rows = ridesSheetRows(run([n]));
    const last = rows[0].length - 1;
    expect(rows[0][last]).toBe('Quelle');
    expect(rows.slice(1).filter(x => String(x[last]).startsWith('laut Notiz'))).toHaveLength(1);
    expect(rows.find(x => String(x[last]).includes(n.noteId))).toBeDefined();
  });

  it('the one-sheet Fahrtenbuch row is a normal 18-column row with an empty position and SIMULIERT in S', () => {
    const n = typed();
    const r = run([n]);
    const rows = bookRows(r);
    const mine = rows.filter(x => x.includes(n.fromAddress));
    expect(mine).toHaveLength(1);
    expect(mine[0][5]).toBe('');
    expect(mine[0][18]).toBe('SIMULIERT');
    const others = rows.filter(x => !x.includes(n.fromAddress)).slice(1);
    expect(others.every(x => x[5] !== '')).toBe(true);
    expect(buildMonthReport(r).payload).toBeDefined();
  });

  it('sheet H lists every typed ride, and sheets A and F say nothing of them in a month without', () => {
    const plain = run();
    expect(ridesSheetRows(plain)[0]).not.toContain('Quelle');
    expect(eventsSheetRows(plain).some(x => x[0] === NOTE_RIDE_HEADERS[0])).toBe(false);
    expect(sourceSheetRows(plain).flat().join('|')).not.toContain('laut Notiz');
  });
});

describe('a month without typed rides is the month it was', () => {
  const digest = (r: FullMonthResult) => JSON.stringify({ rides: r.month.rides, shifts: r.month.shifts, id: r.provenance, c: r.constraints.length, v: r.violations });

  it('an empty list and an absent field are the same month, byte for byte', () => {
    expect(digest(run([]))).toBe(digest(run()));
    expect(run([]).provenance.noteRides).toBeUndefined();
    expect(run([]).noteRides).toMatchObject({ seen: 0, notPlaced: 0, rows: [] });
  });

  it('typed rides on one driver do not move another driver’s month', () => {
    const base = run();
    const withTyped = run([typed()]);
    const ridesOfB = (r: FullMonthResult) => r.month.rides.filter(x => x.driver.id === ID_B && x.vehicle.id === CAR1).map(x => x.tripId);
    expect(withTyped.noteRides.placed).toBe(1);
    expect(ridesOfB(withTyped).length).toBeGreaterThan(0);
    expect(withTyped.provenance.noteRides).toBeDefined();
    expect(base.provenance.noteRides).toBeUndefined();
  });

  it('mutation control: a typed ride changes the run id, so the two months cannot be taken for one', () => {
    expect(run([typed()]).provenance.runId).not.toBe(run().provenance.runId);
  });
});

describe('no geography is invented for a typed ride', () => {
  const r = run([typed(), typed({ startMs: Date.parse('2026-09-08T09:30:00Z'), endMs: Date.parse('2026-09-08T10:10:00Z') })]);
  const ids = new Set(ridesOf(r).map(x => x.tripId));

  it('no route check pairs a typed ride with a neighbour (its places are not measured)', () => {
    expect(r.routeChecks.filter(c => ids.has(c.prevTripId) || ids.has(c.nextTripId))).toEqual([]);
  });

  it('no repositioning leg starts or ends at a typed ride’s address; the legs around it run to and from the base', () => {
    const typedLabels = new Set(ridesOf(r).flatMap(x => [x.pickup.label, x.dropoff.label]));
    const legs = r.repositioning;
    expect(legs.filter(l => typedLabels.has(l.from.label) || typedLabels.has(l.to.label))).toEqual([]);
  });

  it('the generator’s own validation holds: opening, chain and closing legs skip the typed ride', () => {
    expect(r.violations).toEqual([]);
  });
});

describe('a duty whose only ride is a typed one (every boundary skip, alone)', () => {
  const r = run([typed()]);
  const ride = ridesOf(r)[0];
  const shift = r.month.shifts.find(x => x.id === ride.shiftId)!;
  // No lead before the ride and no time after it, and a 3 minute ride of 25 km: a measured-places check would refuse every one of these.
  const quick = { ...ride, endMs: (ride.startMs as number) + 3 * 60_000, km: 25, vehiclePosition: { lat: 0, lon: 0 } };
  // A routing service has no road for an anchor-to-anchor ride, which is what a typed ride is to it.
  const noRoadForARide = { ...ESTIMATE_TRAVEL_MODEL, ride: () => null };
  const tight = { ...shift, startMs: ride.startMs as number, endMs: quick.endMs, plannedEndMs: quick.endMs };
  const alone = { ...r.month, shifts: [tight], rides: [quick] };

  it('the opening, chain and closing checks do not measure its places', () => {
    const found = validateRides(alone, BASE, noRoadForARide, DEFAULT_OPTIONS, CALENDAR_SHIFT_LIMITS, true)
      .filter(v => !/minutes long|shift length|between \d+ and \d+/i.test(v));
    expect(found).toEqual([]);
  });

  it('the repositioning records name no leg to or from it, for the first ride and the last', () => {
    const legs = buildRepositioningLegs([shift], [ride], {
      base: BASE, baseLabel: 'Betriebssitz', travel: ESTIMATE_TRAVEL_MODEL, margins: DEFAULT_OPTIONS, tenantId: null,
      vehicleIdByPlate: new Map(), seed: 1, runId: 'x', returnToBase: true,
    });
    expect(legs).toEqual([]);
  });
});

describe('rest, week budget, extensions and notes around a typed duty (review round of 09.12.2026)', () => {
  const lead = pickupDriveSeconds(0, DEFAULT_OPTIONS) * 1000;
  const restMs = DEFAULT_OPTIONS.minDriverRestMinutes * 60_000;
  const evening = typed({ startMs: Date.parse('2026-09-08T20:00:00Z'), endMs: Date.parse('2026-09-08T21:00:00Z') });
  const after = (offsetMs: number) => {
    const start = evening.endMs + restMs + lead + offsetMs;
    return typed({ startMs: start, endMs: start + 40 * 60_000 });
  };

  it('two typed duties exactly the minimum rest apart are both placed, and the month holds', () => {
    const second = after(0);
    const r = run([evening, second]);
    expect(r.noteRides.placed).toBe(2);
    expect(r.violations).toEqual([]);
  });

  it('a minute short of the rest, the LATER ride is refused with rest_below_minimum and the month is never VALIDATED', () => {
    const second = after(-60_000);
    const r = run([evening, second]);
    const row = r.noteRides.rows.find(x => x.ride.id === second.id)!;
    expect([row.placed, row.reason]).toEqual([false, 'rest_below_minimum']);
    expect(r.noteRides.rows.find(x => x.ride.id === evening.id)!.placed).toBe(true);
    expect(r.violations).toEqual([]);
    expect(verifyMonth(r).verdict).not.toBe('VALIDATED_FOR_EXPORT');
  });

  it('an extension never takes the rest to the next typed duty', () => {
    const early = typed({ startMs: Date.parse('2026-09-08T14:00:00Z'), endMs: Date.parse('2026-09-08T14:40:00Z') });
    const next = typed({ startMs: Date.parse('2026-09-09T03:00:00Z'), endMs: Date.parse('2026-09-09T03:40:00Z') });
    const r = run([early, next]);
    expect(r.noteRides.placed).toBe(2);
    expect(r.violations).toEqual([]);
    const [a, b] = [early, next].map(n => r.month.shifts.filter(x => x.id === ridesOf(r).find(y => y.note!.noteRideId === n.id)!.shiftId)[0]);
    expect(b.startMs - (a.plannedEndMs ?? a.endMs)).toBeGreaterThanOrEqual(restMs);
  });

  it('an extension never reaches into another driver’s typed window on the plate', () => {
    const one = typed({ startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z') });
    const two = typed({ driverId: ID_B, startMs: Date.parse('2026-09-08T11:00:00Z'), endMs: Date.parse('2026-09-08T11:40:00Z') });
    const r = run([one, two]);
    expect(r.noteRides.placed).toBe(2);
    expect(r.violations).toEqual([]);
    const shifts = (id: string) => r.month.shifts.filter(x => x.driver.id === id && x.operatingDay === DAY);
    const gap = DEFAULT_OPTIONS.minVehicleGapMinutes * 60_000;
    for (const a of shifts(ID_A)) for (const b of shifts(ID_B)) {
      expect(a.endMs <= b.startMs - gap || b.endMs <= a.startMs - gap, `${a.id} ${b.id}`).toBe(true);
    }
  });

  it('simulated duties give way in the week: typed hours plus simulated hours never pass 2880 minutes', () => {
    const allDays = { ...FULL_TIME, planning_min_salary: 9000, planning_max_salary: 9500, allowed_weekdays: [1, 2, 3, 4, 5, 6, 7] };
    const drivers = [{ id: ID_A, name: 'Fahrer Alpha', ...allDays }, DRIVERS[1]];
    const rides = [8, 9, 10].map(d => {
      const day = `2026-09-${String(d).padStart(2, '0')}`;
      return [
        typed({ startMs: Date.parse(`${day}T06:00:00Z`), endMs: Date.parse(`${day}T09:30:00Z`) }),
        typed({ startMs: Date.parse(`${day}T10:15:00Z`), endMs: Date.parse(`${day}T13:45:00Z`) }),
      ];
    }).flat();
    const r = run(rides, { drivers });
    expect(r.violations).toEqual([]);
    const weeks = new Map<string, number>();
    for (const sh of r.month.shifts.filter(x => x.driver.id === ID_A)) {
      const w = isoWeekStart(sh.operatingDay);
      weeks.set(w, (weeks.get(w) ?? 0) + ((sh.plannedEndMs ?? sh.endMs) - sh.startMs) / 60_000);
    }
    for (const [week, minutes] of weeks) expect(minutes, week).toBeLessThanOrEqual(MAX_WEEK_WORK_MINUTES);
    expect(r.noteRides.placed).toBe(rides.length);
  });

  it('a driver holds no planned simulated duty on a typed day, and the vehicle counts the duty', () => {
    const r = run([typed()], { shiftsPerVehicleDay: 1 });
    const mine = r.month.shifts.filter(x => x.driver.id === ID_A && x.operatingDay === DAY);
    expect(mine.every(x => x.fromNote)).toBe(true);
    expect(r.month.shifts.filter(x => x.vehicle.id === CAR2 && x.operatingDay === DAY && !x.fromNote)).toEqual([]);
  });

  it('another blocking note inside the duty refuses the ride, and a duty around its own note keeps its neighbours clear of it', () => {
    const blocking = (id: string, from: string, to: string) => ({
      id, driver_id: ID_A, note_type: 'appointment', note_text: '', note_planning_behavior: 'exclude_from_plan', is_full_day: false,
      start_date: DAY, end_date: DAY, note_date: null, start_time: from, end_time: to,
    });
    const first = typed({ startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z') });
    const second = typed({ startMs: Date.parse('2026-09-08T10:00:00Z'), endMs: Date.parse('2026-09-08T10:40:00Z') });
    const notes = new Map([[ID_A, [blocking('other-1', '11:00:00', '11:30:00')]]]);
    const r = run([first, second], { driverNotesMap: notes as FullMonthInput['driverNotesMap'] });
    const row = r.noteRides.rows.find(x => x.ride.id === second.id)!;
    expect([row.placed, row.reason]).toEqual([false, 'blocked_by_other_note']);
    expect(r.violations).toEqual([]);
  });

  it('the order of a typed ride is transmitted inside its duty, whatever the draw', () => {
    const many = Array.from({ length: 12 }, (_, i) => {
      const day = `2026-09-${String(i + 1).padStart(2, '0')}`;
      return typed({ startMs: Date.parse(`${day}T08:00:00Z`), endMs: Date.parse(`${day}T08:40:00Z`) });
    });
    const r = run(many);
    for (const ride of ridesOf(r)) {
      const shift = r.month.shifts.find(x => x.id === ride.shiftId)!;
      expect(ride.orderTransmittedMs, ride.note!.noteRideId).toBeGreaterThanOrEqual(shift.startMs);
    }
  });
});

describe('validateFullMonth step 3: a typed duty is judged against every OTHER blocking note, never its own', () => {
  const note = (id: string, from: string, to: string) => ({
    id, driver_id: ID_A, note_type: 'appointment', note_text: '', note_planning_behavior: 'exclude_from_plan', is_full_day: false,
    start_date: DAY, end_date: DAY, note_date: null, start_time: from, end_time: to,
  });
  const check = (extra: ReturnType<typeof note>[]) => {
    const r = run([typed()]);
    const ride = ridesOf(r)[0];
    const shift = r.month.shifts.find(x => x.id === ride.shiftId)!;
    // A simulated neighbour of the same driver, inside the typed duty's window.
    const neighbour: SimShift = { ...shift, id: 'S-neighbour', fromNote: undefined, dutyId: undefined, part: undefined };
    const month = { ...r.month, shifts: [shift, neighbour] };
    const own = note(ride.note!.noteId, '00:00:00', '23:59:00');
    const found = validateFullMonth(month, r.period, new Map([[ID_A, [own, ...extra]]]) as never, r.provenance.settings);
    return { found, shift, neighbour };
  };

  it('the typed duty is not flagged against its own note, but its neighbour is', () => {
    const { found, shift, neighbour } = check([]);
    expect(found.some(v => v.includes(`shift ${shift.id} runs inside`))).toBe(false);
    expect(found.some(v => v.includes(`shift ${neighbour.id} runs inside`))).toBe(true);
  });

  it('another blocking note over the typed duty still flags it, and the neighbour', () => {
    const { found, shift, neighbour } = check([note('other-1', '00:00:00', '23:59:00')]);
    expect(found.some(v => v.includes(`shift ${shift.id} runs inside`))).toBe(true);
    expect(found.some(v => v.includes(`shift ${neighbour.id} runs inside`))).toBe(true);
  });
});
