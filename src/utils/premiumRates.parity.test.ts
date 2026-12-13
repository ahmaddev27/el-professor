import { describe, expect, it, vi } from 'vitest';

// The screens read nothing at import; the client is only named.
vi.mock('../lib/supabase', () => ({ supabase: {} }));
import { computeLohnartSeconds } from './historicalWorkingHoursCleanEngine';
import { premiumPayFor, PREMIUM_RATES, NIGHT_PREMIUM_START_HOUR } from './premiumRates';
import { computeFinalSalaryCents } from '../components/HistoricalWorkingHoursWizard';
import { buildDriverPdfRows, computeGrossBreakdown, shiftBuckets } from '../components/HistoricalReconciliationWizard';
import { calcExpectedBrutto, computeNightBuckets } from '../components/MonatsplanungStundennachweisPreview';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { salaryInCents, type DayRow } from '../pages/StundennachweisPage';

/**
 * Four modules price a premium, and they must not drift from the one table (premiumRates.ts).
 *
 * A (`computeFinalSalaryCents`), B (`computeGrossBreakdown`), C (`salaryInCents`) and D
 * (`calcExpectedBrutto`) each take the same shift and must pay exactly what `premiumPayFor`
 * pays on the classifier's buckets. A module that kept a factor of its own, a window of its
 * own, or a cap of its own, fails here and only here. The hand-written cents are the spec's
 * rule worked on paper at 15,00 EUR per hour.
 */

