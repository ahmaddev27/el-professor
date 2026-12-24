import type { supabase } from '../../lib/supabase';
import { fetchAllPaginated } from '../fetchAllPaginated';
import { sumIncomeAmount } from '../salaryDue';
import { getBusinessMonthRange } from '../weekCalculations';
import { dayInRange, weekOfDay, type DayRange } from './period';
import {
  readUberMonth,
  type SalaryIncomeBasis,
  type UberDriverRef,
  type UberIncomeRow,
  type UberMonthImport,
  type UberPartnerLink,
} from './uberImport';

/**
 * The reads behind `readUberMonth`: the income rows around one calendar
 * month, the company's drivers and its partner links. Read-only, and every
 * read pages, because PostgREST cuts a response at 1000 rows without an error.
 * The client is the caller's (the screen passes `supabase`), so a test needs
 * no browser.
 */

/** The partner both Uber writers link drivers through (`c_partner` in 20261014100000 and 20261015130000). */
export const UBER_PARTNER = 'reidey';

const INCOME_COLUMNS =
  'id, type, amount, date, driver_name, source, source_driver_key, source_period_start, source_period_end, trip_count';

/** An imported period is at most 7 operating days, so its row's `date` lies within 6 days of the month. */
const PERIOD_REACH_DAYS = 6;

function shiftDay(day: string, days: number): string {
  const d = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The `income.date` range that holds every row whose period touches the month. */
export function uberReadWindow(year: number, month: number): { from: string; to: string } {
  const first = `${year}-${String(month).padStart(2, '0')}-01`;
  const last = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { from: shiftDay(first, -PERIOD_REACH_DAYS), to: shiftDay(last, PERIOD_REACH_DAYS) };
}

const SALARY_TYPES = ['umsatz', 'aktionen', 'trinkgeld'];

const localIso = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Each driver's income of the business month, matched by name as
 * `MonthlyPlanPage` does for "full salary". The read window above always holds
 * the whole business month (its weeks end at most six days after the month).
 */
export function salaryIncomeByDriver(
  year: number,
  month: number,
  rows: readonly UberIncomeRow[],
  drivers: readonly UberDriverRef[],
): Record<string, SalaryIncomeBasis> {
  const { start, end } = getBusinessMonthRange(month - 1, year);
  const [from, to] = [localIso(start), localIso(end)];
  return incomeBasisByDriver(rows.filter(r => r.date >= from && r.date <= to), drivers);
}

/**
 * The same figures for a chosen run of days (24.12.2026): those days' rows
 * alone. A period row counts only when it lies wholly inside them, because a
 * week reaching outside cannot say which part of it was earned inside. A
 * hand-typed row is such a week: its Monday-to-Sunday week must lie inside.
 */
export function salaryIncomeInRange(
  range: DayRange,
  rows: readonly UberIncomeRow[],
  drivers: readonly UberDriverRef[],
): Record<string, SalaryIncomeBasis> {
  const inside = rows.filter(r => {
    const span = r.source == null ? weekOfDay(r.date) : { from: r.source_period_start, to: r.source_period_end };
    return !!span.from && !!span.to && dayInRange(span.from, range) && dayInRange(span.to, range);
  });
  return incomeBasisByDriver(inside, drivers);
}

function incomeBasisByDriver(
  rows: readonly UberIncomeRow[],
  drivers: readonly UberDriverRef[],
): Record<string, SalaryIncomeBasis> {
  const salary = rows.filter(r => SALARY_TYPES.includes(r.type));
  const entries = drivers.flatMap(d => {
    const mine = salary.filter(r => r.driver_name === d.name);
    if (mine.length === 0) return [];
    return [[d.id, { revenue: sumIncomeAmount(mine, ['umsatz', 'aktionen']), tips: sumIncomeAmount(mine, ['trinkgeld']) }] as const];
  });
  return Object.fromEntries(entries);
}

export type UberLoaderClient = Pick<typeof supabase, 'from'>;

export async function loadUberMonth(
  companyId: string,
  year: number,
  month: number,
  client: UberLoaderClient,
  range?: DayRange,
): Promise<UberMonthImport> {
  const span = uberReadWindow(year, month);
  const [rows, drivers, links] = await Promise.all([
    fetchAllPaginated<UberIncomeRow>((from, to) =>
      client.from('income').select(INCOME_COLUMNS)
        .eq('company_id', companyId).gte('date', span.from).lte('date', span.to)
        .order('id').range(from, to) as unknown as PromiseLike<{ data: UberIncomeRow[] | null; error: { message: string } | null }>),
    fetchAllPaginated<UberDriverRef>((from, to) =>
      client.from('drivers').select('id, name')
        .eq('company_id', companyId).order('id').range(from, to) as unknown as PromiseLike<{ data: UberDriverRef[] | null; error: { message: string } | null }>),
    fetchAllPaginated<UberPartnerLink>((from, to) =>
      client.from('partner_driver_links').select('external_driver_id, driver_id, status')
        .eq('company_id', companyId).eq('partner', UBER_PARTNER)
        .order('external_driver_id').range(from, to) as unknown as PromiseLike<{ data: UberPartnerLink[] | null; error: { message: string } | null }>),
  ]);
  return {
    ...readUberMonth(year, month, rows, drivers, links, range),
    salaryIncome: range ? salaryIncomeInRange(range, rows, drivers) : salaryIncomeByDriver(year, month, rows, drivers),
  };
}
