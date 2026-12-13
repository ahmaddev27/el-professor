import { describe, expect, it } from 'vitest';
import { FULL_MONTH_GENERATOR_VERSION, generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import type { UberDriverDay } from './uberImport';
import { measureFareTariff, type FareTariffRecord, type TariffTripRow } from './fareTariff';
import { grossUpCents } from './grossUp';
import { applyMonthlyShare, resolveShareRate, type ShareSetting } from './monthlyRate';
import { createRng } from './rng';
import { toCents } from './figures';
import { sourceSheetRows } from './monthWorkbook';
import { checksSheetRows as closingChecksRows } from './monthClosing';
import { verifyMonth } from './monthVerification';
import type { GeoPoint, PoolAddress } from './types';

/**
 * The calendar month's fares are the gross the customer paid (owner,
 * 13.12.2026): Uber reports the net (`umsatz`), it kept `r` of the gross, so
 * the gross is `umsatz / (1 - r)`, with `r` the very rate the month's share
 * line shows. The month reaches that total with fewer rides than before, each
 * dearer, the average staying inside the band measured from the company's own
 * real trips.
 *
 * Everything below is invented: public repository, no real person, plate,
 * address or figure. The town is a grid of Teststraße addresses; the real
 * trips are drawn from a stated tariff with a fixed seed.
 *
 * Controls, each run once by hand against this file:
 * - the rejected rule `net × (1 + r)` as the target: the total test fails;
 * - `waitMedianScale` left out of both wait draws: the count tests fail;
 * - the band check reading the standard tariff: the band test fails.
 */

const BASE: GeoPoint = { lat: 51.172, lon: 7.085 };
const POOL: PoolAddress[] = Array.from({ length: 120 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 42651 Teststadt, Deutschland`,
  lat: 51.12 + Math.floor(i / 12) * 0.009,
  lon: 7.02 + (i % 12) * 0.011,
}));
const VEHICLES = [1, 2, 3, 4].map(i => ({
  id: `${String(i).repeat(8)}-${String(i).repeat(4)}-4${String(i).repeat(3)}-8${String(i).repeat(3)}-${String(i).repeat(12)}`,
  plate: `XX-TB${i}`,
  type: 'Mietwagen',
}));
const RANGE = { planning_min_salary: 900, planning_max_salary: 1500, planning_hourly_rate: 13 } as const;
const DRIVERS: FullMonthDriver[] = Array.from({ length: 10 }, (_, i) => ({
  id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`,
  name: `Fahrer ${i + 1}`,
  ...RANGE,
}));

const YEAR = 2026;
const MONTH = 11;
const SEED = 2712;

/** 400 invented completed trips inside November's six-month window, about 21 EUR on average. */
function syntheticRealTrips(): TariffTripRow[] {
  const rng = createRng(9091);
  const from = Date.UTC(2026, 5, 2, 6);
  const span = Date.UTC(2026, 10, 28) - from;
  return Array.from({ length: 400 }, (_, i) => {
    const start = from + Math.floor((rng.next() * span) / 60_000) * 60_000;
    const km = Math.round((2 + rng.next() * 18) * 100) / 100;
    const minutes = Math.round(km * (1.6 + rng.next()) + 3 + rng.next() * 8);
    const fare = (4.5 + 1.2 * km + 0.3 * minutes) * (0.95 + rng.next() * 0.1);
    const iso = (ms: number) => new Date(ms).toISOString();
    return {
      id: `t-${String(i).padStart(4, '0')}`, trip_date: iso(start).slice(0, 10), start_at: iso(start),
      end_at: iso(start + minutes * 60_000), price_amount: fare.toFixed(2), km: String(km),
      trip_status: 'completed', is_canceled: false, is_simulated: false,
    };
  });
}

const MEASURED: FareTariffRecord = measureFareTariff({ rows: syntheticRealTrips(), year: YEAR, month: MONTH });

/** The imported Uber net for the month, invented: what the drivers' completed rides earned after Uber's cut. */
const NET_UMSATZ_CENTS = 2_156_000;

