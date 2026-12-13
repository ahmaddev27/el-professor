import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));
import { calcExpectedBrutto, spanPremiumCents } from './MonatsplanungStundennachweisPreview';
import { computeLohnartSeconds } from '../utils/historicalWorkingHoursCleanEngine';
import { premiumPayFor, type PremiumBucketSeconds } from '../utils/premiumRates';

/**
 * Module D prices a driver's premium once, on the summed bucket seconds, the way the
 * Prüfexport prices `premium_buckets` (one rounding per bucket), so `expected_brutto` and the
 * export's component sum cannot differ by rounding. `calcShiftBrutto` (one shift, transfer
 * candidates) stays per shift.
 *
 * Eight weekday shifts 04:00 to 05:01 at 13,50 EUR per hour (the 04:00-06:00 25% band is
 * unchanged by the 23:00 move): each shift's night-25 is 3660 s,
 * 3660 / 3600 x 1350 x 25 % = 343,125 -> 343 cents, 8 x 343 = 2744; summed, 29280 s is
 * 2745,0 cents. Per-shift rounding would be one cent short.
 *
 * Mutation control (run by hand): price per shift again in `calcExpectedBrutto`
 * (add `spanPremiumCents` per shift); the test fails.
 */
describe('D: calcExpectedBrutto rounds once per driver', () => {
  const days = [7, 8, 9, 10, 14, 15, 16, 17];
  const shifts = days.map(d => {
    const start = new Date(2026, 11, d, 4, 0).getTime();
    const end = new Date(2026, 11, d, 5, 1).getTime();
    return { block_start_ms: start, paid_end_ms: end, paid_duration_minutes: 61 };
  }) as unknown as Parameters<typeof calcExpectedBrutto>[0];

  it('equals base + premiumPayFor(summed buckets), and differs from per-shift rounding', () => {
    const rateCents = 1350;
    const summed: PremiumBucketSeconds = { night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 };
    for (const s of shifts) {
      const b = computeLohnartSeconds(s.block_start_ms, s.paid_end_ms, new Set());
      summed.night25Sec += b.night25Sec; summed.night40Sec += b.night40Sec; summed.sundaySec += b.sundaySec;
      summed.holidaySec += b.holidaySec; summed.holiday150Sec += b.holiday150Sec;
    }
    const perShift = shifts.reduce((sum, s) => sum + spanPremiumCents(s.block_start_ms, s.paid_end_ms, rateCents, null), 0);
    const once = premiumPayFor(summed, rateCents).zuschlaegeCents;
    expect(perShift).toBe(2744);
    expect(once).toBe(2745);
    const baseCents = (8 * 61 * rateCents) / 60;
    expect(calcExpectedBrutto(shifts, 13.5, null)).toBe(Math.round(baseCents + once) / 100);
  });
});
