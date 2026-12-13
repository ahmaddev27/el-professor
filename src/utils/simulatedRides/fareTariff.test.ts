import { describe, expect, it } from 'vitest';
import { buildFixtureMonth, closingExtra } from '../../../scripts/lib/reportFixture';
import {
  STANDARD_FARE_TARIFF, TARIFF_MIN_SAMPLE, fareBandOf, fitLad, measureFareTariff, notReadFareTariff, readTariffTrips, tariffWindow,
  type FareTariffRecord, type TariffSample, type TariffTripRow,
} from './fareTariff';
import { fareTariffLines } from './monthWorkbook';
import type { FullMonthInput, FullMonthResult } from './fullMonth';
import { createRng } from './rng';

/**
 * The simulated fare's tariff is measured from the company's own real trips
 * (01.12.2026): LAD over the simulated month and the five calendar months
 * before it, by ride start in Europe/Berlin, and the old constants when fewer
 * than 200 trips can be read. Every property below carries its own control: an
 * `it('control: …')` that shows the assertion beside it can fail.
 *
 * All rows here are invented; no figure is a real company's.
 */

const YEAR = 2026;
const MONTH = 10;
const TRUE_TARIFF = { base: 3.5, perKm: 1.3, perMin: 0.28 };
// The window of October 2026: 1 May 00:00 CEST to 1 November 00:00 CET.
const FROM_MS = Date.UTC(2026, 3, 30, 22);
const TO_MS = Date.UTC(2026, 9, 31, 23);

const iso = (ms: number) => new Date(ms).toISOString();

function trip(id: string, startMs: number, minutes: number, km: number, fare: number, over: Partial<TariffTripRow> = {}): TariffTripRow {
  return {
    id, trip_date: iso(startMs).slice(0, 10), start_at: iso(startMs), end_at: iso(startMs + minutes * 60_000),
    price_amount: fare.toFixed(2), km: String(km), trip_status: 'completed', is_canceled: false, is_simulated: false, ...over,
  };
}

/** `n` synthetic trips inside October's window: ±3 % noise, and `outlierShare` of them ×3 or ×0.25. */
function syntheticTrips(n: number, seed: number, outlierShare = 0, fareFactor = 1): TariffTripRow[] {
  const rng = createRng(seed);
  const from = Date.UTC(2026, 4, 2, 6);
  const span = Date.UTC(2026, 9, 30) - from;
  return Array.from({ length: n }, (_, i) => {
    const start = from + Math.floor((rng.next() * span) / 60_000) * 60_000;
    const km = Math.round((1 + rng.next() * 29) * 100) / 100;
    const minutes = Math.round(km * (1.5 + rng.next()) + 2 + rng.next() * 10);
    let fare = (TRUE_TARIFF.base + TRUE_TARIFF.perKm * km + TRUE_TARIFF.perMin * minutes) * (0.97 + rng.next() * 0.06);
    if (rng.next() < outlierShare) fare *= rng.next() < 0.5 ? 3 : 0.25;
    return trip(`t-${String(i).padStart(4, '0')}`, start, minutes, km, fare * fareFactor);
  });
}

const measure = (rows: readonly TariffTripRow[], year = YEAR, month = MONTH) => measureFareTariff({ rows, year, month });

function measured(record: FareTariffRecord) {
  if (record.source !== 'measured') throw new Error(`expected a measured tariff, got ${JSON.stringify(record)}`);
  return record;
}

const samplesOf = (rows: readonly TariffTripRow[]) => readTariffTrips(rows, tariffWindow(YEAR, MONTH)!).samples;

