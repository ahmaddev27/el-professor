import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

import { buildPdfRows, calcExpectedBrutto } from './MonatsplanungStundennachweisPreview';
import { premiumPayFor } from '../utils/premiumRates';

/**
 * The printed day columns are what is paid: the engine's buckets of the same spans, each classified
 * with the start of its own block. Invented driver; times are Europe/Berlin.
 *
 * Hand values (15,00 EUR per hour):
 *  - Sat 07.03.2026 22:00 to Sun 05:00 and Sun 08.03. 22:00 to Mon 09.03. 03:00: night25 =
 *    Sat 2 h + Sun 04-05 1 h + Sun 22-24 2 h = 5 h, night40 = 4 h + 3 h = 7 h (begun before 0 Uhr),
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
    expect(totals.nachtarbeit).toBe(5 * H);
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
