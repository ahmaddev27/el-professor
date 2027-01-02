import { beforeAll, describe, expect, it } from 'vitest';
import { findBlockingNote } from '../driverNoteValidation';
import type { StructuredNote } from '../monatsplanungPhase3';
import {
  CALENDAR_MAX_WAIT_SECONDS,
  FULL_MONTH_GENERATOR_VERSION,
  generateFullMonth,
  noRidesReason,
  type FullMonthDriver,
  type FullMonthInput,
  type FullMonthResult,
} from './fullMonth';
import type { DriverMonthPlan } from './driverMonthPlan';
import { DEFAULT_OPTIONS } from './generator';
import { DEFAULT_SIMULATION_TENANT_SETTINGS } from './tenantSettings';
import type { GeoPoint, PoolAddress, SimRide } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

// Everything below is invented: public repository, no real person, plate or address.
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '42651', city: 'Solingen', center: BASE });
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TA1', type: 'Mietwagen' },
  { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TA2', type: 'Mietwagen' },
];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
// Round 8: a driver is planned from his hours range (min/max salary over the
// hourly rate), so every fixture driver carries one: 600-1200 EUR at 13 EUR/h.
const RANGE = { planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 } as const;
const DRIVERS: FullMonthDriver[] = [
  { id: ID_A, name: 'Fahrer Alpha', ...RANGE },
  { id: ID_B, name: 'Fahrer Beta', ...RANGE },
  { id: ID_C, name: 'Fahrer Gamma', ...RANGE },
];

const note = (over: Partial<StructuredNote> & { driver_id: string }): StructuredNote => ({
  id: `note-${over.driver_id.slice(0, 2)}`,
  note_type: 'Urlaub',
  note_text: 'Testnotiz',
  note_planning_behavior: 'exclude_from_plan',
  is_full_day: true,
  start_date: null,
  end_date: null,
  note_date: null,
  start_time: null,
  end_time: null,
  ...over,
});

const input = (over: Partial<FullMonthInput> = {}): FullMonthInput => ({
  year: 2026,
  month: 9,
  base: BASE,
  pool: POOL,
  vehicles: VEHICLES,
  drivers: DRIVERS,
  driverNotesMap: new Map(),
  seed: 4711,
  shiftsPerVehicleDay: 3,
  ...over,
});

function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const ymd = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

// Independent of validateFullMonth: absolute milliseconds, grouped by id, so the
// check does not run the code under test.
function overlapsBy(rides: readonly SimRide[], key: (r: SimRide) => string): string[] {
  const groups = new Map<string, SimRide[]>();
  for (const r of rides) {
    if (r.startMs === null || r.endMs === null) continue;
    groups.set(key(r), [...(groups.get(key(r)) ?? []), r]);
  }
  const out: string[] = [];
  for (const [k, list] of groups) {
    const sorted = [...list].sort((a, b) => (a.startMs as number) - (b.startMs as number));
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i].startMs as number) < (sorted[i - 1].endMs as number)) out.push(k);
    }
  }
  return out;
}

describe('every day of the month is present', () => {
  const cases: [string, number, number, number][] = [
    ['31-day month', 2026, 10, 31],
    ['30-day month', 2026, 9, 30],
    ['February of a leap year', 2028, 2, 29],
    ['February of a non-leap year', 2026, 2, 28],
  ];
  it.each(cases)('%s', (_n, year, month, count) => {
    const r = run({ year, month });
    expect(r.period).toHaveLength(count);
    expect(r.days).toHaveLength(count);
    expect(r.days[0].day).toBe(ymd(year, month, 1));
    expect(r.days[count - 1].day).toBe(ymd(year, month, count));
    expect(r.days.map(d => d.day)).toEqual(r.period.map(d => d.day));
  });
});

describe('zero-ride days', () => {
  let r: FullMonthResult;
  beforeAll(() => {
    // Nobody works Saturday or Sunday, so the weekends are guaranteed empty.
    const weekdays = DRIVERS.map(d => ({ ...d, allowed_weekdays: [1, 2, 3, 4, 5] }));
    r = run({ drivers: weekdays });
  });

  it('are present, flagged, and carry no ride', () => {
    const zero = r.days.filter(d => d.zeroRideDay);
    expect(zero.length).toBeGreaterThan(0);
    expect(zero.length).not.toBe(r.days.length);
    for (const d of zero) {
      expect(d.rides).toBe(0);
      expect(d.shifts).toBe(0);
    }
    expect(r.days).toHaveLength(30);
  });

  it('every weekend day of the month is one of them', () => {
    const weekend = r.days.filter(d => d.isoWeekday >= 6);
    expect(weekend.length).toBe(8);
    expect(weekend.every(d => d.zeroRideDay)).toBe(true);
  });

  it('a day with rides is not flagged', () => {
    for (const d of r.days.filter(x => x.rides > 0)) expect(d.zeroRideDay).toBe(false);
    expect(r.days.some(d => d.rides > 0)).toBe(true);
  });
});

