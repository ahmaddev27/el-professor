import { parseGermanAmountToCents } from '../money';
import { DEFAULT_OPTIONS, SHIFT_LIMITS } from './generator';
import { marginProblem } from './repositioning';
import { isKnownTimeZone, type SimulationTenantSettings } from './tenantSettings';
import { hasMonthlyHourTargets, type MonthlyHourTargets } from './monthlyHourTargets';
import type { GeneratorOptions } from './types';

/**
 * The calendar-month form, as text the operator typed, read into the settings
 * the generator takes (decision 1, 3 and 5 of 29.10.2026).
 *
 * The defaults are the owner's: a cancellation fee of 6,00 EUR on (round 6: "6 € is acceptable in this
 * scenario"). The seeded monthly share this form used to switch on is gone
 * (29.11.2026): the calendar month's one share is the company setting's (D1).
 * They differ from `DEFAULT_SIMULATION_TENANT_SETTINGS` (which ships
 * every fee off for every other caller) on purpose: this screen is where the
 * owner turned them on. The safety margin on every empty drive is the
 * generator's default, 60 s plus 15 % of the road time.
 *
 * A fee is whole cents or it is refused. 6,005 is not rounded to 6,01: money is
 * not changed silently, and the generator refuses a fractional cent as well.
 */
export interface CalendarForm {
  timeZone: string;
  operatingDayStartHour: string;
  shiftsPerVehicleDay: string;
  cancellationFeeEnabled: boolean;
  cancellationFee: string;
  marginSeconds: string;
  marginPercent: string;
  night23To00And04To06Hours: string;
  night00To04Hours: string;
  sundayHours: string;
  holidayHours: string;
  monthlyHoursByDriver: Record<string, string>;
}

export const DEFAULT_CALENDAR_FORM: CalendarForm = {
  timeZone: 'Europe/Berlin',
  operatingDayStartHour: '0',
  shiftsPerVehicleDay: '3',
  cancellationFeeEnabled: true,
  cancellationFee: '6,00',
  marginSeconds: String(DEFAULT_OPTIONS.repositioningMarginSeconds),
  marginPercent: String(DEFAULT_OPTIONS.repositioningMarginPercent),
  night23To00And04To06Hours: '', night00To04Hours: '', sundayHours: '', holidayHours: '',
  monthlyHoursByDriver: {},
};

export type CalendarFormField =
  | 'timeZone' | 'operatingDayStartHour' | 'shiftsPerVehicleDay' | 'cancellationFee'
  | 'marginSeconds' | 'marginPercent' | 'night23To00And04To06Hours' | 'night00To04Hours'
  | 'sundayHours' | 'holidayHours' | 'monthlyHoursByDriver';

export type CalendarFormResult =
  | {
      ok: true;
      settings: Partial<SimulationTenantSettings>;
      options: Pick<GeneratorOptions, 'repositioningMarginSeconds' | 'repositioningMarginPercent'>;
      shiftsPerVehicleDay: number;
    }
  | { ok: false; field: CalendarFormField };

const UP_TO_TWO_DIGITS = /^\d{1,2}$/;
const UP_TO_THREE_DIGITS = /^\d{1,3}$/;
const OPTIONAL_HOURS = /^\d{1,4}(?:[.,]\d{1,2})?$/;

const wholeNumber = (text: string, pattern: RegExp = UP_TO_TWO_DIGITS): number | null =>
  (pattern.test(text.trim()) ? Number(text.trim()) : null);

export function parseCalendarForm(form: CalendarForm): CalendarFormResult {
  const timeZone = form.timeZone.trim();
  if (!isKnownTimeZone(timeZone)) return { ok: false, field: 'timeZone' };
  const hour = wholeNumber(form.operatingDayStartHour);
  if (hour === null || hour > 23) return { ok: false, field: 'operatingDayStartHour' };
  const shifts = wholeNumber(form.shiftsPerVehicleDay);
  if (shifts === null || shifts < 1 || shifts > SHIFT_LIMITS.maxPerVehicleDay) return { ok: false, field: 'shiftsPerVehicleDay' };
  const cancellationFee = parseGermanAmountToCents(form.cancellationFee);
  if (cancellationFee === null) return { ok: false, field: 'cancellationFee' };
  const marginSeconds = wholeNumber(form.marginSeconds, UP_TO_THREE_DIGITS);
  if (marginSeconds === null) return { ok: false, field: 'marginSeconds' };
  const marginPercent = wholeNumber(form.marginPercent, UP_TO_THREE_DIGITS);
  if (marginPercent === null) return { ok: false, field: 'marginPercent' };
  const optionalHours = (text: string): number | null => {
    const trimmed = text.trim();
    if (trimmed === '') return 0;
    if (!OPTIONAL_HOURS.test(trimmed)) return null;
    const value = Number(trimmed.replace(',', '.'));
    return Number.isFinite(value) && value >= 0 ? value : null;
  };
  const hourValues = [form.night23To00And04To06Hours, form.night00To04Hours, form.sundayHours, form.holidayHours].map(optionalHours);
  if (hourValues.some(value => value === null)) return { ok: false, field: 'night23To00And04To06Hours' };
  const monthlyHoursByDriver: Record<string, number> = {};
  for (const [driverId, text] of Object.entries(form.monthlyHoursByDriver)) {
    const value = optionalHours(text);
    if (value === null) return { ok: false, field: 'monthlyHoursByDriver' };
    if (text.trim() !== '') monthlyHoursByDriver[driverId] = value;
  }
  const options = { repositioningMarginSeconds: marginSeconds, repositioningMarginPercent: marginPercent };
  const problem = marginProblem(options);
  if (problem) return { ok: false, field: problem === 'margin_seconds_invalid' ? 'marginSeconds' : 'marginPercent' };
  const monthlyHourTargets: MonthlyHourTargets = {
    night23To00And04To06: hourValues[0]!, night00To04: hourValues[1]!,
    sunday: hourValues[2]!, holiday: hourValues[3]!,
  };
  return {
    ok: true,
    shiftsPerVehicleDay: shifts,
    options,
    settings: {
      timeZone,
      operatingDayStartHour: hour,
      cancellationFeeEnabled: form.cancellationFeeEnabled,
      cancellationFeeCents: cancellationFee,
      ...(Object.keys(monthlyHoursByDriver).length > 0 ? { monthlyHoursByDriver } : {}),
      ...(hasMonthlyHourTargets(monthlyHourTargets) ? { monthlyHourTargets } : {}),
    },
  };
}
