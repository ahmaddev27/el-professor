import { describe, expect, it } from 'vitest';
import { createRng } from './rng';
import { allocateCents, toCents } from './figures';

describe('exact cents', () => {
  it('reads cents without rounding a real fraction away', () => {
    expect(toCents(1647.08)).toBe(164708);
    expect(toCents('0.10')).toBe(10);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(toCents(10.005)).toBeNull();
  });

  it('allocateCents always adds up exactly, never under the minimum', () => {
    const rng = createRng(5);
    for (let i = 0; i < 2000; i++) {
      const n = rng.int(1, 14);
      const weights = Array.from({ length: n }, () => 1 + rng.next() * 40);
      const total = rng.int(n * 500, n * 500 + 300_000);
      const shares = allocateCents(weights, total, 500)!;
      expect(shares.reduce((a, b) => a + b, 0)).toBe(total);
      expect(Math.min(...shares)).toBeGreaterThanOrEqual(500);
    }
    expect(allocateCents([1, 1], 999, 500)).toBeNull();
  });
});
