/**
 * The gross a customer paid, from the net Uber paid the company (owner,
 * 13.12.2026). Uber's commission is a share of the GROSS, so the net is
 * gross x (1 - r) and the gross is net / (1 - r): a ride of 10,00 from which
 * Uber took 3,00 (30 % of 10,00) reached the company as 7,00, and
 * 7,00 / 0,70 = 10,00. net x (1 + r) = 9,10 is the rule he rejected.
 *
 * Integer cents in, integer cents out, rounded half away from zero (the
 * workbook's `toCents` rule), with no floating point division. Answers null
 * for an amount or a rate it cannot use, never throws.
 */

const BP_PER_UNIT = 10_000;

export function grossUpCents(netCents: number, rateBasisPoints: number): number | null {
  if (!Number.isInteger(netCents) || netCents < 0) return null;
  if (!Number.isInteger(rateBasisPoints) || rateBasisPoints < 0 || rateBasisPoints >= BP_PER_UNIT) return null;
  const numerator = netCents * BP_PER_UNIT;
  const denominator = BP_PER_UNIT - rateBasisPoints;
  if (!Number.isSafeInteger(numerator)) return null;
  const quotient = Math.floor(numerator / denominator);
  const remainder = numerator - quotient * denominator;
  return 2 * remainder >= denominator ? quotient + 1 : quotient;
}
