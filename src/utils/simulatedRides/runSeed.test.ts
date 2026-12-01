import { afterEach, describe, expect, it, vi } from 'vitest';
import { drawRunSeed } from './runSeed';
import { MAX_SETTINGS_SEED } from './settingsDraft';

const fill = (value: number) => vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((a: Uint32Array) => {
  a[0] = value;
  return a;
}) as typeof globalThis.crypto.getRandomValues);

describe('drawRunSeed', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stays inside the range the settings validator and the database accept, at both ends', () => {
    fill(0);
    expect(drawRunSeed()).toBe(0);
    vi.restoreAllMocks();
    fill(0xffff_ffff);
    expect(drawRunSeed()).toBe(MAX_SETTINGS_SEED);
  });

  it('always returns a safe non-negative integer within the bound', () => {
    for (let i = 0; i < 2000; i += 1) {
      const seed = drawRunSeed();
      expect(Number.isSafeInteger(seed)).toBe(true);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(MAX_SETTINGS_SEED);
    }
  });

  it('reads crypto and nothing else: two draws differ, and Math.random is never called', () => {
    const random = vi.spyOn(Math, 'random');
    const draws = new Set(Array.from({ length: 50 }, () => drawRunSeed()));
    expect(draws.size).toBeGreaterThan(40);
    expect(random).not.toHaveBeenCalled();
  });
});