/** Ordinary least squares, the test's own: the estimator LAD replaces. */
function ordinaryLeastSquares(samples: readonly TariffSample[]): number[] {
  const m = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (const s of samples) {
    const v = [1, s.km, s.minutes];
    for (let i = 0; i < 3; i += 1) {
      for (let j = 0; j < 3; j += 1) m[i][j] += v[i] * v[j];
      m[i][3] += v[i] * (s.fareCents / 100);
    }
  }
  for (let c = 0; c < 3; c += 1) {
    for (let r = c + 1; r < 3; r += 1) {
      const f = m[r][c] / m[c][c];
      for (let k = c; k < 4; k += 1) m[r][k] -= f * m[c][k];
    }
  }
  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r -= 1) {
    let sum = m[r][3];
    for (let c = r + 1; c < 3; c += 1) sum -= m[r][c] * x[c];
    x[r] = sum / m[r][r];
  }
  return x;
}

const TOLERANCE = { base: 0.25, perKm: 0.05, perMin: 0.03 };
const withinTolerance = ([base, perKm, perMin]: readonly number[]) =>
  Math.abs(base - TRUE_TARIFF.base) <= TOLERANCE.base
  && Math.abs(perKm - TRUE_TARIFF.perKm) <= TOLERANCE.perKm
  && Math.abs(perMin - TRUE_TARIFF.perMin) <= TOLERANCE.perMin;

describe('the fit recovers a known tariff and ignores gross outliers', () => {
  const rows = syntheticTrips(600, 4242, 0.08);

  it('LAD lands within a few cents of the parameters the trips were made from', () => {
    const record = measured(measure(rows));
    expect(record.method).toBe('lad_irls');
    expect(record.trips).toBe(600);
    const { base, perKm, perMin } = record.tariff;
    expect(withinTolerance([base, perKm, perMin])).toBe(true);
  });

  it('the minimum fare is the 5th percentile (nearest rank) of the real fares, never the constant 7', () => {
    const fares = samplesOf(rows).map(s => s.fareCents).sort((a, b) => a - b);
    expect(measured(measure(rows)).tariff.minFare).toBe(fares[Math.ceil(0.05 * fares.length) - 1] / 100);
    expect(measured(measure(rows)).tariff.minFare).not.toBe(STANDARD_FARE_TARIFF.minFare);
  });

  it('control: ordinary least squares on the same trips misses the tolerance, so the outliers matter', () => {
    expect(withinTolerance(ordinaryLeastSquares(samplesOf(rows)))).toBe(false);
    // And without the outliers the same tolerance holds for OLS too: the test measures robustness, not luck.
    expect(withinTolerance(ordinaryLeastSquares(samplesOf(syntheticTrips(600, 4242, 0))))).toBe(true);
  });

  it('fitLad answers null for a sample whose normal equations are singular', () => {
    const flat: TariffSample[] = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, km: 5, minutes: 10, fareCents: 1500 }));
    expect(fitLad(flat)).toBeNull();
  });

  it('control: the same sample with spread in km and minutes fits', () => {
    const spread: TariffSample[] = Array.from({ length: 10 }, (_, i) => ({ id: `s${i}`, km: 2 + i, minutes: 5 + ((i * 7) % 11), fareCents: 400 + 115 * (2 + i) + 25 * (5 + ((i * 7) % 11)) }));
    expect(fitLad(spread)).not.toBeNull();
  });
});

