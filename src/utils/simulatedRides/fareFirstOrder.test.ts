import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildFixtureMonth, closingExtra } from '../../../scripts/lib/reportFixture';
import { notReadFareTariff, type FareTariffRecord } from './fareTariff';
import { CALENDAR_MAX_WAIT_SECONDS, type FullMonthResult } from './fullMonth';

/**
 * full-month/4.7.0 (08.12.2026, owner): simulated fares vary at the floor, and a
 * duty's first order comes after an idle lead-in. full-month/4.8.0 (11.12.2026):
 * worked-day durations vary across the month, the monthly total conserved. Invented data only.
 */
const YEAR = 2026;
const MONTH = 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

// A floor far above the linear fare, so that most rides are floored.
const HIGH_FLOOR = 40;
const floored: FareTariffRecord = (() => {
  const r = notReadFareTariff();
  return { ...r, tariff: { ...r.tariff, minFare: HIGH_FLOOR } };
})();

const month = (extra: Parameters<typeof buildFixtureMonth>[0]['extra'] = {}) =>
  buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711, extra: { ...closingExtra(YEAR, MONTH), ...extra } });
const completed = (r: FullMonthResult) => r.month.rides.filter(x => x.status === 'completed');

describe('the floor comes before the noise', () => {
  let result: FullMonthResult;
  beforeAll(async () => { result = await month({ fareTariff: floored }); });

  it('no printed fare is shared by more than 5 % of the rides', () => {
    const rides = completed(result);
    const counts = new Map<number, number>();
    for (const r of rides) counts.set(r.fare, (counts.get(r.fare) ?? 0) + 1);
    expect(rides.length).toBeGreaterThan(100);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(Math.ceil(rides.length * 0.05));
  });

  it('a floored fare falls on both sides of the floor and stays inside its band', () => {
    const t = floored.tariff;
    const sure = completed(result).filter(r => (t.base + t.perKm * r.km + t.perMin * ((r.endMs! - r.startMs!) / 60_000)) * 1.12 < t.minFare);
    expect(sure.length).toBeGreaterThan(50);
    expect(sure.some(r => r.fare < t.minFare)).toBe(true);
    expect(sure.some(r => r.fare > t.minFare)).toBe(true);
    for (const r of sure) {
      expect(r.fare).toBeGreaterThanOrEqual(round2(t.minFare * 0.9));
      expect(r.fare).toBeLessThanOrEqual(round2(t.minFare * 1.12));
    }
  });
});

describe('a duty\'s first order comes after an idle lead-in', () => {
  let result: FullMonthResult;
  beforeAll(async () => { result = await month(); });

  const firstRides = () => result.month.shifts.flatMap(shift => {
    const rides = result.month.rides.filter(r => r.shiftId === shift.id).sort((a, b) => a.orderTransmittedMs - b.orderTransmittedMs);
    return rides.length === 0 ? [] : [{ shift, ride: rides[0] }];
  });

  it('at least 90 % of the duties place their first order after the duty\'s start second', () => {
    const firsts = firstRides();
    expect(firsts.length).toBeGreaterThan(20);
    const later = firsts.filter(({ shift, ride }) => Math.floor(ride.orderTransmittedMs / 1000) * 1000 !== shift.startMs);
    expect(later.length / firsts.length).toBeGreaterThanOrEqual(0.9);
  });

  it('every lead-in is within [0, the wait cap] and no first ride starts before the order plus the drive', () => {
    for (const { shift, ride } of firstRides()) {
      const lead = ride.orderTransmittedMs - shift.startMs;
      expect(lead).toBeGreaterThanOrEqual(0);
      expect(lead).toBeLessThanOrEqual(CALENDAR_MAX_WAIT_SECONDS * 1000 + 999);
      expect(ride.startMs!).toBeGreaterThan(ride.orderTransmittedMs);
    }
    expect(result.violations).toEqual([]);
  });

  it('worked time still counts the planned duty: the per-day plan varies (4.8.0) but every duty works exactly its plan', () => {
    const plan: Record<string, number> = {};
    for (const p of result.driverPlans) for (const d of p.days) plan[`${p.driverId}|${d.date}`] = d.plannedMinutes;
    const hash = createHash('sha256').update(JSON.stringify(Object.entries(plan).sort())).digest('hex');
    // The monthly total per driver comes from the Drivers page; how it is spread over the days was
    // a flat water-fill until 11.12.2026 (full-month/4.8.0), when varyDurations began redistributing
    // it so worked days are not identical (the owner's fix). The per-driver monthly total is conserved
    // to the minute, so the worked == plan check below still holds; driverMonthPlan.test.ts pins the
    // conservation. The 4.6.0 value (flat spread, taken on d02ede2) was
    // c2fe4f263204a9f2779e15127cce989fd7fd53cf624d96c940d7937ede072103.
    // Moved again 20.12.2026 (full-month/4.16.0): varyDurations now redistributes per ISO week up to each
    // day's own 480-min cap, so a driver whose week availability exceeds the 2880-min cap gets varied days
    // instead of equal ~411-min ones; each ISO-week sum and the monthly total stay conserved (worked == plan
    // still holds). The 4.8.0 value was df088c7e8ef052cfbaf3466bdd86a77afc0490745dad2205141f477820a5e3dc.
    expect(hash).toBe('18728441db9e3181fe15051aff22fbb9ef4c51e61129d23ed7f1806f690ebb5f');
    const worked: Record<string, number> = {};
    for (const s of result.month.shifts) {
      const key = `${s.driver.id}|${s.operatingDay}`;
      worked[key] = (worked[key] ?? 0) + (s.plannedEndMs! - s.startMs) / 60_000;
    }
    expect(Object.keys(worked).length).toBeGreaterThan(20);
    for (const [key, minutes] of Object.entries(worked)) expect(minutes, key).toBe(plan[key]);
  });
});
