import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

import { buildPdfRows, calcExpectedBrutto, pruefPdfNight } from './MonatsplanungStundennachweisPreview';
import { premiumPayFor } from '../utils/premiumRates';

/**
 * The printed day columns are what is paid: the engine's buckets of the same spans, each classified
 * with the start of its own block. Invented driver; times are Europe/Berlin.
 *
 * Hand values (15,00 EUR per hour):
 *  - Sat 07.03.2026 22:00 to Sun 05:00 and Sun 08.03. 22:00 to Mon 09.03. 03:00: night25 =
 *    Sat 1 h (23-24) + Sun 04-05 1 h + Sun 23-24 1 h = 3 h, night40 = 4 h + 3 h = 7 h (begun before 0 Uhr),
 *    Sunday = 5 h (Sun 00-05) + 2 h (22-24) + 3 h (Mon 00-03, Nr. 2 carry) = 10 h.
 *  - 24.12.2026 12:00 to 18:00: 150 class from 14:00 = 4 h, Feiertag column 4 h as well.
 *  - 31.12.2026 22:00 to 24:00: Feiertag 2 h (31.12. from 14:00), no 150.
 *
 * Mutation control (run by hand): leave `begun_at_ms` out of the classifier call in buildPdfDayRow;
 * the first test fails (00-04 is then paid and printed at 25 %).
 */
type Group = Parameters<typeof buildPdfRows>[0];
type Shift = Group['shifts'][number];
const MIN = 60_000;
const at = (d: string, t: string) => new Date(`${d}T${t}`).getTime();

function shift(id: string, date: string, start: string, endDate: string, end: string): Shift {
  const startMs = at(date, start), endMs = at(endDate, end);
  const minutes = Math.round((endMs - startMs) / MIN);
  return {
    block_id: id, driver_id: 'drv-demo', driver_name: 'DEMO Fahrer', vehicle: 'DEMO-1', service_date: date,
    block_start_ms: startMs, block_end_ms: endMs, duration_minutes: minutes, paid_end_ms: endMs, paid_duration_minutes: minutes,
    minimum_applied: false, minimum_added_minutes: 0, trip_count: 3, assignment_source: 'planner',
    night_23_00: 0, night_00_04: 0, night_04_06: 0, nachtarbeit_minutes: 0, nacht0bis4_minutes: 0,
    dienstzeit_exception: false, tageslimit_exception: false, monatslimit_exception: false, manual_exception: false, exception_reason: '',
  };
}
function group(shifts: Shift[]): Group {
  return {
    driver_id: 'drv-demo', driver_name: 'DEMO Fahrer', personalnummer: null, shifts, trips: 3, total_minutes: 0, work_days: 1,
    night_23_00: 0, night_00_04: 0, night_04_06: 0, night_total: 0, nachtarbeit_minutes: 0, nacht0bis4_minutes: 0,
    sunday_minutes: 0, holiday_minutes: 0, manual_exceptions: 0, dienstzeit_exceptions: 0, tageslimit_exceptions: 0, monatslimit_exceptions: 0,
    premium_buckets: { night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 },
    hourly_rate: 15, target_salary: null, min_salary: null, max_salary: null, expected_brutto: null,
  } as unknown as Group;
}
const H = 60;

describe('D: printed columns equal what is paid', () => {
  const g = group([
    shift('a', '2026-03-07', '22:00:00', '2026-03-08', '05:00:00'),
    shift('b', '2026-03-08', '22:00:00', '2026-03-09', '03:00:00'),
  ]);
  const { totals } = buildPdfRows(g, 3, 2026, 'NW');

  it('prints the hand-worked hours', () => {
    expect(totals.nachtarbeit).toBe(3 * H);
    expect(totals.nacht04).toBe(7 * H);
    expect(totals.sonntag).toBe(10 * H);
    expect(totals.feiertag).toBe(0);
    expect(totals.weihnachten).toBe(0);
  });

  it('priced once, the printed seconds give the premium of calcExpectedBrutto, to the cent', () => {
    const printed = premiumPayFor({
      night25Sec: totals.nachtarbeit * 60, night40Sec: totals.nacht04 * 60, sundaySec: totals.sonntag * 60,
      holidaySec: totals.feiertag * 60, holiday150Sec: totals.weihnachten * 60,
    }, 1500).zuschlaegeCents;
    const base = (totals.grundlohn * 1500) / 60;
    expect(Math.round(base + printed) / 100).toBe(calcExpectedBrutto(g.shifts, 15, 'NW'));
  });
});

describe('D: Feiertag and Weihnachten columns', () => {
  it('24.12. from 14:00 and 31.12. from 14:00', () => {
    const g = group([
      shift('x', '2026-12-24', '12:00:00', '2026-12-24', '18:00:00'),
      shift('y', '2026-12-31', '22:00:00', '2027-01-01', '05:00:00'),
    ]);
    const { rows, totals } = buildPdfRows(g, 12, 2026, 'NW');
    const r24 = rows[23], r31 = rows[30];
    expect([r24.feiertag, r24.weihnachten]).toEqual(['04:00', '04:00']);
    expect([r31.feiertag, r31.weihnachten, r31.isHol]).toEqual(['02:00', '', false]);
    expect(totals.weihnachten).toBe(4 * H);
  });
});

/**
 * Merging and compression carry buckets, never a start. Mutation control (run by hand): classify a
 * merged row again with the earliest start of its blocks; the touching case fails.
 */
