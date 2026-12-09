import { describe, expect, it, vi } from 'vitest';

// The screens read nothing at import; the client is only named.
vi.mock('../lib/supabase', () => ({ supabase: {} }));
import { computeLohnartSeconds } from './historicalWorkingHoursCleanEngine';
import { premiumPayFor, PREMIUM_RATES } from './premiumRates';
import { computeFinalSalaryCents } from '../components/HistoricalWorkingHoursWizard';
import { computeGrossBreakdown, shiftBuckets } from '../components/HistoricalReconciliationWizard';
import { calcExpectedBrutto, computeNightBuckets } from '../components/MonatsplanungStundennachweisPreview';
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
  // Sat 22:00 to Sun 05:00: night-25 3 h (1125), night-40 4 h (2400), Sunday 5 h (3750).
  { name: 'Sat 22:00 to Sun 05:00', y: 2026, m: 12, d: 5, from: '22:00', to: '05:00', holidays: [], handCents: 1125 + 2400 + 3750 },
  // A holiday Sunday pays the holiday rate and not the Sunday one: 6 h x 15 x 125 %.
  { name: 'Sunday that is a holiday', y: 2027, m: 10, d: 3, from: '10:00', to: '16:00', holidays: ['2027-10-03'], handCents: 11250 },
  // 24.12. counts from 14:00 and pays 150 %: 4 h x 15 x 150 %.
  { name: '24.12. 12:00 to 18:00', y: 2026, m: 12, d: 24, from: '12:00', to: '18:00', holidays: [], handCents: 9000 },
  // 31.12. counts from 14:00 and pays 125 %: 4 h x 15 x 125 %.
  { name: '31.12. 12:00 to 18:00', y: 2026, m: 12, d: 31, from: '12:00', to: '18:00', holidays: [], handCents: 7500 },
  { name: 'Weekday 01:00 to 05:00', y: 2026, m: 12, d: 9, from: '01:00', to: '05:00', holidays: [], handCents: 1500 },
  { name: 'Sun 22:00 to Mon 03:00', y: 2026, m: 12, d: 6, from: '22:00', to: '03:00', holidays: [], handCents: 750 + 1800 + 3750 },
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

  it('D: the night minutes it shows open at 20:00 like the table (20-24 and 04-06 at 25, 00-04 at 40)', () => {
    const start = new Date(2026, 11, 9, 19, 0).getTime();
    const nb = computeNightBuckets(start, start + 12 * 3600000);
    expect([nb.n23_00, nb.n00_04, nb.n04_06]).toEqual([240, 240, 120]);
  });

  it('the table is the one the spec approved', () => {
    expect(['night25', 'night40', 'sunday', 'holiday125', 'holiday150'].map(k => PREMIUM_RATES[k as keyof typeof PREMIUM_RATES].percent)).toEqual([25, 40, 50, 125, 150]);
  });
});
