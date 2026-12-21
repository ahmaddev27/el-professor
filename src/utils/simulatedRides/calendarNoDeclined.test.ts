import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import type { DriverPlanningFacts } from '../../lib/simulationInputsClient';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm } from './calendarForm';
import { calendarMonthInput } from './calendarRun';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

// Invented data only (public repository).
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '42651', city: 'Solingen', center: BASE });
const RANGE = { planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 } as const;
const DRIVERS: FullMonthDriver[] = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...RANGE },
  { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...RANGE },
];
const input = (over: Partial<FullMonthInput> = {}): FullMonthInput => ({
  year: 2026, month: 9, base: BASE, pool: POOL,
  vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TA1', type: 'Mietwagen' }],
  drivers: DRIVERS, driverNotesMap: new Map(), seed: 4711, shiftsPerVehicleDay: 3, ...over,
});

function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

// The always-zero declined counters left the result with the feature; dropping
// them by name keeps the fingerprint comparable across the removal.
const DROPPED_KEYS = new Set(['declined', 'declinedFeeCents']);

// Everything a calendar month draws or prices, leaving out the provenance (its
// settings echo changed with the removed fields, and the run id hashes it).
const fingerprint = (r: FullMonthResult): string => createHash('sha256').update(JSON.stringify({
  rides: (r.month.rides as { status: string }[]).filter(x => x.status !== 'declined'), shifts: r.month.shifts, days: r.days, revenue: r.revenue,
  violations: r.violations, refusals: r.refusals,
}, (key, value) => (DROPPED_KEYS.has(key) ? undefined : value))).digest('hex');

describe('a calendar month holds no declined order', () => {
  // Taken on the code before the declined-orders path was removed, with the
  // switch off: the removal must leave every ride, shift and figure as it was.
  // Moved 08.12.2026 (full-month/4.7.0: fare noise after the floor, a duty's first order after an
  // idle lead-in): every ride draw moves, so the fingerprint does.
  // Moved again 11.12.2026 (full-month/4.8.0): worked days no longer share one duration -
  // varyDurations redistributes each driver's planned minutes across the month (the owner's fix
  // for identical daily durations). The per-driver monthly total is conserved to the minute
  // (measured seed 4711: plan == worked == 4154 for both drivers, 0 refusals, 0 violations), and
  // only durations, ride draws, fares and times move. It is the new actual value, after that diff.
  // The 4.7.0 value it replaced was a7959212368509847938c70f624f1bea5184a3347f58bab7d0dfdc4560e6c98f.
  // Moved again 12.12.2026 (full-month/4.10.0: address spread - a pickup is drawn from a wider
  // ring of real addresses and the least-used of the candidates is chosen, so same-address
  // repeats fall away and every subsequent ride draw moves, moving the fingerprint. The 2-5 min
  // repositioning preference still bounds every leg and the conservation tests (fares, legs,
  // plan, monthly minutes) still pass; this is the new actual, after that diff. The 4.8.0 value
  // was 4cdadb18979c600c2d8f5b5051faef36f8efbaa9614912cdb4ed5374822698e2.
  // Moved again 14.12.2026 (full-month/4.14.0: zero address repeat - no address is used twice in the
  // month, so the pickup and dropoff of every ride come from addresses no earlier ride used, and every
  // ride draw, time and fare after the first moves with them). Read before re-pinning: the fingerprint
  // hashes rides, shifts, days and revenue, so it must move; violations and refusals stay empty here and
  // the conservation tests (plan == worked, fares, legs) still pass unedited. The 4.10.0 value was
  // 64afd1a144ac363588fbc3a23556419e4bd3304032109dbd6e58aa1cd55120b4.
  // Moved again 20.12.2026 (full-month/4.16.0: a capacity-bound full-week driver's duty lengths vary per ISO week instead of
  // repeating, so its rides move). The 4.14.0 value was 66bcae718930e756efe89cc21463aabdb119825254510b063f84819be644756a.
  const PINNED = '3f3e075afdb19c7debe43e71ebf93f0643eca2dd4af9a54ac2f1a474f33de631';

  it('a default month is byte-identical to the one the code drew before the removal', () => {
    expect(fingerprint(run())).toBe(PINNED);
  });

  it('the pin can fail: a different seed gives a different fingerprint', () => {
    expect(fingerprint(run({ seed: 4712 }))).not.toBe(PINNED);
  });

  it('no ride of any run is declined, and no id of the AB series exists', () => {
    for (const seed of [1, 4711, 2026]) {
      const r = run({ seed });
      expect((r.month.rides as { status: string }[]).some(x => x.status === 'declined')).toBe(false);
      expect(r.month.rides.some(x => (x.tripId ?? '').startsWith('AB'))).toBe(false);
    }
  });
});