const RATE_CENTS = 1500;
const BUNDESLAND = 'NW';
const pad = (n: number) => String(n).padStart(2, '0');
const key = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const hhmm = (mins: number) => `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;

interface Case {
  name: string;
  y: number; m: number; d: number;
  from: string; to: string;
  holidays: string[];
  /** Premium cents worked out by hand, null where the rule under test is the classifier's. */
  handCents: number | null;
}

const CASES: Case[] = [
  // Sat 22:00 to Sun 05:00: night-25 2 h (750; 23-24 Sat + 04-05 Sun), night-40 4 h (2400), Sunday 5 h (3750).
  { name: 'Sat 22:00 to Sun 05:00', y: 2026, m: 12, d: 5, from: '22:00', to: '05:00', holidays: [], handCents: 750 + 2400 + 3750 },
  // A holiday Sunday pays the holiday rate and not the Sunday one: 6 h x 15 x 125 %.
  { name: 'Sunday that is a holiday', y: 2027, m: 10, d: 3, from: '10:00', to: '16:00', holidays: ['2027-10-03'], handCents: 11250 },
  // 24.12. counts from 14:00 and pays 150 %: 4 h x 15 x 150 %.
  { name: '24.12. 12:00 to 18:00', y: 2026, m: 12, d: 24, from: '12:00', to: '18:00', holidays: [], handCents: 9000 },
  // 31.12. counts from 14:00 and pays 125 %: 4 h x 15 x 125 %.
  { name: '31.12. 12:00 to 18:00', y: 2026, m: 12, d: 31, from: '12:00', to: '18:00', holidays: [], handCents: 7500 },
  { name: 'Weekday 01:00 to 05:00', y: 2026, m: 12, d: 9, from: '01:00', to: '05:00', holidays: [], handCents: 1500 },
  { name: 'Sun 22:00 to Mon 03:00', y: 2026, m: 12, d: 6, from: '22:00', to: '03:00', holidays: [], handCents: 375 + 1800 + 3750 },
  { name: 'Weekday 00:00 to 06:00', y: 2026, m: 12, d: 9, from: '00:00', to: '06:00', holidays: [], handCents: null },
  { name: 'Weekday 04:00 to 06:00', y: 2026, m: 12, d: 9, from: '04:00', to: '06:00', holidays: [], handCents: null },
];

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const span = (c: Case) => {
  const f = mins(c.from), e = mins(c.to);
  const absTo = e > f ? e : e + 1440;
  return { startMs: new Date(c.y, c.m - 1, c.d, 0, f).getTime(), endMs: new Date(c.y, c.m - 1, c.d, 0, absTo).getTime(), minutes: absTo - f };
};
const expected = (c: Case) => {
  const { startMs, endMs } = span(c);
  const buckets = computeLohnartSeconds(startMs, endMs, new Set(c.holidays));
  return { buckets, cents: premiumPayFor(buckets, RATE_CENTS).zuschlaegeCents };
};

function dayRow(c: Case): DayRow {
  const { minutes } = span(c);
  const date = new Date(c.y, c.m - 1, c.d);
  return {
    dayIndex: 0, date, weekday: '', isSat: date.getDay() === 6, isSun: date.getDay() === 0, isHol: c.holidays.includes(key(c.y, c.m, c.d)),
    von1: c.from, bis1: c.to, von2: '', bis2: '', von3: '', bis3: '',
    grundlohn: hhmm(minutes), nachtarbeit: '', nachtarbeit04: '', samstag: '', sonntag: '', feiertag: '', weihnachten: '',
    noteHighlight: false,
  };
}

describe('the four money modules pay what the one premium table pays', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      const { startMs, endMs, minutes } = span(c);
      const { buckets, cents } = expected(c);
      const baseCents = Math.round((minutes * RATE_CENTS) / 60);

      if (c.handCents != null) {
        it('the classifier and the table give the hand-written cents', () => {
          expect(cents).toBe(c.handCents);
        });
      }

      it('A: computeFinalSalaryCents', () => {
        const r = computeFinalSalaryCents({
          driverId: null, driverName: 'DEMO Fahrer', hourlyCents: RATE_CENTS,
          baseSec: buckets.baseSec, night25Sec: buckets.night25Sec, night40Sec: buckets.night40Sec,
          sundaySec: buckets.sundaySec, holidaySec: buckets.holidaySec, holiday150Sec: buckets.holiday150Sec,
          totalSec: buckets.totalSec,
        });
        expect(r.finalSalaryCents - r.basePayCents).toBe(cents);
      });

      it('B: computeGrossBreakdown over the engine buckets of the shift', () => {
        const b = shiftBuckets(c.y, c.m, c.d, c.from, c.to, new Set(c.holidays));
        const r = computeGrossBreakdown(b, minutes, RATE_CENTS);
        expect(r.zuschlaegeCents).toBe(cents);
        expect(r.grossCents).toBe(baseCents + cents);
      });

      it('C: salaryInCents', () => {
        expect(salaryInCents([dayRow(c)], RATE_CENTS) - baseCents).toBe(cents);
      });

      it('D: calcExpectedBrutto', () => {
        const shift = { block_start_ms: startMs, paid_end_ms: endMs, paid_duration_minutes: minutes } as Parameters<typeof calcExpectedBrutto>[0][number];
        const brutto = calcExpectedBrutto([shift], RATE_CENTS / 100, c.holidays.length ? BUNDESLAND : null);
        expect(Math.round((brutto ?? 0) * 100) - baseCents).toBe(cents);
      });
    });
  }

  it('D: the night minutes it shows open at 23:00 like the table (23-24 and 04-06 at 25, 00-04 at 40)', () => {
    const start = new Date(2026, 11, 9, 19, 0).getTime();
    const nb = computeNightBuckets(start, start + 12 * 3600000);
    expect([nb.n23_00, nb.n00_04, nb.n04_06]).toEqual([60, 240, 120]);
  });

  it('the table is the one the spec approved', () => {
    expect(['night25', 'night40', 'sunday', 'holiday125', 'holiday150'].map(k => PREMIUM_RATES[k as keyof typeof PREMIUM_RATES].percent)).toEqual([25, 40, 50, 125, 150]);
  });
});

/**
 * B through its real path: a cross-midnight trip is cut into a day-D piece (to 23:59) and a day-D+1
 * piece (from 00:00), and the D+1 piece is classified as work begun before 0 Uhr (§ 3b Abs. 3 EStG).
 * The printed von/bis carry deterministic buffers, so the expectation is read off the printed rows.
 *
 * Hand formula at 15,00 EUR per hour, one rounding per bucket:
 *   cents(bucket) = round(seconds / 3600 * 1500 * percent / 100), percents 25 / 40 / 50.
 * Sat 07.03.2026 -> Sun 08.03.: night25 = Sat piece + Sunday piece after 04:00, night40 = 4 h,
 * sunday = the Sunday piece, holiday 0.
 * Sun 08.03.2026 -> Mon 09.03.: night25 = Sunday piece (von to 23:59), night40 = the Monday piece
 * (00:00 to bis, all of it before 04:00), sunday = Sunday piece + the Monday piece (Nr. 2), holiday 0.
 *
 * Mutation control (run by hand): drop the `s.begunAtMs` argument in `buildDriverPdfRows`;
 * both cases below fail.
 */
function crossTrip(date: string, from: string, to: string): FahrtenbuchTrip {
  return {
    id: 'demo-trip', company_id: 'c-1', import_id: 'imp-1', trip_date: date, start_time: from, end_time: to,
    duration_minutes: null, original_driver_id: 'd1', original_driver_name: 'DEMO Fahrer',
    assigned_driver_id: 'd1', assigned_driver_name: 'DEMO Fahrer', car_id: null, car_identifier: 'DEMO-1',
    raw_data_json: {}, is_canceled: false, source_row_index: 1,
  } as unknown as FahrtenbuchTrip;
}
const minOf = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const centsOf = (sec: number, percent: number) => Math.round((sec / 3600) * RATE_CENTS * percent / 100);

describe('B: a cross-midnight trip carries the midnight rule through buildDriverPdfRows', () => {
  const printed = (date: Date, rows: ReturnType<typeof buildDriverPdfRows>['rows']) => {
    const r = rows.find(x => x.date.getTime() === date.getTime())!;
    return { von: minOf(r.von1), bis: minOf(r.bis1) };
  };

  it('Sat 22:00 to Sun 05:00', () => {
    const out = buildDriverPdfRows([crossTrip('2026-03-07', '22:00:00', '05:00:00')], 'd1', 3, 2026, new Set());
    const sat = printed(new Date(2026, 2, 7), out.rows);
    const sun = printed(new Date(2026, 2, 8), out.rows);
    expect(sat.von).toBeGreaterThanOrEqual(20 * 60);
    expect(sun.von).toBe(0);
    expect(sun.bis).toBeGreaterThan(4 * 60);
    const T = sun.bis * 60;
    const satNight = (1439 - NIGHT_PREMIUM_START_HOUR * 60) * 60; // only 23:00-23:59 is night-25 since 13.12.2026
    expect(out.buckets).toEqual({ night25Sec: satNight + T - 4 * 3600, night40Sec: 4 * 3600, sundaySec: T, holidaySec: 0, holiday150Sec: 0 });
    const hand = centsOf(satNight + T - 4 * 3600, 25) + centsOf(4 * 3600, 40) + centsOf(T, 50);
    expect(computeGrossBreakdown(out.buckets, out.grundlohnMinutes, RATE_CENTS).zuschlaegeCents).toBe(hand);
  });

  it('Sun 22:00 to Mon 03:00', () => {
    const out = buildDriverPdfRows([crossTrip('2026-03-08', '22:00:00', '03:00:00')], 'd1', 3, 2026, new Set());
    const sun = printed(new Date(2026, 2, 8), out.rows);
    const mon = printed(new Date(2026, 2, 9), out.rows);
    expect(sun.von).toBeGreaterThanOrEqual(20 * 60);
    expect(mon.von).toBe(0);
    expect(mon.bis).toBeLessThanOrEqual(4 * 60);
    const S = (1439 - sun.von) * 60, T = mon.bis * 60;
    const sunNight = (1439 - NIGHT_PREMIUM_START_HOUR * 60) * 60; // only 23:00-23:59 is night-25 since 13.12.2026
    expect(out.buckets).toEqual({ night25Sec: sunNight, night40Sec: T, sundaySec: S + T, holidaySec: 0, holiday150Sec: 0 });
    const hand = centsOf(sunNight, 25) + centsOf(T, 40) + centsOf(S + T, 50);
    expect(computeGrossBreakdown(out.buckets, out.grundlohnMinutes, RATE_CENTS).zuschlaegeCents).toBe(hand);
  });
});

/**
 * B prints what it pays: the five printed columns are the buckets the money sums for the row's
 * shifts (minutes), and the Weihn. column is filled (it printed '' before).
 *
 * Mutation control (run by hand): print `weihnachten` as '' in buildDriverPdfRows; the 24.12. case fails.
 */
describe('B: printed columns equal the paid buckets', () => {
  const sec = (min: number) => min * 60;
  for (const [name, date, from, to, month] of [
    ['Sat 22:00 to Sun 05:00', '2026-03-07', '22:00:00', '05:00:00', 3],
    ['Sun 22:00 to Mon 03:00', '2026-03-08', '22:00:00', '03:00:00', 3],
  ] as const) {
    it(name, () => {
      const out = buildDriverPdfRows([crossTrip(date, from, to)], 'd1', month, 2026, new Set());
      expect([sec(out.totals.nachtarbeit), sec(out.totals.nacht04), sec(out.totals.sonntag)])
        .toEqual([out.buckets.night25Sec, out.buckets.night40Sec, out.buckets.sundaySec]);
    });
  }

  it('24.12.2026 12:00 to 18:00 prints Feiertag and Weihn. hours from 14:00', () => {
    const t = { ...crossTrip('2026-12-24', '12:00:00', '18:00:00') };
    const out = buildDriverPdfRows([t], 'd1', 12, 2026, new Set());
    const row = out.rows[23];
    expect(row.weihnachten).not.toBe('');
    expect(sec(out.totals.weihnachten)).toBe(out.buckets.holiday150Sec);
    expect(sec(out.totals.feiertag)).toBe(out.buckets.holidaySec);
    expect(out.buckets.holiday150Sec).toBeGreaterThan(0);
  });
});

/**
 * B, Brandenburg 31.10.2026 (Reformationstag, a Saturday) 22:00 to 01.11. 03:00: B's holiday set is the
 * year's whole table, so the day before a 00:00 piece is in it. Carried 00-03 is holiday time (not Sunday,
 * although 01.11. is a Sunday); the trip's 23:59 cut costs one minute of the 23-24 part, as in the money.
 */
describe('B: a holiday carries past midnight as holiday time, not Sunday', () => {
  it('BB 31.10. 22:00 to 01.11. 03:00', () => {
    const holidays = new Set(['2026-10-31']);
    const trip = crossTrip('2026-10-31', '22:00:00', '03:00:00');
    const sum = (month: number, year: number) => buildDriverPdfRows([trip], 'd1', month, year, holidays).buckets;
    const a = sum(10, 2026), b = sum(11, 2026);
    // The trip is normalised to 21:52 to 23:59 and 00:00 to 03:15 (the app's own cut), all of it holiday time.
    // Since 13.12.2026 only 23:00-24:00 of the holiday evening is night-25 (3540 s); 21:52-23:00 is
    // Grundlohn but still holiday. October has no 00-04 piece.
    expect(a.holidaySec).toBe(7620);
    expect(a.night25Sec).toBe(3540);
    expect(a.night40Sec).toBe(0);
    expect(b.holidaySec).toBe(11700);
    expect(b.night40Sec).toBe(11700);
    expect(a.sundaySec + b.sundaySec).toBe(0);
  });
});
