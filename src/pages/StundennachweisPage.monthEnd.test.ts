import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));
import { salaryInCents, type DayRow } from './StundennachweisPage';

/**
 * Module C: a shift on the month's last row runs into the day after it, which has no row.
 * `salaryInCents` takes that day's holiday status from the page's own table.
 *
 * Hand cents at 15,00 EUR per hour (percent of 1500 per hour), 22:00 to 05:00 = 7 h, base 10500:
 *  - 31.12.2026: 31.12. from 14 Uhr and 01.01. are 125 %: 7 h = 13125; night25 3 h = 1125;
 *    night40 4 h (begun before 0 Uhr) = 2400 -> premium 16650.
 *  - 30.04.2026: 01.05. is 150 %: 5 h = 11250; night25 3 h = 1125; night40 4 h = 2400;
 *    holiday125 0 -> premium 14775.
 *
 * Mutation control (run by hand): drop the `addDayAfterLastRow` call in `salaryInCents`; both fail.
 */
const RATE = 1500;

function lastRow(y: number, m: number, d: number): DayRow {
  const date = new Date(y, m - 1, d);
  return {
    dayIndex: 0, date, weekday: '', isSat: false, isSun: false, isHol: false,
    von1: '22:00', bis1: '05:00', von2: '', bis2: '', von3: '', bis3: '',
    grundlohn: '07:00', nachtarbeit: '', nachtarbeit04: '', samstag: '', sonntag: '', feiertag: '', weihnachten: '',
    noteHighlight: false,
  } as DayRow;
}

describe('C: the day after the last row counts as a holiday', () => {
  it('31.12.2026 22:00 to 05:00', () => {
    expect(salaryInCents([lastRow(2026, 12, 31)], RATE, 'NW') - 10500).toBe(13125 + 1125 + 2400);
  });

  it('30.04.2026 22:00 to 05:00', () => {
    expect(salaryInCents([lastRow(2026, 4, 30)], RATE, 'NW') - 10500).toBe(11250 + 1125 + 2400);
  });
});