// The path the screen takes: DEFAULT_CALENDAR_FORM through calendarRun.ts. That form
// had the declined switch ON (fee 6,00) until 01.12.2026, so on the old code this
// path drew declined orders that the settings-off path above never did.
describe('the screen\'s default form draws the same completed and cancelled rides as before', () => {
  // Obtained on commit 8b5cf69 (the code before the declined path went) in a separate
  // worktree with its own `npm ci`: the same args below, the old code's declined rides
  // (3 of 329 for this seed) filtered out of the rides, and the declined counters
  // dropped. Everything else, ride ids included, was compared as it came.
  // Moved 08.12.2026 (full-month/4.7.0), as PINNED above; the 8b5cf69 value was
  // af23f30cf612513a5bc732091b0d0c01a02166a78dd9b72e5e7bb18c9dcdbc13. The 4.7.0 value is this
  // code's own actual, no longer comparable with 8b5cf69.
  // Moved again 11.12.2026 (full-month/4.8.0: varyDurations varies worked-day durations, the
  // monthly total conserved), as PINNED above; the 4.7.0 value was
  // 5ab43744e0b65f61190b569012462ccc3819bbd4a3256be471739fd738e5dc1f.
  // Moved again 12.12.2026 (simulator simplification): DEFAULT_CALENDAR_FORM now starts each
  // Fahrtenbuch day at 00:00 (operatingDayStartHour '4' -> '0', the simulator OUTPUT only), so the
  // screen's rides bucket into plain calendar days and this UI fingerprint moves. The generator
  // core is unchanged - describe #1's PINNED above, taken over generateFullMonth directly, still
  // holds - and the forced-random share and returnToBase:false do not enter this hash (the share is
  // display-only, and this UI path has uber: null so study-mode stays off). The 4.8.0 value was
  // 03d3ddad05627286722808cfc727b63cb355a6ea125f9eecb91511b5ecc1b50c.
  // Moved again 12.12.2026 (full-month/4.10.0: address spread, as PINNED above; this UI path
  // runs the same generator core). The 12.12.2026 simplification value was
  // 9a9b0599190c6aff0f70b53a51e8898eefdc3d9cc3f516f8b2c55f917852a40b.
  // Moved again 14.12.2026 (full-month/4.14.0: zero address repeat, as PINNED above). The 4.10.0 value was
  // e6800f90c6b11658b4dfe9386f97f00d0569cb880df9b42cf97169cb03a80164.
  // Moved again 20.12.2026 (full-month/4.16.0: per-ISO-week varied duty lengths, as PINNED above). The 4.14.0 value was
  // d30d6553d496486d8090b6e682078192db1a11c67ba57811438c46164e0bca99.
  const UI_PINNED = '3bc31083d89a803cb05716f78fc7ea41fdd073d28bb8d925740e86423ac46bb7';
  const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const facts = (id: string): DriverPlanningFacts => ({ id,
    status: null, employment_type: null, allowed_weekdays: null, planning_enabled: true, work_window_start: null,
    work_window_end: null, is_full_day_available: null, planning_min_salary: 600, planning_max_salary: 1200,
    planning_hourly_rate: 13, salary_ratio: null, planning_target_salary: null, target_monthly_hours: null, max_monthly_hours: null,
  });

  function uiRun(seed: number): FullMonthResult {
    const form = parseCalendarForm(DEFAULT_CALENDAR_FORM);
    if (!form.ok) throw new Error('the default calendar form must parse');
    const out = generateFullMonth(calendarMonthInput({
      year: 2026, month: 9, seed, tenantId: 'company-a',
      base: { point: BASE, source: 'saved_point', label: 'Betriebssitz' },
      cars: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TA1', tuev: null }],
      carIds: ['11111111-1111-4111-8111-111111111111'],
      drivers: [{ id: ID_A, name: 'Fahrer Alpha' }, { id: ID_B, name: 'Fahrer Beta' }],
      events: { notes: new Map(), facts: new Map([[ID_A, facts(ID_A)], [ID_B, facts(ID_B)]]), checks: [], unavailability: [], uber: null, realTrips: null, tariffTrips: null, simulation: null },
      sourcing: { points: POOL, travel: undefined, provenance: null, estimate: true }, form,
    }));
    if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
    return out.result;
  }

  it('is byte-identical to the default-form month the code drew before the removal', () => {
    expect(fingerprint(uiRun(4711))).toBe(UI_PINNED);
  });

  it('the pin can fail: another seed gives another fingerprint', () => {
    expect(fingerprint(uiRun(4712))).not.toBe(UI_PINNED);
  });
});
