import { describe, expect, it } from 'vitest';
import { createRng } from './rng';
import {
  DISTINCT_TIP_CEILING_EUROS,
  MAX_TIP_EUROS,
  drawWholeEuroTips,
  tipRuleProblems,
  wholeEuroTipPlan,
} from './tipRule';

/**
 * The owner's rule of 18.12.2026 for a simulated month's tips: the day's Uber
 * tip is spread at random over the driver's rides of that day, every ride a
 * whole number of euros from 0 to 10, and no non-zero value twice for one
 * driver on one day. Only the whole euros are spread; the cents, and any euros
 * the rides cannot carry under those rules, are shown as a remainder.
 *
 * Mutation controls, each run by hand against `tipRule.ts` and seen to fail here:
 * - `MAX_TIP_EUROS` 10 -> 11: "never more than 10" and the 12/6 example fail.
 * - `Math.floor` -> `Math.round` in the euro count: the 299-cent plan fails.
 * - the 55-euro line `<=` -> `<`: 55 euros over 6 rides reads 55 with a repeat limit of 3.
 * - the distinct cap dropped (euros = min(E, 10 n) below 55): 20 euros over 2 rides reads 20.
 * - the shuffle removed: "the zeros are not always last" fails.
 * - the repeat count in `tipRuleProblems` skipped: the repeated-value control passes as clean.
 */

const sum = (xs: readonly number[]) => xs.reduce((n, x) => n + x, 0);
const nonZero = (xs: readonly number[]) => xs.filter(x => x !== 0);
const maxRepeat = (xs: readonly number[]) => {
  const count = new Map<number, number>();
  for (const x of nonZero(xs)) count.set(x, (count.get(x) ?? 0) + 1);
  return Math.max(0, ...count.values());
};

describe('wholeEuroTipPlan: what a day\'s imported tip becomes', () => {
  it('spreads the whole euros, rounded down, and keeps the cents as the remainder', () => {
    expect(wholeEuroTipPlan(1_200, 6)).toEqual({ euros: 12, remainderCents: 0, repeatLimit: 1 });
    expect(wholeEuroTipPlan(1_001, 2)).toEqual({ euros: 10, remainderCents: 1, repeatLimit: 1 });
    expect(wholeEuroTipPlan(299, 3)).toEqual({ euros: 2, remainderCents: 99, repeatLimit: 1 });
    expect(wholeEuroTipPlan(99, 3)).toEqual({ euros: 0, remainderCents: 99, repeatLimit: 1 });
  });

  it('never asks the rides for more than distinct values from 1 to 10 can carry, up to 55 euros', () => {
    // Two rides carry at most 10 + 9 without a repeat; the 20th euro is shown, not doubled.
    expect(wholeEuroTipPlan(2_000, 2)).toEqual({ euros: 19, remainderCents: 100, repeatLimit: 1 });
    // Ten rides carry 1 + ... + 10 = 55 exactly, with no repeat.
    expect(wholeEuroTipPlan(5_500, 10)).toEqual({ euros: 55, remainderCents: 0, repeatLimit: 1 });
    expect(wholeEuroTipPlan(5_500, 30)).toEqual({ euros: 55, remainderCents: 0, repeatLimit: 1 });
    expect(DISTINCT_TIP_CEILING_EUROS).toBe(55);
  });

  it('allows a repeat only above 55 euros, and then as few as the euros need', () => {
    // 56 euros over 11 rides: the eleventh value has to repeat one of 1..10.
    expect(wholeEuroTipPlan(5_600, 11)).toEqual({ euros: 56, remainderCents: 0, repeatLimit: 2 });
    // 120 euros over 30 rides: twice each value carries 110, three times 165.
    expect(wholeEuroTipPlan(12_000, 30)).toEqual({ euros: 120, remainderCents: 0, repeatLimit: 3 });
    // Above 55 euros a ride still carries at most 10: three rides carry 30, the rest is shown.
    expect(wholeEuroTipPlan(6_000, 3)).toEqual({ euros: 30, remainderCents: 3_000, repeatLimit: 3 });
    expect(wholeEuroTipPlan(6_000, 1)).toEqual({ euros: 10, remainderCents: 5_000, repeatLimit: 1 });
  });

  it('draws the line at 55 euros exactly', () => {
    // 55 euros over 6 rides: no repeat, so 10 + 9 + 8 + 7 + 6 + 5 = 45 and 10 euros shown.
    expect(wholeEuroTipPlan(5_500, 6)).toEqual({ euros: 45, remainderCents: 1_000, repeatLimit: 1 });
    // 56 euros over 6 rides: above the line, a value may repeat as often as 56 needs (10, 10, 10, 9, 9, 8).
    expect(wholeEuroTipPlan(5_600, 6)).toEqual({ euros: 56, remainderCents: 0, repeatLimit: 3 });
  });

  it('spreads nothing over no ride', () => {
    expect(wholeEuroTipPlan(450, 0)).toEqual({ euros: 0, remainderCents: 450, repeatLimit: 1 });
  });
});

