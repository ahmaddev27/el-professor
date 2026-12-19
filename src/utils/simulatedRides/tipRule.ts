import type { Rng } from './rng';

/**
 * The owner's tip rule for a simulated calendar month (18.12.2026, "سوي الصح").
 *
 * A driver's imported Uber tip for a day (or for a week Uber reported as one
 * row) is spread at random over that driver's completed rides of the day:
 * - every ride carries a whole number of euros from 0 to 10, never a fraction;
 * - no non-zero value twice for one driver on one day, as long as the day holds
 *   55 euros or less (1 + 2 + ... + 10); above that a value may repeat, but only
 *   as often as the euros need;
 * - only the whole euros are spread, rounded down. The cents, and any euros the
 *   rides cannot carry under those rules, are the remainder: shown on the
 *   Monatsabschluss, never put on a ride and never invented away.
 *
 * Pure and deterministic for a given Rng. The weeks code keeps `spreadTips`.
 */

export const MAX_TIP_EUROS = 10;
/** 1 + 2 + ... + 10: the most a day can carry with no value twice. */
export const DISTINCT_TIP_CEILING_EUROS = (MAX_TIP_EUROS * (MAX_TIP_EUROS + 1)) / 2;

export interface WholeEuroTipPlan {
  /** Whole euros spread over the rides. */
  euros: number;
  /** Imported cents not spread: the cents, and euros the rides cannot carry. */
  remainderCents: number;
  /** How often one non-zero value may appear; 1 means never twice. */
  repeatLimit: number;
}

/** The most `rides` rides can carry with each value 1..10 at most `repeat` times. */
function maxCarried(rides: number, repeat: number): number {
  let left = rides;
  let total = 0;
  for (let value = MAX_TIP_EUROS; value >= 1 && left > 0; value--) {
    const take = Math.min(repeat, left);
    total += value * take;
    left -= take;
  }
  return total;
}

export function wholeEuroTipPlan(importedCents: number, rides: number): WholeEuroTipPlan {
  const cents = Math.max(0, Math.trunc(importedCents));
  const wholeEuros = Math.floor(cents / 100);
  if (rides <= 0) return { euros: 0, remainderCents: cents, repeatLimit: 1 };
  if (wholeEuros <= DISTINCT_TIP_CEILING_EUROS) {
    const euros = Math.min(wholeEuros, maxCarried(rides, 1));
    return { euros, remainderCents: cents - euros * 100, repeatLimit: 1 };
  }
  const euros = Math.min(wholeEuros, MAX_TIP_EUROS * rides);
  let repeatLimit = 1;
  while (maxCarried(rides, repeatLimit) < euros) repeatLimit++;
  return { euros, remainderCents: cents - euros * 100, repeatLimit };
}

/** Every set of distinct values 1..10 of at most `size` members that sums to `euros`. */
function distinctSets(euros: number, size: number): number[][] {
  const sets: number[][] = [];
  for (let mask = 0; mask < 1 << MAX_TIP_EUROS; mask++) {
    const values: number[] = [];
    let total = 0;
    for (let bit = 0; bit < MAX_TIP_EUROS; bit++) {
      if (mask & (1 << bit)) {
        values.push(bit + 1);
        total += bit + 1;
      }
    }
    if (total === euros && values.length <= size) sets.push(values);
  }
  return sets;
}

/** Values for a day above 55 euros: start from the most the rides carry, take euros off at random. */
function repeatedValues(rng: Rng, rides: number, euros: number, repeatLimit: number): number[] {
  const values: number[] = [];
  for (let value = MAX_TIP_EUROS; value >= 1 && values.length < rides; value--) {
    for (let k = 0; k < repeatLimit && values.length < rides; k++) values.push(value);
  }
  const count = new Map<number, number>();
  for (const v of values) count.set(v, (count.get(v) ?? 0) + 1);
  let total = values.reduce((n, v) => n + v, 0);
  while (total > euros) {
    // The smallest non-zero value can always step down, so this never stalls.
    const movable = values
      .map((v, i) => ({ v, i }))
      .filter(({ v }) => v > 0 && (v === 1 || (count.get(v - 1) ?? 0) < repeatLimit));
    const { v, i } = movable[rng.int(0, movable.length - 1)];
    values[i] = v - 1;
    count.set(v, (count.get(v) ?? 0) - 1);
    if (v - 1 > 0) count.set(v - 1, (count.get(v - 1) ?? 0) + 1);
    total -= 1;
  }
  return values;
}

/** One whole-euro tip per ride, in the order of the rides given, summing to `plan.euros`. */
export function drawWholeEuroTips(rng: Rng, rides: number, plan: WholeEuroTipPlan): number[] {
  if (rides <= 0) return [];
  let values: number[];
  if (plan.repeatLimit === 1) {
    const sets = distinctSets(plan.euros, Math.min(rides, MAX_TIP_EUROS));
    values = [...sets[rng.int(0, sets.length - 1)]];
  } else {
    values = repeatedValues(rng, rides, plan.euros, plan.repeatLimit);
  }
  const tips = [...values, ...new Array<number>(rides - values.length).fill(0)];
  for (let i = tips.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [tips[i], tips[j]] = [tips[j], tips[i]];
  }
  return tips;
}

/** What a scope's tips break of the rule, read back from the tips alone; empty when they keep it. */
export function tipRuleProblems(tips: readonly number[], importedCents: number): string[] {
  const problems: string[] = [];
  const plan = wholeEuroTipPlan(importedCents, tips.length);
  const off = tips.filter(t => !Number.isInteger(t) || t < 0 || t > MAX_TIP_EUROS);
  if (off.length > 0) problems.push(`${off.length} tips not a whole euro from 0 to ${MAX_TIP_EUROS} (${off.slice(0, 3).join(', ')})`);
  const total = tips.reduce((n, t) => n + t, 0);
  if (total !== plan.euros) problems.push(`${total} euros on the rides, ${plan.euros} to spread`);
  const count = new Map<number, number>();
  for (const t of tips) if (t !== 0) count.set(t, (count.get(t) ?? 0) + 1);
  const repeated = [...count].filter(([, n]) => n > plan.repeatLimit);
  if (repeated.length > 0) {
    problems.push(`${repeated.map(([v, n]) => `${v} euros ${n} times`).join(', ')}; at most ${plan.repeatLimit}`);
  }
  return problems;
}