describe('the fare band (13.12.2026): the mean and the middle half of the real fares, nothing else', () => {
  const rows = syntheticTrips(600, 4242, 0.08);
  const sample = (fareCents: number, i: number): TariffSample => ({ id: `t${i}`, km: 5, minutes: 12, fareCents });

  it('a measured record carries the band of the trips it was fitted on', () => {
    const fares = samplesOf(rows).map(s => s.fareCents).sort((a, b) => a - b);
    const band = measured(measure(rows)).fareBand;
    expect(band.meanCents).toBe(Math.round(fares.reduce((n, f) => n + f, 0) / fares.length));
    expect(band.lowCents).toBe(fares[Math.ceil(0.25 * fares.length) - 1]);
    expect(band.highCents).toBe(fares[Math.ceil(0.75 * fares.length) - 1]);
    expect(band.lowCents).toBeLessThanOrEqual(band.meanCents);
    expect(band.meanCents).toBeLessThanOrEqual(band.highCents);
  });

  it('nearest rank on a small sample, whatever the order', () => {
    const band = fareBandOf([1000, 400, 2500, 1600, 700, 3100, 1200, 900].map(sample));
    // Sorted: 400 700 900 1000 1200 1600 2500 3100; rank 2 and rank 6.
    expect(band).toEqual({ meanCents: 1425, lowCents: 700, highCents: 1600 });
  });

  it('control: dearer trips give a dearer band, and the band reads no figure but the fare', () => {
    const cheap = fareBandOf([1000, 400, 2500, 1600, 700, 3100, 1200, 900].map(sample));
    const dear = fareBandOf([1000, 400, 2500, 1600, 700, 3100, 1200, 900].map((f, i) => sample(f * 2, i)));
    expect(dear).toEqual({ meanCents: cheap.meanCents * 2, lowCents: cheap.lowCents * 2, highCents: cheap.highCents * 2 });
    const longer = fareBandOf([1000, 400, 2500, 1600, 700, 3100, 1200, 900].map((f, i) => ({ ...sample(f, i), km: 50, minutes: 90 })));
    expect(longer).toEqual(cheap);
  });
});

describe('rows the tariff must not read leave it as it was and are counted per reason', () => {
  const valid = syntheticTrips(300, 77);
  const at = Date.UTC(2026, 6, 15, 10);
  // Each row carries one defect and a fare of 0,50 EUR, which would pull the minimum fare down if it were read.
  const defects: Array<[keyof ReturnType<typeof readTariffTrips>['excluded'], Partial<TariffTripRow>]> = [
    ['simulated', { is_simulated: true }],
    ['simulated', { is_simulated: null }],
    ['notCompleted', { is_canceled: true, trip_status: 'cancelled' }],
    ['notCompleted', { trip_status: 'unknown' }],
    ['noTimes', { end_at: null }],
    ['noTimes', { start_at: 'kein Datum' }],
    ['outsideWindow', { start_at: iso(FROM_MS - 86_400_000), end_at: iso(FROM_MS - 86_400_000 + 600_000) }],
    ['fareUnreadable', { price_amount: 'abc' }],
    ['fareUnreadable', { price_amount: '0.00' }],
    ['kmUnreadable', { km: '0' }],
    ['kmUnreadable', { km: null }],
    ['kmUnreadable', { km: '12 km' }],
    ['overCap', { km: '250' }],
    ['overCap', { end_at: iso(at + 13 * 3_600_000) }],
  ];
  const absurd = defects.flatMap(([, over], k) =>
    Array.from({ length: 4 }, (_, j) => trip(`x-${k}-${j}`, at + (k * 4 + j) * 60_000, 10, 4, 0.5, over)));
  const madeValid = defects.flatMap((_, k) =>
    Array.from({ length: 4 }, (__, j) => trip(`x-${k}-${j}`, at + (k * 4 + j) * 60_000, 10, 4, 0.5)));

  it('the tariff is the one of the valid rows alone', () => {
    expect(measure([...valid, ...absurd]).tariff).toEqual(measure(valid).tariff);
  });

  it('every excluded row is counted under the first reason it fails', () => {
    const record = measured(measure([...valid, ...absurd]));
    expect(record.trips).toBe(300);
    const expected = { simulated: 0, notCompleted: 0, noTimes: 0, outsideWindow: 0, fareUnreadable: 0, kmUnreadable: 0, overCap: 0 };
    for (const [reason] of defects) expected[reason] += 4;
    expect(record.excluded).toEqual(expected);
  });

  it('control: the same rows without their defect do move the tariff', () => {
    expect(measure([...valid, ...madeValid]).tariff).not.toEqual(measure(valid).tariff);
  });
});