describe('no ride during a driver unavailability', () => {
  const idsOf = (r: FullMonthResult) => r.month.shifts.map(s => s.driver.id as string);

  it('a full-day note range keeps the driver off those days, and the refusal is recorded', () => {
    const notes = new Map([
      [ID_A, [note({ driver_id: ID_A, start_date: '2026-09-07', end_date: '2026-09-20' })]],
    ]);
    const r = run({ driverNotesMap: notes });
    expect(r.month.shifts.length).toBeGreaterThan(0);
    for (const s of r.month.shifts) expect(findBlockingNote(s.driver.id as string, s.startMs, s.endMs, notes)).toBeNull();
    expect(r.violations).toEqual([]);
    expect(r.refusals.some(x => x.reason === 'driver_blocked_by_note' && x.driverId === ID_A)).toBe(true);
    // Not vacuous: the same driver does work outside the range.
    expect(idsOf(r)).toContain(ID_A);
  });

  it('a timed note blocks only its window; the driver still works outside it', () => {
    const notes = new Map([
      [
        ID_A,
        [note({
          driver_id: ID_A, is_full_day: false, start_date: '2026-09-01', end_date: '2026-09-30',
          start_time: '06:00', end_time: '12:00', note_type: 'Arzttermin',
        })],
      ],
    ]);
    const r = run({ driverNotesMap: notes });
    for (const s of r.month.shifts) expect(findBlockingNote(s.driver.id as string, s.startMs, s.endMs, notes)).toBeNull();
    // Independent restatement of the window in local wall time.
    for (const s of r.month.shifts.filter(x => x.driver.id === ID_A)) {
      for (let d = 1; d <= 30; d++) {
        const from = new Date(2026, 8, d, 6, 0).getTime();
        const to = new Date(2026, 8, d, 12, 0).getTime();
        expect(s.startMs < to && s.endMs > from).toBe(false);
      }
    }
    expect(r.violations).toEqual([]);
    // Round 8: the note cuts the driver's window in his plan before any shift
    // is drawn, so it shapes the day rather than refusing an attempt.
    const alpha = r.driverPlans.find(p => p.driverId === ID_A)!;
    expect(alpha.days.some(d => d.status === 'planned' && d.blockingNote?.type === 'Arzttermin')).toBe(true);
    expect(idsOf(r)).toContain(ID_A);
  });

  it('a "neutral" note blocks nothing', () => {
    const notes = new Map([
      [ID_A, [note({ driver_id: ID_A, note_planning_behavior: 'neutral', start_date: '2026-09-01', end_date: '2026-09-30' })]],
    ]);
    const r = run({ driverNotesMap: notes });
    expect(r.refusals.some(x => x.reason === 'driver_blocked_by_note')).toBe(false);
  });
});

describe('no operating capacity means no rides, with a reason', () => {
  it('no vehicle', () => {
    const r = run({ vehicles: [] });
    expect(r.month.rides).toHaveLength(0);
    expect(r.days.every(d => d.zeroRideDay)).toBe(true);
    expect(r.days).toHaveLength(30);
    expect(r.refusals.filter(x => x.reason === 'no_vehicle_in_fleet')).toHaveLength(30);
  });

  it('no driver', () => {
    const r = run({ drivers: [] });
    expect(r.month.rides).toHaveLength(0);
    expect(r.refusals.filter(x => x.reason === 'no_driver_in_pool')).toHaveLength(30);
  });

  it('every driver switched off in planning', () => {
    const r = run({ drivers: DRIVERS.map(d => ({ ...d, planning_enabled: false })) });
    expect(r.month.rides).toHaveLength(0);
    expect(r.refusals.filter(x => x.reason === 'no_driver_in_pool')).toHaveLength(30);
  });

  it('a weekend-only driver works weekends only', () => {
    const r = run({ drivers: [{ id: ID_A, name: 'Fahrer Alpha', allowed_weekdays: [6, 7], ...RANGE }] });
    expect(r.month.shifts.length).toBeGreaterThan(0);
    const weekdayOf = new Map(r.days.map(d => [d.day, d.isoWeekday]));
    for (const s of r.month.shifts) expect([6, 7]).toContain(weekdayOf.get(s.operatingDay));
    expect(r.refusals.some(x => x.reason === 'driver_weekday_not_allowed')).toBe(true);
  });
});