/**
 * The count of completed rides `full-month/4.10.0` built for exactly these
 * inputs (fixed 30 %, the measured tariff, the net as the study target),
 * measured on the code before the change. The calendar month's wait for the
 * next order is untouched when no gross-up applies, so a month without a share
 * setting still builds exactly this count.
 */
const COMPLETED_4_10_0 = 1815;

const FIXED_30: ShareSetting = { mode: 'fixed', percent: 30 };

const input = (over: Partial<FullMonthInput> = {}): FullMonthInput => ({
  year: YEAR, month: MONTH, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS,
  driverNotesMap: new Map(), seed: SEED, fareTariff: MEASURED,
  studyMode: { enabled: true, targetUmsatzCents: NET_UMSATZ_CENTS },
  ...over,
});

function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const completed = (r: FullMonthResult) => r.month.rides.filter(x => x.status === 'completed');
const fareTotal = (r: FullMonthResult) => completed(r).reduce((s, x) => s + (toCents(x.fare) ?? 0), 0);
/** Every completed fare is rounded to the cent on its own, so the total may miss the target by half a cent per ride. */
const tolerance = (r: FullMonthResult) => Math.ceil(completed(r).length / 2);

const band = (() => {
  if (MEASURED.source !== 'measured') throw new Error('the invented trips must give a measured tariff');
  return MEASURED.fareBand;
})();