describe('drawWholeEuroTips: the owner\'s example and its rules', () => {
  it('turns 12 euros over 6 rides into whole euros from 0 to 10, never two equal ones, at random', () => {
    const patterns = new Set<string>();
    for (let seed = 1; seed <= 300; seed++) {
      const tips = drawWholeEuroTips(createRng(seed), 6, wholeEuroTipPlan(1_200, 6));
      expect(tips).toHaveLength(6);
      expect(tips.every(t => Number.isInteger(t) && t >= 0 && t <= MAX_TIP_EUROS)).toBe(true);
      expect(sum(tips)).toBe(12);
      expect(maxRepeat(tips)).toBeLessThanOrEqual(1);
      patterns.add([...nonZero(tips)].sort((a, b) => a - b).join('+'));
    }
    // Every way to write 12 as distinct values 1..10 on at most 6 rides, e.g. 0/7/0/2/3/0.
    expect([...patterns].sort()).toEqual([
      '1+2+3+6', '1+2+4+5', '1+2+9', '1+3+8', '1+4+7', '1+5+6',
      '2+10', '2+3+7', '2+4+6', '3+4+5', '3+9', '4+8', '5+7',
    ].sort());
  });

  it('places the values on random rides: the zeros are not always last', () => {
    const zeroPlaces = new Set<number>();
    for (let seed = 1; seed <= 50; seed++) {
      drawWholeEuroTips(createRng(seed), 6, wholeEuroTipPlan(1_200, 6)).forEach((t, i) => { if (t === 0) zeroPlaces.add(i); });
    }
    expect(zeroPlaces.size).toBe(6);
  });

  it('is the same for the same seed', () => {
    const plan = wholeEuroTipPlan(3_700, 9);
    expect(drawWholeEuroTips(createRng(77), 9, plan)).toEqual(drawWholeEuroTips(createRng(77), 9, plan));
  });

  it('meets every plan from 0 to 200 euros over 1 to 40 rides, within its repeat limit', () => {
    const rng = createRng(4711);
    for (let rides = 1; rides <= 40; rides++) {
      for (let euros = 0; euros <= 200; euros++) {
        const plan = wholeEuroTipPlan(euros * 100 + 37, rides);
        const tips = drawWholeEuroTips(rng, rides, plan);
        expect(tips).toHaveLength(rides);
        expect(sum(tips)).toBe(plan.euros);
        expect(tips.every(t => Number.isInteger(t) && t >= 0 && t <= MAX_TIP_EUROS)).toBe(true);
        expect(maxRepeat(tips)).toBeLessThanOrEqual(plan.repeatLimit);
        expect(tipRuleProblems(tips, euros * 100 + 37)).toEqual([]);
      }
    }
  });

  it('gives every ride zero when the day holds less than a euro', () => {
    expect(drawWholeEuroTips(createRng(1), 4, wholeEuroTipPlan(87, 4))).toEqual([0, 0, 0, 0]);
  });
});

describe('tipRuleProblems: the read-back names each broken rule', () => {
  it('passes the owner\'s example, and the cents of 12,50 stay off the rides', () => {
    expect(tipRuleProblems([0, 7, 0, 2, 3, 0], 1_200)).toEqual([]);
    expect(tipRuleProblems([0, 7, 0, 2, 3, 0], 1_250)).toEqual([]);
  });

  it.each<[string, number[], number]>([
    ['a tip above 10 euros', [0, 11, 0, 1, 0, 0], 1_200],
    ['a fraction of a euro', [0, 6.5, 0, 2, 3.5, 0], 1_200],
    ['a negative tip', [0, 7, 0, 2, 4, -1], 1_200],
    ['the same value twice on a day of 55 euros or less', [0, 6, 0, 6, 0, 0], 1_200],
    ['a euro too few', [0, 7, 0, 1, 3, 0], 1_200],
    ['a euro too many', [0, 7, 0, 2, 4, 0], 1_200],
    ['the cents spread onto a ride', [0, 7.5, 0, 2, 3, 0], 1_250],
    ['more repeats than a day above 55 euros needs', [10, 10, 10, 9, 8, 5, 4, 0, 0, 0, 0], 5_600],
  ])('catches %s', (_name, tips, importedCents) => {
    expect(tipRuleProblems(tips, importedCents).length).toBeGreaterThan(0);
  });
});