describe('fewer than 200 usable trips: the standard tariff, said out loud', () => {
  it('199 usable trips give the old constants and the owner\'s wording', () => {
    const record = measure([...syntheticTrips(TARIFF_MIN_SAMPLE - 1, 9), trip('z-sim', Date.UTC(2026, 6, 1, 9), 10, 3, 12, { is_simulated: true })]);
    expect(record).toMatchObject({ source: 'standard', reason: 'too_few_trips', trips: 199 });
    expect(record.tariff).toEqual(STANDARD_FARE_TARIFF);
    expect(fareTariffLines(record)).toContainEqual(['Tarif', 'Standard (zu wenige echte Fahrten: 199)']);
    expect(fareTariffLines(record)).toContainEqual(['Tarif Methode', 'feste Standardwerte (Rueckfall), nicht gemessen']);
  });

  it('control: 200 usable trips are measured', () => {
    const record = measure(syntheticTrips(TARIFF_MIN_SAMPLE, 9));
    expect(record.source).toBe('measured');
    expect(fareTariffLines(record)).toContainEqual(['Tarif', 'gemessen aus echten Fahrten der Firma']);
  });

  it('a fit that would charge less per km than nothing is not used either', () => {
    const falling = Array.from({ length: 250 }, (_, i) => trip(`f-${i}`, Date.UTC(2026, 5, 1, 8) + i * 3_600_000, 5 + (i % 7), 1 + (i % 20), 40 - (1 + (i % 20))));
    const record = measure(falling);
    expect(record).toMatchObject({ source: 'standard', reason: 'implausible_fit', trips: 250 });
    expect(record.tariff).toEqual(STANDARD_FARE_TARIFF);
    expect(fareTariffLines(record)).toContainEqual(['Tarif', 'Standard (Messung nicht plausibel)']);
  });

  it('control: the same trips with a fare that grows with the distance are measured', () => {
    const rising = Array.from({ length: 250 }, (_, i) => trip(`f-${i}`, Date.UTC(2026, 5, 1, 8) + i * 3_600_000, 5 + (i % 7), 1 + (i % 20), 4 + 1.2 * (1 + (i % 20)) + 0.3 * (5 + (i % 7))));
    expect(measure(rising).source).toBe('measured');
  });

  it('nothing read: the standard tariff and "nicht gelesen" on every line that needs the trips', () => {
    const lines = fareTariffLines(notReadFareTariff());
    expect(lines).toContainEqual(['Tarif', 'Standard (echte Fahrten nicht gelesen)']);
    expect(lines).toContainEqual(['Tarif Zeitraum', 'nicht gelesen']);
    expect(lines).toContainEqual(['Tarif Fahrten gemessen', 'nicht gelesen']);
    expect(lines).toContainEqual(['Tarif Grundpreis (EUR)', 4]);
    expect(lines).toContainEqual(['Tarif Untergrenze vor Streuung (EUR)', 7]);
  });
});

