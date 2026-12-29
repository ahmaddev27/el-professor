import { PREMIUM_RATES, type PremiumKey } from '../premiumRates';

/** Optional premium-hour buckets entered for one simulated month. */
export interface MonthlyHourTargets {
  night23To00And04To06: number;
  night00To04: number;
  sunday: number;
  holiday: number;
}

export const EMPTY_MONTHLY_HOUR_TARGETS: MonthlyHourTargets = {
  night23To00And04To06: 0, night00To04: 0, sunday: 0, holiday: 0,
};

export function hasMonthlyHourTargets(targets: MonthlyHourTargets | null | undefined): boolean {
  return targets != null && Object.values(targets).some(value => value > 0);
}

/**
 * Premium money represented by the optional buckets.  The base wage is not
 * added here: those hours are already part of the salary-derived base hours.
 * This is intentional because Sunday/night buckets can overlap; adding their
 * raw hours would count the same worked hour twice.  Only the existing
 * Lohnart surcharge is deducted from the remaining salary.
 */
export function premiumDeductionCents(
  targets: MonthlyHourTargets,
  hourlyRate: number,
): number {
  const rateCents = hourlyRate * 100;
  const rows: readonly [number, PremiumKey][] = [
    [targets.night23To00And04To06, 'night25'],
    [targets.night00To04, 'night40'],
    [targets.sunday, 'sunday'],
    [targets.holiday, 'holiday125'],
  ];
  return Math.round(rows.reduce((sum, [hours, key]) =>
    sum + hours * rateCents * PREMIUM_RATES[key].percent / 100, 0));
}

/** Salary-derived hours after the configured tax-free premium amounts. */
export function salaryHoursAfterPremiumDeduction(
  salary: number,
  hourlyRate: number,
  targets: MonthlyHourTargets | null | undefined,
): number {
  if (!targets || !hasMonthlyHourTargets(targets) || !Number.isFinite(salary) || hourlyRate <= 0) {
    return salary / hourlyRate;
  }
  const remainingCents = Math.max(0, Math.round(salary * 100) - premiumDeductionCents(targets, hourlyRate));
  return remainingCents / 100 / hourlyRate;
}

