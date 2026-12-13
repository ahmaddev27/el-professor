import { describe, it, expect } from 'vitest';
import { computeLohnartSeconds, getGermanNationalHolidays } from './historicalWorkingHoursCleanEngine';
import { PREMIUM_RATES, premiumCents, premiumDaySegments, premiumPayFor } from './premiumRates';

const at = (y: number, m: number, d: number, hh: number, mm = 0) =>
  new Date(y, m - 1, d, hh, mm, 0, 0).getTime();
const NONE = new Set<string>();
const H = 3600;

describe('PREMIUM_RATES against § 3b EStG', () => {
  it('holds the five owner-approved numbers and the three Lohnarten', () => {
    expect(Object.fromEntries(Object.entries(PREMIUM_RATES).map(([k, v]) => [k, v.percent]))).toEqual({
      night25: 25, night40: 40, sunday: 50, holiday125: 125, holiday150: 150,
    });
    expect(Object.fromEntries(Object.entries(PREMIUM_RATES).map(([k, v]) => [k, v.lohnart ?? null]))).toEqual({
      night25: '1500', night40: '1501', sunday: '1510', holiday125: null, holiday150: null,
    });
  });

  it('names the two afternoons in the texts the one-pager prints', () => {
    expect(PREMIUM_RATES.holiday125.window).toContain('31.12. ab 14:00');
    expect(PREMIUM_RATES.holiday150.window).toContain('24.12. ab 14:00');
  });
});

describe('the four rules', () => {
  it('holiday replaces Sunday: a holiday Sunday has no Sunday seconds', () => {
    const r = computeLohnartSeconds(at(2026, 10, 4, 8), at(2026, 10, 4, 16), new Set(['2026-10-04']));
    expect(r.sundaySec).toBe(0);
    expect(r.holidaySec).toBe(8 * H);
  });

  it('150 replaces 125: 25.12. pays 150 and no 125', () => {
    const r = computeLohnartSeconds(at(2026, 12, 25, 8), at(2026, 12, 25, 16), getGermanNationalHolidays(2026));
    const pay = premiumPayFor(r, 1500);
    expect(pay.holiday125).toBe(0);
    expect(pay.holiday150).toBe(premiumCents(8 * H, 1500, 150));
  });

  it('night cumulates with Sunday: Sunday 23:00-24:00 is night25 and sunday', () => {
    const r = computeLohnartSeconds(at(2026, 3, 8, 23), at(2026, 3, 9, 0), NONE);
    expect(r.night25Sec).toBe(H);
    expect(r.sundaySec).toBe(H);
  });

  it('night cumulates with a holiday: 01.05. 23:00-24:00 is night25 and holiday150', () => {
    const r = computeLohnartSeconds(at(2026, 5, 1, 23), at(2026, 5, 2, 0), getGermanNationalHolidays(2026));
    expect([r.night25Sec, r.holiday150Sec]).toEqual([H, H]);
  });

  it('one rounding per bucket, not one over the sum', () => {
    // 0,5 h each at 10,02 EUR/h: 125,25 -> 125 and 200,4 -> 200 = 325;
    // one rounding over the sum would be 325,65 -> 326.
    const pay = premiumPayFor(
      { night25Sec: H / 2, night40Sec: H / 2, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 }, 1002);
    expect(pay.night25).toBe(125);
    expect(pay.night40).toBe(200);
    expect(pay.zuschlaegeCents).toBe(325);
  });
});

describe('the two afternoons', () => {
  const set = getGermanNationalHolidays(2026);

  it('24.12. 12:00-18:00: 4 h at 150, 2 h base only', () => {
    const r = computeLohnartSeconds(at(2026, 12, 24, 12), at(2026, 12, 24, 18), set);
    expect(r.holiday150Sec).toBe(4 * H);
    expect(r.holidaySec - r.holiday150Sec).toBe(0);
    expect(r.totalSec - r.holidaySec).toBe(2 * H);
  });

  it('31.12. 12:00-18:00: 4 h at 125, 2 h base only', () => {
    const r = computeLohnartSeconds(at(2026, 12, 31, 12), at(2026, 12, 31, 18), set);
    expect(r.holiday150Sec).toBe(0);
    expect(r.holidaySec).toBe(4 * H);
    expect(r.totalSec - r.holidaySec).toBe(2 * H);
  });

  it('the segmentation does not need the set for the two afternoons', () => {
    const d24 = premiumDaySegments(at(2026, 12, 24, 0), NONE);
    const d31 = premiumDaySegments(at(2026, 12, 31, 0), NONE);
    expect(d24.holiday?.[0]).toBe(at(2026, 12, 24, 14));
    expect(d24.holiday150?.[0]).toBe(at(2026, 12, 24, 14));
    expect(d31.holiday?.[0]).toBe(at(2026, 12, 31, 14));
    expect(d31.holiday150).toBeNull();
  });

  it('a set that lists 24.12. or 31.12. still starts their holiday time at 14:00', () => {
    const listed = new Set(['2026-12-24', '2026-12-31']);
    const m24 = computeLohnartSeconds(at(2026, 12, 24, 8), at(2026, 12, 24, 12), listed);
    const m31 = computeLohnartSeconds(at(2026, 12, 31, 8), at(2026, 12, 31, 12), listed);
    expect([m24.holidaySec, m24.holiday150Sec, m31.holidaySec, m31.holiday150Sec]).toEqual([0, 0, 0, 0]);
    const d24 = premiumDaySegments(at(2026, 12, 24, 0), listed);
    const d31 = premiumDaySegments(at(2026, 12, 31, 0), listed);
    expect(d24.holiday?.[0]).toBe(at(2026, 12, 24, 14));
    expect(d24.holiday150?.[0]).toBe(at(2026, 12, 24, 14));
    expect(d31.holiday?.[0]).toBe(at(2026, 12, 31, 14));
    expect(d31.holiday150).toBeNull();
  });
});