describe('the window: the simulated month and the five calendar months before it, by ride start in Europe/Berlin', () => {
  const count = (starts: number[], year = YEAR, month = MONTH) =>
    readTariffTrips(starts.map((s, i) => trip(`w-${i}`, s, 10, 3, 12)), tariffWindow(year, month)!);

  it('names its days and its instants', () => {
    expect(tariffWindow(YEAR, MONTH)).toMatchObject({ firstDay: '2026-05-01', lastDay: '2026-10-31', timeZone: 'Europe/Berlin', fromMs: FROM_MS, toMs: TO_MS });
    // Across a year, and across the spring change of the clocks (March 2027: CET start, CEST end).
    expect(tariffWindow(2027, 1)).toMatchObject({ firstDay: '2026-08-01', lastDay: '2027-01-31' });
    expect(tariffWindow(2027, 3)).toMatchObject({ fromMs: Date.UTC(2026, 8, 30, 22), toMs: Date.UTC(2027, 2, 31, 22) });
    expect(tariffWindow(YEAR, 13)).toBeNull();
  });

  it('counts the first instant and the last minute, and nothing a millisecond or a day outside', () => {
    const read = count([FROM_MS, FROM_MS - 1, FROM_MS - 86_400_000, TO_MS - 60_000, TO_MS, TO_MS + 86_400_000]);
    expect(read.samples.map(s => s.id)).toEqual(['w-0', 'w-3']);
    expect(read.excluded.outsideWindow).toBe(4);
  });

  it('control: the trip a day before the window, moved one day inward, counts', () => {
    expect(count([FROM_MS - 86_400_000 + 86_400_000]).samples).toHaveLength(1);
    expect(count([FROM_MS - 86_400_000]).samples).toHaveLength(0);
  });

  it('in a month whose window spans the spring change, 00:00 Berlin on either side is the boundary', () => {
    const from = Date.UTC(2026, 8, 30, 22);
    const to = Date.UTC(2027, 2, 31, 22);
    const read = count([from, from - 1, to - 1, to], 2027, 3);
    expect(read.samples.map(s => s.id)).toEqual(['w-0', 'w-2']);
  });

  it('control: a UTC-midnight boundary would count a ride at 00:30 on 1 April, Berlin time; this window does not', () => {
    const halfPastMidnight = Date.UTC(2027, 2, 31, 22, 30);
    expect(halfPastMidnight).toBeLessThan(Date.UTC(2027, 3, 1));
    expect(count([halfPastMidnight], 2027, 3).excluded.outsideWindow).toBe(1);
  });
});

describe('determinism', () => {
  const rows = syntheticTrips(400, 31, 0.05);

  it('the same rows in another order give the same record', () => {
    const shuffled = [...rows].reverse();
    expect(JSON.stringify(measure(shuffled))).toBe(JSON.stringify(measure(rows)));
  });

  it('control: changed fares change the record', () => {
    const changed = rows.map((r, i) => (i < 40 ? { ...r, price_amount: (Number(r.price_amount) * 1.2).toFixed(2) } : r));
    expect(JSON.stringify(measure(changed))).not.toBe(JSON.stringify(measure(rows)));
  });
});

// ── The month: the tariff reaches the fares, and nothing else ────────────────

const fixture = (seed: number, extra: Partial<FullMonthInput> = {}) =>
  buildFixtureMonth({ year: YEAR, month: MONTH, seed, extra: { ...closingExtra(YEAR, MONTH), ...extra } });

const completed = (r: FullMonthResult) => r.month.rides.filter(ride => ride.status === 'completed');
const withoutId = (r: FullMonthResult) => r.month.rides.map(ride => ({ ...ride, tripId: undefined }));
/** Everything about a ride but its fare and its id (the id hashes the run, which names the tariff). */
const shapeOf = (r: FullMonthResult) => r.month.rides.map(ride => ({ ...ride, tripId: undefined, fare: undefined }));