describe('a healthy month', () => {
  let r: FullMonthResult;
  beforeAll(() => {
    r = run();
  });

  it('has no violations and rides exist', () => {
    expect(r.month.rides.length).toBeGreaterThan(50);
    expect(r.violations).toEqual([]);
  });

  it('no driver and no vehicle holds two overlapping rides (checked independently)', () => {
    expect(overlapsBy(r.month.rides, x => x.driver.id as string)).toEqual([]);
    expect(overlapsBy(r.month.rides, x => x.vehicle.plate)).toEqual([]);
  });

  it('every orderTransmittedMs is unique', () => {
    const all = r.month.rides.map(x => x.orderTransmittedMs);
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('the wait for the next order (owner, 27.11.2026)', () => {
  // A waiting leg is due when the order comes, so its slack is the wait plus under a second of jitter.
  const waits = (x: FullMonthResult): number[] => x.repositioning
    .filter(l => l.purpose === 'to_waiting_position' && l.slackSeconds !== null)
    .map(l => l.slackSeconds as number);

  it('is at most 30 minutes in a calendar month, and still spread out below it', () => {
    const all = [run({ seed: 11 }), run({ seed: 12 }), run({ seed: 13 })].flatMap(waits);
    expect(all.length).toBeGreaterThan(200);
    expect(Math.max(...all)).toBeLessThanOrEqual(CALENDAR_MAX_WAIT_SECONDS + 1);
    // The log-normal tail still reaches the cap, so the ceiling is binding rather than decorative.
    expect(all.filter(w => w > CALENDAR_MAX_WAIT_SECONDS - 60).length).toBeGreaterThan(5);
    expect(all.filter(w => w < 10 * 60).length).toBeGreaterThan(all.length / 3);
  });

  it('is named in the generator version, so an older month never shares a run id with a newer one', () => {
    // 4.4.0 since 01.12.2026: the fare tariff is measured from the company's real trips.
    // 4.5.0 since 03.12.2026: notes in the simulator (rejected = review, clipped to the period, two conflict rows, provenance counts).
    // 4.6.0 since 07.12.2026: a note's vehicle binds the driver's operating day. A month with no binding draws the same rides as 4.5.0 (vehicleBinding.test.ts, calendarNoDeclined pins).
    // 4.7.0 since 08.12.2026: fare noise after the floor; a duty's first order comes after an idle lead-in (every ride id and hash moves).
    // 4.8.0 since 11.12.2026: a driver's daily shift durations vary across the month (seeded redistribution within a band of each day's share), conserving the driver's monthly total and the week caps; before it every worked day had an identical duration (every ride id and hash moves).
    // 4.10.0 since 12.12.2026: pickups spread over the least-used near address (every calendar ride moves).
    // 4.11.0 since 13.12.2026: the fares show the gross, Umsatz / (1 - r), with fewer rides (grossUpMonth.test.ts). A month without a share setting draws the same rides as 4.10.0.
    // 4.13.0 (#524): a timed breakdown, control or accident note blocks its driver in its window (simulator only).
    // 4.12.0 since 13.12.2026: a grossed-up month reaches its count, and sheet 4 sets the fares against the gross. A month without the gross-up draws the same rides as 4.11.0.
    // 4.15.0 since 18.12.2026: a note's time places a ride at its minute; tips are whole euros (4.14.0: zero address repeat).
    // 4.16.0 since 20.12.2026: a driver whose weekly availability exceeds the 2880-min legal cap gets per-ISO-week varied duty lengths (up to each day's own 480-min cap) instead of equal ~411-min days; each ISO-week sum and the monthly total are conserved, so a capacity-bound full-week driver's shifts stop repeating (driverMonthPlan varyDurations).
    // 4.20.0: an embedded real trip is reported only when simulated rides connect to its pickup and drop-off.
    expect(FULL_MONTH_GENERATOR_VERSION).toBe('full-month/4.20.0');
    expect(CALENDAR_MAX_WAIT_SECONDS).toBe(1_800);
  });
});

describe('determinism', () => {
  const fingerprint = (r: FullMonthResult) =>
    JSON.stringify({
      rides: r.month.rides.map(x => [x.status, x.driver.id, x.vehicle.plate, x.orderTransmittedMs, x.startMs, x.endMs, x.fare, x.tip]),
      fare: r.revenue.fareCents,
    });
  it('same input and seed give an identical month; another seed does not', () => {
    const a = run({ seed: 99 });
    const b = run({ seed: 99 });
    const c = run({ seed: 100 });
    expect(fingerprint(a)).toBe(fingerprint(b));
    expect(fingerprint(a)).not.toBe(fingerprint(c));
  });
});

describe('provenance', () => {
  it('records what built the month', () => {
    const notes = new Map([[ID_A, [note({ driver_id: ID_A, start_date: '2026-09-02', end_date: '2026-09-02' })]]]);
    const r = run({ seed: 7, driverNotesMap: notes, options: { tipShare: 0.3 }, settings: { cancellationFeeCents: 700 } });
    const p = r.provenance;
    expect(p.generatorVersion).toBe(FULL_MONTH_GENERATOR_VERSION);
    expect(p).toMatchObject({ seed: 7, year: 2026, month: 9, inputSource: 'period_driven', simulated: true, shiftsPerVehicleDay: 3 });
    expect(p.settings).toEqual({ ...DEFAULT_SIMULATION_TENANT_SETTINGS, cancellationFeeCents: 700 });
    expect(p.options).toEqual({ ...DEFAULT_OPTIONS, tipShare: 0.3 });
    expect(p.inputs).toEqual({
      drivers: 3, vehicles: 2, addressPool: POOL.length, driversWithNotes: 1, structuredNotes: 1, werkstattChecks: 0,
      vehicleUnavailability: 0, driversPlanned: 3, uberDays: 0, uberPeriods: 0,
    });
  });
});

describe('refusals of the input', () => {
  it('a month out of range', () => {
    for (const month of [0, 13, 1.5]) {
      expect(generateFullMonth(input({ month }))).toEqual({ ok: false, failure: { kind: 'month_out_of_range' } });
    }
  });

  it('bad settings', () => {
    expect(generateFullMonth(input({ settings: { cancellationFeeCents: 6.5 } }))).toEqual({
      ok: false, failure: { kind: 'settings', problem: 'cancellation_fee_not_whole_cents' },
    });
    expect(generateFullMonth(input({ settings: { timeZone: 'Mars/Olympus' } }))).toEqual({
      ok: false, failure: { kind: 'settings', problem: 'time_zone_unknown' },
    });
  });

  it('an address pool that is too small', () => {
    expect(generateFullMonth(input({ pool: POOL.slice(0, 7) }))).toEqual({ ok: false, failure: { kind: 'address_pool_too_small' } });
  });

  // owner, 21.12.2026: no driver has a usable hours range (a customer company had six
  // drivers with no Stundenlohn and no Gehaltsspanne), so the month produces no
  // completed ride and calibration cannot run. Refuse with a clear reason rather
  // than throwing the English string out of calibrateTariffToTarget.
  it('a study-mode month with no usable driver is refused, not thrown', () => {
    const bare: FullMonthDriver[] = [
      { id: ID_A, name: 'Fahrer Alpha' },
      { id: ID_B, name: 'Fahrer Beta' },
    ];
    expect(generateFullMonth(input({ drivers: bare, studyMode: { enabled: true, targetUmsatzCents: 2_317_680 } }))).toEqual({
      ok: false,
      failure: { kind: 'no_simulated_rides', reason: 'driver_configuration' },
    });
  });
});

describe('the share (29.11.2026: D1 only)', () => {
  it('the result carries no share of its own on the simulated fares, and the settings no switch for one', () => {
    const r = run();
    expect(Object.keys(r)).not.toContain('share');
    expect(Object.keys(r)).not.toContain('basis');
    expect(Object.keys(r.provenance.settings).sort()).toEqual(Object.keys(DEFAULT_SIMULATION_TENANT_SETTINGS).sort());
    expect(Object.keys(r.provenance.settings).filter(k => /revenueshare|basisincludes/i.test(k))).toEqual([]);
  });
});

describe('study mode (owner, 02.12.2026): one set of fares for every reader', () => {
  const completedFareCents = (r: FullMonthResult) =>
    r.month.rides.filter(x => x.status === 'completed').reduce((sum, x) => sum + Math.round(x.fare * 100), 0);

  it('the revenue and the reconciliation read the scaled fares, which land within rounding of the target', () => {
    const plain = run({ seed: 99 });
    // Twice the plain sum plus a remainder, so the factor is neither 1 nor a round number.
    const target = completedFareCents(plain) * 2 + 37;
    const r = run({ seed: 99, studyMode: { enabled: true, targetUmsatzCents: target } });
    const scaled = completedFareCents(r);
    expect(r.provenance.studyMode).toMatchObject({ enabled: true, targetUmsatzCents: target });
    expect(scaled).not.toBe(completedFareCents(plain));
    // Each ride is rounded on its own, so the sum lands within a cent per ride of the target.
    expect(Math.abs(scaled - target)).toBeLessThanOrEqual(r.month.rides.length);
    expect(r.revenue.fareCents).toBe(scaled);
    expect(r.financial.days.reduce((sum, d) => sum + d.simulatedFareCents, 0)).toBe(scaled);
  });

  it('off, nothing moves', () => {
    const plain = run({ seed: 99 });
    const r = run({ seed: 99, studyMode: { enabled: false, targetUmsatzCents: 123456 } });
    expect(completedFareCents(r)).toBe(completedFareCents(plain));
    expect(r.provenance.studyMode).toMatchObject({ enabled: false, scaleFactor: null });
  });
});

// owner, 23.12.2026: a company whose drivers carry a full hours range saw
// "no driver hours" because every Uber-active driver-day already held a real
// trip (the Uber pull fills the Fahrtenbuch), so no day was left to simulate.
// The refusal now says which of the two it was, with the day counts.
describe('why a study-mode month produced no ride', () => {
  const plan = (
    notPlannedReason: DriverMonthPlan['notPlannedReason'],
    statuses: readonly string[] = [],
    planned = false,
  ): DriverMonthPlan => ({
    planned,
    notPlannedReason,
    days: statuses.map(status => ({ status })),
  }) as unknown as DriverMonthPlan;

  it('a planned driver means something else stopped the month', () => {
    expect(noRidesReason([plan(null, ['planned'], true), plan('no_eligible_day', ['real_trips'])])).toEqual({ reason: 'other' });
  });

  it('every candidate without an open day: real trips, no Uber earnings and the rest are counted', () => {
    expect(noRidesReason([
      plan('no_eligible_day', ['real_trips', 'real_trips', 'no_uber_activity', 'weekday_not_allowed']),
      plan('no_eligible_day', ['real_trips', 'absent', 'no_uber_activity', 'window_too_short']),
      plan('inactive', ['driver_not_planned', 'driver_not_planned']),
    ])).toEqual({ reason: 'no_open_day', days: { realTrips: 3, noUberActivity: 2, other: 3 } });
  });

  it('every candidate without a usable hours range is the configuration', () => {
    expect(noRidesReason([plan('configuration_required'), plan('configuration_required')])).toEqual({ reason: 'driver_configuration' });
  });

  it('no candidate at all (only inactive or not planned drivers) stays the configuration', () => {
    expect(noRidesReason([plan('inactive'), plan('planning_disabled')])).toEqual({ reason: 'driver_configuration' });
    expect(noRidesReason([])).toEqual({ reason: 'driver_configuration' });
  });

  it('a mix of missing configuration and missing days is neither alone', () => {
    expect(noRidesReason([plan('configuration_required'), plan('no_eligible_day', ['real_trips'])])).toEqual({ reason: 'other' });
  });

  it('a month whose every driver-day holds a real trip is refused as no_open_day, not as missing hours', () => {
    const days = new Set(Array.from({ length: 30 }, (_, i) => ymd(2026, 9, i + 1)));
    const realTripDays = new Map(DRIVERS.map(d => [d.id, days] as const));
    const out = generateFullMonth(input({ realTripDays, studyMode: { enabled: true, targetUmsatzCents: 2_317_680 } }));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.failure).toMatchObject({ kind: 'no_simulated_rides', reason: 'no_open_day' });
    if (out.failure.kind !== 'no_simulated_rides' || !out.failure.days) throw new Error('days missing');
    expect(out.failure.days.realTrips).toBeGreaterThan(0);
    expect(out.failure.days.noUberActivity).toBe(0);
  });
});
