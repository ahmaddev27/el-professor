import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthInput } from './fullMonth';
import { ESTIMATE_TRAVEL_MODEL, type TravelModel } from './travelModel';
import type { GeoPoint } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * No address twice in a calendar month (14.12.2026, owner: "no address repeats in the simulated
 * Fahrtenbuch, ever"). Everything below is invented: Teststraße labels around a point that is nobody's.
 */
const BASE: GeoPoint = { lat: 51.0, lon: 10.0 };
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111101', plate: 'XX-ZR-1', type: 'Limousine', tuev_gueltig_bis: '2027-04-30' },
  { id: '11111111-1111-4111-8111-111111111102', plate: 'XX-ZR-2', type: 'Limousine', tuev_gueltig_bis: '2027-04-30' },
];
const DRIVERS = [1, 2, 3].map(n => ({
  id: `22222222-2222-4222-8222-22222222220${n}`, name: `Fahrer ${n}`, planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13,
}));

const input = (over: Partial<FullMonthInput>): FullMonthInput => ({
  year: 2026, month: 10, base: BASE, pool: syntheticPool(2500, { center: BASE }), vehicles: VEHICLES, drivers: DRIVERS,
  driverNotesMap: new Map(), seed: 20261214, settings: {}, ...over,
});

describe('a calendar month draws its addresses without replacement', () => {
  it.each([1, 2, 3])('seed %i: no label is the pickup or dropoff of two places in the month, cancelled orders included', seed => {
    const out = generateFullMonth(input({ seed }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const rides = out.result.month.rides;
    expect(rides.filter(r => r.status === 'completed').length).toBeGreaterThan(100);
    expect(rides.some(r => r.status === 'cancelled')).toBe(true);
    const used = rides.flatMap(r => [r.pickup.label, r.dropoff.label]);
    const repeated = used.filter((label, i) => used.indexOf(label) !== i);
    expect(repeated).toEqual([]);
    expect(out.result.violations).toEqual([]);
  });

  it('refuses a month the pool cannot cover instead of finishing it with a repeat', () => {
    const out = generateFullMonth(input({ pool: syntheticPool(150, { center: BASE }) }));
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.failure.kind).toBe('address_pool_too_small');
  });

  it('a larger pool changes which addresses are used, not the month\'s money or hours', () => {
    const small = generateFullMonth(input({ pool: syntheticPool(2500, { center: BASE }) }));
    const large = generateFullMonth(input({ pool: syntheticPool(3500, { center: BASE }) }));
    expect(small.ok && large.ok).toBe(true);
    if (!small.ok || !large.ok) return;
    expect(large.result.month.shifts.length).toBe(small.result.month.shifts.length);
  });
});

/** The estimate model, counting every leg it is asked for. */
function countingModel(): { travel: TravelModel; calls: () => number } {
  let n = 0;
  const travel: TravelModel = {
    ...ESTIMATE_TRAVEL_MODEL,
    drive: (from, to, hour) => { n += 1; return ESTIMATE_TRAVEL_MODEL.drive(from, to, hour); },
    ride: (from, to, hour) => { n += 1; return ESTIMATE_TRAVEL_MODEL.ride(from, to, hour); },
  };
  return { travel, calls: () => n };
}

/**
 * A month the pool cannot cover is refused whatever the later days would draw, so
 * nothing after the shift that ran out may be built (16.12.2026). On the screen the
 * page asks again with a larger routed set after each refusal, and a refused month
 * that went on to its last day cost as much as a month that fits, every time.
 * Mutation controls: remove the two `break`s in `runFullMonth` and the first test
 * fails (the refused month asks for more legs than the month that fits); return
 * the full pass again after a refused count in `generateFullMonth` and the second
 * fails (twice the legs).
 */
describe('a refused month stops where the pool ran out', () => {
  it('asks for far fewer legs than the same month on a pool that covers it, and is refused exactly as before', () => {
    const covered = countingModel();
    expect(generateFullMonth(input({ travel: covered.travel })).ok).toBe(true);
    const refused = countingModel();
    const out = generateFullMonth(input({ pool: syntheticPool(150, { center: BASE }), travel: refused.travel }));
    expect(out.ok === false && out.failure.kind).toBe('address_pool_too_small');
    expect(refused.calls()).toBeGreaterThan(0);
    expect(refused.calls()).toBeLessThan(covered.calls() / 10);
  });

  it('a grossed-up month whose first count is refused is not built a second time', () => {
    const small = syntheticPool(150, { center: BASE });
    const plain = countingModel();
    const plainOut = generateFullMonth(input({ pool: small, travel: plain.travel }));
    const grossed = countingModel();
    const grossedOut = generateFullMonth(input({
      pool: small,
      travel: grossed.travel,
      studyMode: { enabled: true, targetUmsatzCents: 2_000_000 },
      shareSetting: { mode: 'fixed', percent: 30 },
    }));
    expect(grossedOut).toEqual(plainOut);
    expect(grossedOut.ok === false && grossedOut.failure.kind).toBe('address_pool_too_small');
    expect(grossed.calls()).toBe(plain.calls());
  });
});

/**
 * How far a refused month got (16.12.2026): the addresses it had used and the share of
 * the month's planned duty minutes it had reached when the pool ran out. The page reads
 * the two to ask at once for a routed set the whole month can use, instead of growing it
 * a step at a time and routing every step from the start. The page routes an even draw
 * of one town's addresses, so the refused pools below are even draws of the town the
 * month fits in (a smaller `syntheticPool` would be a smaller town, with shorter rides).
 * Mutation control: report a share of 1 (the addresses used alone) and the first test and both estimates fail; the pool of 7 never reaches a shift and passes either way.
 * A share of the calendar days reached instead of the planned minutes stays inside the
 * band on this even month, so these tests do not tell the two apart; minutes are used
 * because a month whose drivers work unevenly is not even.
 */
describe('a refused month says how far the pool carried it', () => {
  const TOWN = syntheticPool(2500, { center: BASE });
  // An even draw of the town in a fixed hash order, as the page draws its routed set.
  const drawOf = (n: number) => TOWN
    .map((address, i) => ({ address, order: Math.imul(i + 1, 2654435761) >>> 0 }))
    .sort((a, b) => a.order - b.order)
    .slice(0, n)
    .map(d => d.address);
  const usedLabels = (rides: { pickup: { label: string }; dropoff: { label: string } }[]): number =>
    new Set(rides.flatMap(r => [r.pickup.label, r.dropoff.label])).size;

  it('reports the addresses used and the share of the planned minutes reached', () => {
    const out = generateFullMonth(input({ pool: drawOf(250) }));
    expect(out.ok).toBe(false);
    if (out.ok || out.failure.kind !== 'address_pool_too_small') return;
    const reached = out.failure.reached;
    expect(reached).toBeDefined();
    if (!reached) return;
    expect(reached.labels).toBeGreaterThan(0);
    expect(reached.labels).toBeLessThanOrEqual(250);
    expect(reached.plannedShare).toBeGreaterThan(0);
    expect(reached.plannedShare).toBeLessThan(1);
  });

  it('a pool too small to start with reports nothing reached', () => {
    expect(generateFullMonth(input({ pool: syntheticPool(7, { center: BASE }) }))).toEqual({ ok: false, failure: { kind: 'address_pool_too_small' } });
  });

  it.each([250, 600])('the addresses used over the share reached estimate the month on the whole town (a draw of %i)', size => {
    const covered = generateFullMonth(input({ pool: TOWN }));
    expect(covered.ok).toBe(true);
    if (!covered.ok) return;
    const needed = usedLabels(covered.result.month.rides);
    const out = generateFullMonth(input({ pool: drawOf(size) }));
    if (out.ok || out.failure.kind !== 'address_pool_too_small' || !out.failure.reached) throw new Error('expected a refusal that says how far it got');
    const estimate = out.failure.reached.labels / out.failure.reached.plannedShare;
    expect(estimate).toBeGreaterThan(needed * 0.85);
    expect(estimate).toBeLessThan(needed * 1.2);
  });
});