describe('a measured month', () => {
  const tariff = measure(syntheticTrips(400, 5));
  const dearer = measure(syntheticTrips(400, 5, 0, 1.5));

  it('is byte-identical for the same inputs and seed', async () => {
    const [a, b] = [await fixture(4711, { fareTariff: tariff }), await fixture(4711, { fareTariff: tariff })];
    expect(JSON.stringify(a.month.rides)).toBe(JSON.stringify(b.month.rides));
    expect(JSON.stringify(a.provenance)).toBe(JSON.stringify(b.provenance));
    expect(a.provenance.fareTariff).toEqual(tariff);
  });

  it('control: another seed gives another month', async () => {
    const [a, b] = [await fixture(4711, { fareTariff: tariff }), await fixture(4712, { fareTariff: tariff })];
    expect(JSON.stringify(a.month.rides)).not.toBe(JSON.stringify(b.month.rides));
  });

  it('prices every completed ride with the tariff and its noise band, inside the noise band around the floored fare', async () => {
    const month = await fixture(4711, { fareTariff: tariff });
    const t = tariff.tariff;
    for (const ride of completed(month)) {
      const raw = t.base + t.perKm * ride.km + t.perMin * ((ride.endMs! - ride.startMs!) / 60_000);
      // The floor comes before the noise (4.7.0): a floored fare may sit up to 10 % under minFare.
      const base = Math.max(t.minFare, raw);
      expect(ride.fare).toBeGreaterThanOrEqual(Math.floor(base * 0.9 * 100) / 100);
      expect(ride.fare).toBeLessThanOrEqual(Math.ceil(base * 1.12 * 100) / 100);
    }
  });

  it('dearer real trips give a dearer tariff and dearer fares, and move no time, place or distance', async () => {
    expect(dearer.tariff.perKm).toBeGreaterThan(tariff.tariff.perKm);
    const [cheap, dear] = [await fixture(4711, { fareTariff: tariff }), await fixture(4711, { fareTariff: dearer })];
    expect(shapeOf(dear)).toEqual(shapeOf(cheap));
    const sum = (r: FullMonthResult) => completed(r).reduce((n, ride) => n + ride.fare, 0);
    expect(sum(dear)).toBeGreaterThan(sum(cheap) * 1.3);
  });

  it('doubling every Uber Umsatz leaves every ride as it was: the tariff never reads an earnings figure', async () => {
    const base = closingExtra(YEAR, MONTH);
    const doubled = { ...base.uber!, days: base.uber!.days.map(d => ({ ...d, figures: { ...d.figures, umsatzCents: d.figures.umsatzCents * 2 } })) };
    const [plain, twice] = [await fixture(4711, { fareTariff: tariff }), await fixture(4711, { fareTariff: tariff, uber: doubled })];
    expect(withoutId(twice)).toEqual(withoutId(plain));
    expect(twice.provenance.fareTariff).toEqual(plain.provenance.fareTariff);
  });

  it('control: a tariff nudged toward the doubled Umsatz would have changed the fares', async () => {
    const nudged: FareTariffRecord = { ...tariff, tariff: { ...tariff.tariff, perKm: tariff.tariff.perKm * 2 } };
    const [plain, pushed] = [await fixture(4711, { fareTariff: tariff }), await fixture(4711, { fareTariff: nudged })];
    expect(withoutId(pushed)).not.toEqual(withoutId(plain));
  });
});

describe('the standard tariff is today\'s constants, and the generator\'s anchors do not move', () => {
  it('names 4 + 1,15/km + 0,25/min with a minimum of 7', () => {
    expect(STANDARD_FARE_TARIFF).toEqual({ base: 4, perKm: 1.15, perMin: 0.25, minFare: 7 });
  });

  it('a month with no tariff and one with the not-read record are the same month, run id included', async () => {
    const [absent, explicit] = [await buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711 }), await buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711, extra: { fareTariff: notReadFareTariff() } })];
    expect(JSON.stringify(explicit.month.rides)).toBe(JSON.stringify(absent.month.rides));
    expect(explicit.provenance.runId).toBe(absent.provenance.runId);
  });

  it('a too-few-trips month prices its rides exactly as a not-read one; only the run id says which', async () => {
    const tooFew = measure(syntheticTrips(50, 3));
    const [notRead, few] = [await fixture(4711, { fareTariff: notReadFareTariff() }), await fixture(4711, { fareTariff: tooFew })];
    expect(withoutId(few)).toEqual(withoutId(notRead));
    expect(few.provenance.runId).not.toBe(notRead.provenance.runId);
  });

  it('control: a measured tariff on the same month changes the fares', async () => {
    const [notRead, measuredMonth] = [await fixture(4711, { fareTariff: notReadFareTariff() }), await fixture(4711, { fareTariff: measure(syntheticTrips(400, 5)) })];
    expect(completed(measuredMonth).map(r => r.fare)).not.toEqual(completed(notRead).map(r => r.fare));
  });
});
