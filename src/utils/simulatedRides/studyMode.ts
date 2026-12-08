import { toCents } from '../money';
import type { GeneratedMonth, SimRide } from './types';

/** Study mode configuration from company settings. */
export interface StudyModeConfig {
  enabled: boolean;
  targetUmsatzCents: number | null;
}

/** The base fare tariff used by the generator (from generator.ts fareFor). */
export interface BaseFareTariff {
  base: number;      // 4.00 €
  perKm: number;     // 1.15 €/km
  perMin: number;    // 0.25 €/min
  minFare: number;   // 7.00 €
}

/** A calibrated tariff with the scale factor applied. */
export interface CalibratedTariff extends BaseFareTariff {
  scaleFactor: number;
}

/** The default base tariff (matches generator.ts:256-259). */
export const DEFAULT_BASE_TARIFF: BaseFareTariff = {
  base: 4.00,
  perKm: 1.15,
  perMin: 0.25,
  minFare: 7.00,
};

/**
 * Computes the total fare cents of completed rides in a generated month.
 */
export function computeSimulatedFareCents(month: GeneratedMonth): number {
  return month.rides
    .filter((r): r is SimRide => r.status === 'completed')
    .reduce((sum, r) => sum + toCents(r.fare), 0);
}

/**
 * Calibrates the base tariff so that the simulated month's total fares
 * match the target Umsatz.
 *
 * @param baseTariff The tariff used to generate the month (normally DEFAULT_BASE_TARIFF)
 * @param month The generated month (from pass 1)
 * @param targetUmsatzCents The target Umsatz in cents (from study_mode settings)
 * @returns A calibrated tariff with scaleFactor applied
 */
export function calibrateTariffToTarget(
  baseTariff: BaseFareTariff,
  month: GeneratedMonth,
  targetUmsatzCents: number
): CalibratedTariff {
  const currentFareCents = computeSimulatedFareCents(month);

  if (currentFareCents === 0) {
    throw new Error('Cannot calibrate: no completed rides in the simulated month');
  }

  if (targetUmsatzCents <= 0) {
    throw new Error('Target Umsatz must be positive');
  }

  const scaleFactor = targetUmsatzCents / currentFareCents;

  return {
    base: baseTariff.base * scaleFactor,
    perKm: baseTariff.perKm * scaleFactor,
    perMin: baseTariff.perMin * scaleFactor,
    minFare: baseTariff.minFare * scaleFactor,
    scaleFactor,
  };
}

/**
 * Re-computes a ride's fare using a calibrated tariff.
 * Keeps the same noise draw (0.90-1.12) that was used in pass 1.
 *
 * @param ride The ride from pass 1 (with its original fare)
 * @param calibratedTariff The tariff from calibrateTariffToTarget
 * @returns The new fare in euros (rounded to 2 decimals)
 */
export function recomputeFareWithCalibratedTariff(
  ride: SimRide,
  calibratedTariff: CalibratedTariff
): number {
  // The original fare was: round2(max(minFare, base + perKm*km + perMin*min) * noise)  (floor before noise since 4.7.0)
  // We need to extract the noise factor and re-apply with new tariff.
  // Since we don't store the noise, we reverse-engineer it from the original fare.
  const originalFareCents = toCents(ride.fare);

  // noise = originalFare / effectiveMinFare (approximately, since round2 was applied)
  // We use the exact formula from generator.ts fareFor:
  // fareFor = round2(max(7, 4 + 1.15*km + 0.25*min) * noise)
  // So: noise = fare / max(7, 4 + 1.15*km + 0.25*min)  (before rounding)
  // Since we only have the rounded fare, we approximate noise.
  // Better approach: store noise in the ride during pass 1, or recompute deterministically.
  // For now, we'll use a simpler approach: scale the fare directly by scaleFactor.
  // This preserves the exact cent values from pass 1, just scaled.

  const scaledFareCents = Math.round(originalFareCents * calibratedTariff.scaleFactor);
  return scaledFareCents / 100;
}

/**
 * Applies the calibrated tariff to all completed rides in the month.
 * Modifies the rides in place.
 */
export function applyCalibratedTariff(
  month: GeneratedMonth,
  calibratedTariff: CalibratedTariff
): void {
  for (const ride of month.rides) {
    if (ride.status === 'completed') {
      ride.fare = recomputeFareWithCalibratedTariff(ride, calibratedTariff);
    }
  }
}

/**
 * Reads study mode config from the database row.
 */
export function studyModeFromRow(row: {
  study_mode: boolean | null;
  study_target_umsatz_cents: number | null;
}): StudyModeConfig {
  return {
    enabled: row.study_mode === true,
    targetUmsatzCents: row.study_target_umsatz_cents ?? null,
  };
}