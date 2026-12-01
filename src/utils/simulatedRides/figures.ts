import type { Rng } from './rng';
import type { SimRide } from './types';

const DAY_MS = 86_400_000;

/**
 * Exact-cent helpers the calendar month still uses: day arithmetic, cents from a
 * stored amount, and the rule that spreads a driver-day's imported tips.
 */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Exact cents, or null when the amount has a fraction of a cent (never rounded). */
export function toCents(amount: number | string): number | null {
  const value = Number(amount);
  if (!Number.isFinite(value)) return null;
  const cents = Math.round(value * 100);
  return Math.abs(value * 100 - cents) < 1e-6 ? cents : null;
}

/**
 * Splits `total` cents over the weights: every share at least `min`, the shares
 * add up to `total` exactly, and the last share takes whatever the integer
 * division left. Null when the minimums do not fit.
 */
export function allocateCents(weights: readonly number[], total: number, min: number): number[] | null {
  const n = weights.length;
  if (n === 0 || total < n * min) return null;
  const spare = total - n * min;
  const sum = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map(w => min + Math.floor((spare * w) / sum));
  const used = shares.reduce((a, b) => a + b, 0);
  shares[n - 1] += total - used;
  return shares;
}

/**
 * Spreads a tip total, in integer cents, over some of the given completed
 * rides, exactly: the rides' tips add up to the total to the cent. The calendar
 * month spreads a driver-day's imported tips with it (reconciliation.ts).
 * Null, or a reason.
 */
export function spreadTips(rng: Rng, done: SimRide[], tip: number): string | null {
  if (tip === 0) return null;
  const count = Math.max(1, Math.min(done.length, Math.round(tip / 300), Math.floor(tip / 50)));
  const chosen = [...done].sort(() => rng.next() - 0.5).slice(0, count);
  const shares = allocateCents(chosen.map(() => 1), tip, Math.min(50, Math.floor(tip / count)));
  if (!shares) return 'the tips do not fit';
  chosen.forEach((r, i) => { r.tip = shares[i] / 100; });
  return null;
}