describe('the calendar month shows the gross the customer paid (owner, 13.12.2026)', () => {
  it('is a new generator version', () => {
    expect(FULL_MONTH_GENERATOR_VERSION).toBe('full-month/4.11.0');
  });

  it('reaches umsatz / (1 - r) with fewer rides, each inside the measured band on average', () => {
    const r = run({ shareSetting: FIXED_30 });
    const target = grossUpCents(NET_UMSATZ_CENTS, 3000);
    expect(target).toBe(3_080_000);
    expect(Math.abs(fareTotal(r) - target!)).toBeLessThanOrEqual(tolerance(r));
    // The rejected rule net x (1 + r) would be 2 802 800: far outside the tolerance.
    expect(Math.abs(fareTotal(r) - Math.round(NET_UMSATZ_CENTS * 1.3))).toBeGreaterThan(tolerance(r));
    expect(completed(r).length).toBeLessThan(COMPLETED_4_10_0);
    const average = fareTotal(r) / completed(r).length;
    expect(average).toBeGreaterThanOrEqual(band.lowCents);
    expect(average).toBeLessThanOrEqual(band.highCents);
    expect(r.provenance.studyMode).toMatchObject({ enabled: true, targetUmsatzCents: target });
    expect(r.provenance.grossUp).toMatchObject({
      netUmsatzCents: NET_UMSATZ_CENTS, rateBasisPoints: 3000, grossTargetCents: target,
      rideCountBefore: COMPLETED_4_10_0, rideCountAfter: completed(r).length, status: 'reduced',
    });
    expect(r.provenance.grossUp!.waitMedianScale).toBeGreaterThan(1);
  }, 180_000);

  it('is the same month for the same seed', () => {
    const a = run({ shareSetting: FIXED_30 });
    const b = run({ shareSetting: FIXED_30 });
    expect(b.provenance.runId).toBe(a.provenance.runId);
    expect(b.month.rides.map(x => `${x.tripId}|${x.fare}`)).toEqual(a.month.rides.map(x => `${x.tripId}|${x.fare}`));
  }, 180_000);

  it('grosses up with the rate the share line shows, drawn for the month', () => {
    // Uber reports every driver on every day; the net is their sum, as the screen passes it.
    const days: UberDriverDay[] = [];
    for (let d = 1; d <= 30; d++) {
      for (const driver of DRIVERS) {
        const date = `${YEAR}-${String(MONTH).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        days.push({
          driverId: driver.id, driverName: driver.name, date,
          figures: { umsatzCents: 7_000 + d * 10, aktionenCents: 0, trinkgeldCents: 0, bargeldCents: 0, tripCount: null },
          identity: 'partner_link', rowIds: [`${driver.id}-${date}`], negativeTypes: [], overlapsPeriod: false,
        });
      }
    }
    const net = days.reduce((s, d) => s + d.figures.umsatzCents, 0);
    const setting: ShareSetting = { mode: 'random', scope: 'month', seed: 41 };
    const rate = resolveShareRate(setting, { year: YEAR, month: MONTH, day: 1 }).rateBasisPoints;
    const r = run({ shareSetting: setting, uber: { days, periods: [] }, studyMode: { enabled: true, targetUmsatzCents: net } });
    const shown = new Set(r.financial.days.map(d => d.rateBasisPoints));
    expect([...shown]).toEqual([rate]);
    expect(r.provenance.grossUp).toMatchObject({ netUmsatzCents: net, rateBasisPoints: rate, grossTargetCents: grossUpCents(net, rate) });
    expect(Math.abs(fareTotal(r) - grossUpCents(net, rate)!)).toBeLessThanOrEqual(tolerance(r));
    // The share line is unchanged: umsatz x rate, computed and shown, never in a fare.
    for (const d of r.financial.days) {
      const share = applyMonthlyShare(d.umsatzCents, rate);
      expect(share.ok && d.shareCents === share.result.amountCents).toBe(true);
    }
  }, 180_000);

  it('prints the gross-up in the report and the closing, and none of its rows reads as a second share', () => {
    const r = run({ shareSetting: FIXED_30 });
    // The two label rules the share checks apply: monthWorkbook.test.ts and scripts/fleetbook-report-verify.py.
    const shareLabel = /anteil|satz \(%\)|beteiligung|revenueshare|basisincludes/i;
    const oldShare = /monatsanteil|einnahmengrundlage|anspruchsberechtigt|rest, falls abzug|beteiligung|in grundlage|revenueshare|basisincludes/i;
    // The source sheet writes [Angabe, Wert]; the closing writes [Kennung, Abschnitt, Angabe, Wert].
    const source = sourceSheetRows(r).map(row => [row[0], row[1]]);
    const closing = closingChecksRows(r, verifyMonth(r)).map(row => [row[2], row[3]]);
    for (const rows of [source, closing]) {
      const labels = rows.map(row => String(row[0] ?? ''));
      const value = (label: string) => rows.find(row => row[0] === label)?.[1];
      expect(value('Fahrpreise als Brutto (Kundenpreis vor Uber-Provision)')).toBe('Ja');
      expect(value('Uber-Provision r (%)')).toBe(30);
      expect(value('Umsatz netto laut Uber (EUR)')).toBe('21560.00');
      expect(value('Ziel Fahrpreise brutto = Umsatz / (1 - r) (EUR)')).toBe('30800.00');
      expect(value('Fahrten bei bisheriger Wartezeit')).toBe(COMPLETED_4_10_0);
      expect(value('Fahrten im Monat (abgeschlossen)')).toBe(completed(r).length);
      const grossRows = labels.slice(labels.indexOf('Fahrpreise als Brutto (Kundenpreis vor Uber-Provision)'), labels.indexOf('Brutto Fahrtenzahl') + 1);
      expect(grossRows).toHaveLength(10);
      expect(grossRows.filter(l => shareLabel.test(l) || oldShare.test(l))).toEqual([]);
    }
  }, 180_000);

  it('keeps the net target and the 4.10.0 count when no share setting is given', () => {
    const r = run();
    expect(r.provenance.grossUp).toBeUndefined();
    expect(r.provenance.studyMode).toMatchObject({ enabled: true, targetUmsatzCents: NET_UMSATZ_CENTS });
    expect(completed(r).length).toBe(COMPLETED_4_10_0);
    expect(Math.abs(fareTotal(r) - NET_UMSATZ_CENTS)).toBeLessThanOrEqual(tolerance(r));
    expect(JSON.stringify(sourceSheetRows(r))).not.toContain('Uber-Provision');
  }, 180_000);

  it('grosses up without fewer rides when the tariff is the standard one, and says so', () => {
    const r = run({ shareSetting: FIXED_30, fareTariff: undefined });
    const target = grossUpCents(NET_UMSATZ_CENTS, 3000)!;
    expect(Math.abs(fareTotal(r) - target)).toBeLessThanOrEqual(tolerance(r));
    expect(r.provenance.grossUp).toMatchObject({ grossTargetCents: target, status: 'standard_tariff', waitMedianScale: 1, rideCountBefore: null });
  }, 180_000);
});
