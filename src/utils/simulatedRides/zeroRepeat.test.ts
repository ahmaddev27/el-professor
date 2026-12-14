import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthInput } from './fullMonth';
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
