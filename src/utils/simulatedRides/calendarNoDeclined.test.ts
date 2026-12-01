import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import type { GeoPoint, PoolAddress } from './types';

// Invented data only (public repository).
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 42651 Solingen, Deutschland`,
  lat: 51.1 + Math.floor(i / 8) * 0.0055,
  lon: 7.0 + (i % 8) * 0.0085,
}));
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
  rides: r.month.rides, shifts: r.month.shifts, days: r.days, revenue: r.revenue,
  violations: r.violations, refusals: r.refusals,
}, (key, value) => (DROPPED_KEYS.has(key) ? undefined : value))).digest('hex');

describe('a calendar month holds no declined order', () => {
  // Taken on the code before the declined-orders path was removed, with the
  // switch off: the removal must leave every ride, shift and figure as it was.
  const PINNED = '491d5b68b7ee043dea3897a5c43bd8a61eafba06c922c934df83347041a755fe';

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
