import { describe, expect, it } from 'vitest';

import { DEFAULT_OPTIONS, runShift, type Context, type PlannedShift } from './generator';
import { createRng } from './rng';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * Review of 26.12.2026, part 5, point 17. Invented data throughout.
 *
 * A must-include stop of zero minutes (10:00 to 10:00) whose previous ride ends exactly at its instant is not longer
 * than the cursor. Before the fix `cross()` returned before it marked the stop as crossed, so the next order could be
 * transmitted during that previous ride, before the stop, and the read-back refused the month.
 *
 * The ride that ends exactly at the stop is found as a fixed point: the stop is put at the end of the last ride before
 * it, and the shift is drawn again with the same seed, until the last ride before the stop ends at its instant.
 *
 * Mutation control: `afterStop = true;` moved back behind `if (stop.endMs <= cursor) return;` in `runShift`'s
 * `cross()` (generator.ts): "the next order is not earlier than a zero-minute stop" fails.
 */
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(600, { center: BASE });
const START = Date.parse('2026-09-08T08:00:00+02:00');
const END = Date.parse('2026-09-08T14:00:00+02:00');
const OWNER = { shiftId: 's-17', vehicle: { plate: 'XX-Z17', type: 'Mietwagen' }, driver: { name: 'Fahrer Zulu', id: 'zzzzzzzz-zzzz-4zzz-8zzz-zzzzzzzzzzzz' } };

const contextOf = (seed: number): Context => ({
  rng: createRng(seed),
  opts: DEFAULT_OPTIONS,
  base: BASE,
  pool: POOL,
  usedTransmits: new Set(),
  maxWaitSeconds: 30 * 60,
});
const planWith = (atMs: number): PlannedShift => ({
  vehicle: OWNER.vehicle, startMs: START, plannedEndMs: END, operatingDay: '2026-09-08', stops: [{ startMs: atMs, endMs: atMs }],
});

/** The stop's instant at which the last ride before it ends exactly there, or null when the draws give none. */
function fixedPoint(seed: number): number | null {
  let atMs = Date.parse('2026-09-08T11:00:00+02:00');
  for (let k = 0; k < 60; k++) {
    const run = runShift(contextOf(seed), planWith(atMs), OWNER);
    const before = (run?.rides ?? []).filter(r => r.status === 'completed' && (r.endMs as number) <= atMs);
    if (before.length === 0) return null;
    const last = Math.max(...before.map(r => r.endMs as number));
    if (last === atMs) return atMs;
    atMs = last;
  }
  return null;
}

describe('point 17: a stop of zero minutes right at the end of a ride', () => {
  it('the next order is not earlier than a zero-minute stop', () => {
    let reached = 0;
    const early: string[] = [];
    for (let seed = 1; seed <= 40; seed++) {
      const atMs = fixedPoint(seed);
      if (atMs === null) continue;
      reached += 1;
      const run = runShift(contextOf(seed), planWith(atMs), OWNER);
      const after = (run?.rides ?? []).filter(r => r.status === 'completed' && (r.startMs as number) >= atMs);
      for (const r of after) if (r.orderTransmittedMs < atMs) early.push(`seed ${seed}: order ${new Date(r.orderTransmittedMs).toISOString()} before ${new Date(atMs).toISOString()}`);
    }
    // The case is reached, or the test measures nothing.
    expect(reached).toBeGreaterThan(10);
    expect(early).toEqual([]);
  }, 120_000);
});