describe('D: merged and compressed rows keep each block\'s own buckets', () => {
  const printedPremium = (t: ReturnType<typeof buildPdfRows>['totals']) => premiumPayFor({
    night25Sec: t.nachtarbeit * 60, night40Sec: t.nacht04 * 60, sundaySec: t.sonntag * 60,
    holidaySec: t.feiertag * 60, holiday150Sec: t.weihnachten * 60,
  }, 1500).zuschlaegeCents;

  it('touching blocks: Tue 22:00 to Wed 01:00 and Wed 01:00 to 03:00', () => {
    const g = group([
      shift('a', '2026-03-10', '22:00:00', '2026-03-11', '01:00:00'),
      shift('b', '2026-03-11', '01:00:00', '2026-03-11', '03:00:00'),
    ]);
    const { rows, totals } = buildPdfRows(g, 3, 2026, 'NW');
    // Wed 00:00-01:00 belongs to a block begun before 0 Uhr (40 %); 01:00-03:00 to one begun after (25 %).
    expect([rows[10].nachtarbeit04, rows[10].nachtarbeit]).toEqual(['01:00', '02:00']);
    const base = (totals.grundlohn * 1500) / 60;
    expect(Math.round(base + printedPremium(totals)) / 100).toBe(calcExpectedBrutto(g.shifts, 15, 'NW'));
  });

  it('four blocks: the gap bridged by compression is not printed as night', () => {
    const g = group([
      shift('d', '2026-03-17', '05:00:00', '2026-03-17', '06:00:00'),
      shift('a', '2026-03-17', '20:00:00', '2026-03-17', '21:00:00'),
      shift('b', '2026-03-17', '21:30:00', '2026-03-17', '22:30:00'),
      shift('c', '2026-03-17', '23:00:00', '2026-03-17', '23:30:00'),
    ]);
    const { rows, totals } = buildPdfRows(g, 3, 2026, 'NW');
    expect(rows[16].von3).not.toBe('');
    // 1 h (05-06) + 0,5 h (23:00-23:30) are night (23:00 window); 20-21 and 21:30-22:30 are Grundlohn now; the 21:00-21:30 gap is unpaid.
    expect([totals.nachtarbeit, totals.nacht04]).toEqual([90, 0]);
    const base = (totals.grundlohn * 1500) / 60;
    // night25 1,5 h x 15,00 x 25 % = 562,5 -> 563 cents
    expect(printedPremium(totals)).toBe(563);
    // Grundlohn prints the bridged span (display convention); the premium is what is paid.
    const paidBase = g.shifts.reduce((sum, x) => sum + (x.paid_duration_minutes * 1500) / 60, 0);
    expect(Math.round(paidBase + printedPremium(totals)) / 100).toBe(calcExpectedBrutto(g.shifts, 15, 'NW'));
    expect(base).toBeGreaterThan(paidBase);
  });
});

/**
 * The holiday carry: NRW, block 01.05.2026 (Friday, holiday + 150 class) 22:00 to 02.05. 03:00.
 * Paid holiday 5 h and holiday150 5 h; the printed rows must say the same (01.05. 2 h, 02.05. 3 h).
 * Mutation control (run by hand): drop the previous day from holidaySetForSpan; this test fails.
 */
describe('D: the holiday carry past midnight is printed', () => {
  it('01.05. 22:00 to 02.05. 03:00', () => {
    const g = group([shift('m', '2026-05-01', '22:00:00', '2026-05-02', '03:00:00')]);
    const { rows, totals } = buildPdfRows(g, 5, 2026, 'NW');
    const [r1, r2] = [rows[0], rows[1]];
    expect([r1.feiertag, r1.weihnachten, r2.feiertag, r2.weihnachten, r2.nachtarbeit04]).toEqual(['02:00', '02:00', '03:00', '03:00', '03:00']);
    expect([totals.feiertag, totals.weihnachten]).toEqual([300, 300]);
    const paid = premiumPayFor({
      night25Sec: totals.nachtarbeit * 60, night40Sec: totals.nacht04 * 60, sundaySec: totals.sonntag * 60,
      holidaySec: totals.feiertag * 60, holiday150Sec: totals.weihnachten * 60,
    }, 1500).zuschlaegeCents;
    const base = (totals.grundlohn * 1500) / 60;
    expect(Math.round(base + paid) / 100).toBe(calcExpectedBrutto(g.shifts, 15, 'NW'));
  });
});

/**
 * The Prüfexport's PDF night columns are the engine's buckets, so the two checks hold for a block begun
 * 01:00 (all of 01-04 is 25 %) and one begun 22:00 (00-04 is 40 %), and the columns equal the printed row.
 * Clock windows are written by hand: 01:00-05:00 = 00-04 180 min + 04-06 60 min; 22:00-03:00 = 23-24 60 + 00-04 180.
 * Mutation control (run by hand): read the clock buckets again for the PDF columns; the first assertion fails.
 */
describe('D: the Prüfexport PDF night columns are the printed ones', () => {
  const early = { ...shift('e', '2026-03-04', '01:00:00', '2026-03-04', '05:00:00'), night_00_04: 180, night_04_06: 60 };
  const late = { ...shift('l', '2026-03-10', '22:00:00', '2026-03-11', '03:00:00'), night_23_00: 60, night_00_04: 180 };

  it('no Inkonsistenz and the columns equal the printed row', () => {
    for (const s of [early, late]) {
      const n = pruefPdfNight(s, 'NW');
      expect(n.sumMismatch).toBe(false);
      expect(n.night40TooLarge).toBe(false);
      const { totals } = buildPdfRows(group([s]), 3, 2026, 'NW');
      expect([n.nachtarbeitMin, n.nacht0bis4Min]).toEqual([totals.nachtarbeit, totals.nacht04]);
    }
    expect(pruefPdfNight(early, 'NW')).toMatchObject({ nachtarbeitMin: 240, nacht0bis4Min: 0 });
    expect(pruefPdfNight(late, 'NW')).toMatchObject({ nachtarbeitMin: 60, nacht0bis4Min: 180 });
  });
});