describe('cents on a fixed shift', () => {
  it('Sat 07.03.2026 22:00 -> Sun 08.03.2026 05:00 at 15,00 EUR/h, written out by hand', () => {
    const r = computeLohnartSeconds(at(2026, 3, 7, 22), at(2026, 3, 8, 5), NONE);
    // 7 h in all. night25: Sat 23-24 (1 h) + Sun 04-05 (1 h) = 2 h. night40: Sun 00-04 = 4 h.
    // sunday: Sun 00-05 = 5 h. Rate 1500 cents. (22-23 is base.)
    expect([r.night25Sec / H, r.night40Sec / H, r.sundaySec / H]).toEqual([2, 4, 5]);
    const pay = premiumPayFor(r, 1500);
    expect(pay.night25).toBe(750);    // 2 h x 1500 x 25 % = 750
    expect(pay.night40).toBe(2400);   // 4 h x 1500 x 40 % = 2400
    expect(pay.sunday).toBe(3750);    // 5 h x 1500 x 50 % = 3750
    expect(pay.holiday125).toBe(0);
    expect(pay.holiday150).toBe(0);
    expect(pay.zuschlaegeCents).toBe(6900);
  });

  it('a holiday on a Sunday pays 125 only: 4 h at 15,00 EUR/h', () => {
    const r = computeLohnartSeconds(at(2026, 10, 4, 10), at(2026, 10, 4, 14), new Set(['2026-10-04']));
    const pay = premiumPayFor(r, 1500);
    expect(pay.sunday).toBe(0);
    expect(pay.holiday125).toBe(7500); // 4 h x 1500 x 125 % = 7500
  });
});

describe('cents under § 3b Abs. 3 EStG (owner, 09.12.2026)', () => {
  it('Wed 11.03.2026 00:00:00 -> 04:00 at 15,00 EUR/h: begun at 0 Uhr, not before, so 25 %', () => {
    const r = computeLohnartSeconds(at(2026, 3, 11, 0), at(2026, 3, 11, 4), NONE);
    expect([r.night25Sec / H, r.night40Sec / H]).toEqual([4, 0]);
    const pay = premiumPayFor(r, 1500);
    expect(pay.night25).toBe(1500);   // 4 h x 1500 x 25 % = 1500
    expect(pay.night40).toBe(0);      // before 09.12.2026: 4 h x 1500 x 40 % = 2400
    expect(pay.zuschlaegeCents).toBe(1500);
  });

  it('Sun 08.03.2026 22:00 -> Mon 09.03.2026 03:00 at 15,00 EUR/h: Monday 00-03 is Sunday work', () => {
    const r = computeLohnartSeconds(at(2026, 3, 8, 22), at(2026, 3, 9, 3), NONE);
    // 5 h in all. night25: Sun 23-24 = 1 h. night40: Mon 00-03 = 3 h (begun before 0 Uhr).
    // sunday: Sun 22-24 (2 h) + Mon 00-03 (3 h) = 5 h. (Sun 22-23 is base.)
    expect([r.night25Sec / H, r.night40Sec / H, r.sundaySec / H]).toEqual([1, 3, 5]);
    const pay = premiumPayFor(r, 1500);
    expect(pay.night25).toBe(375);    // 1 h x 1500 x 25 % = 375
    expect(pay.night40).toBe(1800);   // 3 h x 1500 x 40 % = 1800
    expect(pay.sunday).toBe(3750);    // 5 h x 1500 x 50 % = 3750 (before 09.12.2026: 2 h = 1500)
    expect(pay.zuschlaegeCents).toBe(5925);
  });
});
