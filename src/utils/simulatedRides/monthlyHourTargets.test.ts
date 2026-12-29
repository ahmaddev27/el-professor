import { describe, expect, it } from 'vitest';
import { premiumDeductionCents, salaryHoursAfterPremiumDeduction, type MonthlyHourTargets } from './monthlyHourTargets';

const targets: MonthlyHourTargets = { night23To00And04To06: 6, night00To04: 2, sunday: 3, holiday: 1 };

describe('optional monthly premium hours', () => {
  it('uses the existing premium percentages and deducts money, not raw hours', () => {
    // 8 hours at 14 €/h: 6 hours at 25 %, 2 at 40 %, 3 at 50 %, 1 at 125 %.
    expect(premiumDeductionCents(targets, 14)).toBe(14 * 100 * (6 * .25 + 2 * .4 + 3 * .5 + 1 * 1.25));
  });

  it('reduces salary-derived remainder by the actual surcharge value', () => {
    const salary = 2_100;
    const rate = 14;
    const expected = (salary - premiumDeductionCents(targets, rate) / 100) / rate;
    expect(salaryHoursAfterPremiumDeduction(salary, rate, targets)).toBeCloseTo(expected, 10);
    expect(salaryHoursAfterPremiumDeduction(salary, rate, undefined)).toBe(150);
  });

  it('does not add overlapping bucket hours twice', () => {
    const onlyNight: MonthlyHourTargets = { night23To00And04To06: 2, night00To04: 0, sunday: 2, holiday: 0 };
    expect(premiumDeductionCents(onlyNight, 14)).toBe(14 * 100 * (2 * .25 + 2 * .5));
  });
});
