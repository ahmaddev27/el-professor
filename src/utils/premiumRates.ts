/**
 * The product's premium rates (Zuschlaege), one table.
 *
 * Owner decision, 09.12.2026: all five rates are adopted, the ones no statute
 * makes mandatory (Sunday, holiday) included. They are the § 3b EStG tax-free
 * ceilings, as whole percents of the Grundlohn:
 *
 *   night25     § 3b Abs. 1 Nr. 1   23:00-24:00 and 04:00-06:00        25 %
 *                                   (and 00:00-04:00 of work begun at or after 0 Uhr)
 *   night40     § 3b Abs. 1 Nr. 1 + Abs. 3 Nr. 1   00:00-04:00 of work begun before 0 Uhr   40 %
 *   sunday      § 3b Abs. 1 Nr. 2   Sunday 00:00-24:00                 50 %
 *   holiday125  § 3b Abs. 1 Nr. 3   gesetzliche Feiertage; 31.12. from 14:00   125 %
 *   holiday150  § 3b Abs. 1 Nr. 4   24.12. from 14:00; 25.12., 26.12., 01.05.  150 %
 *
 *   § 3b Abs. 3 Nr. 2: 00:00-04:00 of the day after a Sunday or a holiday is
 *   Sunday or holiday work when it began before 0 Uhr (owner, 09.12.2026).
 *   `computeLohnartSeconds` applies both halves of Abs. 3; this module prices.
 *
 * Four rules travel with the table (R 3b LStR):
 *   1. A holiday replaces Sunday: a holiday on a Sunday pays the holiday rate only.
 *   2. 150 replaces 125: the Nr. 4 days and the 24.12. afternoon are never also 125.
 *   3. Night cumulates with Sunday and with holiday (a Sunday hour at 23:00 is 25 % + 50 %).
 *   4. Money is integer cents, one rounding per bucket.
 *
 * Money: the buckets hold SECONDS, so the one rounding is
 * `Math.round(seconds * hourlyRateCents * percent / (3600 * 100))`, the
 * per-minute formula of the brief with the unit the buckets already carry.
 *
 * Not implemented: the Grundlohn cap of § 3b Abs. 2 (50 EUR per hour). The
 * ceilings above are percentages of the Grundlohn up to that cap, so below that
 * hourly rate the cap never binds; a rate above it would need the cap first.
 *
 * Holidays: `premiumDaySegments` takes the caller's holiday set exactly as
 * `computeLohnartSeconds` does, and no third table is added. 31.12. from 14:00
 * is 125 and 24.12. from 14:00 is 150 by statute whether or not the set lists
 * them, and only from 14:00: neither day is a gesetzlicher Feiertag, so a set
 * that lists one does not make its morning holiday time. 25.12., 26.12. and
 * 01.05. are 150 when the set lists them; both
 * existing tables (`getGermanNationalHolidays`, `getHolidaysForYear`) do, a set
 * that does not simply gets no premium on those days. Europe/Berlin wall clock.
 *
 * Decided 09.12.2026 (owner, «طبق»): § 3b Abs. 3, both halves, as above. "Began"
 * is the start of the block the classifier receives; a shift split by a break
 * into two blocks begins again after the break (the conservative reading).
 *
 * Open points, listed and NOT answered here (owner's, 09.12.2026):
 *   2. Ostersonntag in `getGermanNationalHolidays` (125 % not owed outside Brandenburg).
 *   3. A company-level rate below the ceilings; this module is where it would feed.
 *   4. The simulator's hours range carries no premium (D1 point 2).
 *   5. "140 %" read as 40 % on the window hours, not the whole shift.
 */

import type { LohnartSeconds } from './historicalWorkingHoursCleanEngine';
import { localHourMs, nextLocalMidnightMs } from './localDayWindow';

export type PremiumKey = 'night25' | 'night40' | 'sunday' | 'holiday125' | 'holiday150';

/** The rows in the order every document prints them. */
export const PREMIUM_KEYS: readonly PremiumKey[] = ['night25', 'night40', 'sunday', 'holiday125', 'holiday150'];

export interface PremiumRate {
  /** Whole percent of the Grundlohn. */
  percent: number;
  /** Lohnart printed today; only the three that have one. */
  lohnart?: '1500' | '1501' | '1510';
  /** Document German. */
  label: string;
  window: string;
}

/**
 * The hour the 25 % night band (Lohnart 1500) opens, for every company (owner,
 * 13.12.2026). The § 3b EStG statutory night window is 20:00–06:00; paying the
 * surcharge only from 23:00 is inside it, so the hours stay fully tax-free. One
 * source: the clean engine and the Stundennachweis preview both read this.
 */
export const NIGHT_PREMIUM_START_HOUR = 23;
/** The hour the night band closes; 04:00–06:00 is the early night-25 stretch. */
export const NIGHT_PREMIUM_END_HOUR = 6;

export const PREMIUM_RATES: Readonly<Record<PremiumKey, PremiumRate>> = {
  night25: {
    percent: 25, lohnart: '1500', label: 'Nacht 23–06 (LA 1500)',
    window: '23:00–24:00 und 04:00–06:00 Uhr; 00:00–04:00 Uhr, wenn die Nachtarbeit ab 0 Uhr begann',
  },
  night40: {
    percent: 40, lohnart: '1501', label: 'Nacht 00–04 (LA 1501)',
    window: '00:00–04:00 Uhr, wenn die Nachtarbeit vor 0 Uhr begann',
  },
  sunday: {
    percent: 50, lohnart: '1510', label: 'Sonntag (LA 1510)',
    window: 'Sonntag; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann',
  },
  holiday125: {
    percent: 125, label: 'Feiertag',
    window: 'gesetzlicher Feiertag und 31.12. ab 14:00 Uhr; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann',
  },
  holiday150: {
    percent: 150, label: 'Weihn. / 1. Mai',
    window: '24.12. ab 14:00 Uhr, 25.12., 26.12. und 01.05.; bis 04:00 Uhr des Folgetags, wenn die Arbeit vor 0 Uhr begann',
  },
};

/** The rate as a German multiplier of the hourly rate, e.g. `×0,25`, `×1,25`. */
export function premiumFactor(key: PremiumKey): string {
  return `×${(PREMIUM_RATES[key].percent / 100).toFixed(2).replace('.', ',')}`;
}

/** The rate as a German percent, e.g. `25 %`, `150 %`. */
export function premiumPercent(key: PremiumKey): string {
  return `${PREMIUM_RATES[key].percent} %`;
}

/** The afternoon the two special days start at (24.12. and 31.12.). */
export const AFTERNOON_START_HOUR = 14;

export type Span = readonly [fromMs: number, toMs: number];

export interface PremiumDaySegments {
  /** Holiday time of the day (125 or 150), or null. */
  holiday: Span | null;
  /** The part of it that is 150, or null. */
  holiday150: Span | null;
}

/**
 * For the local calendar day that starts at `dayMs`: which span is holiday
 * time and which part of it is the 150 class.
 */
export function premiumDaySegments(dayMs: number, holidaySet: ReadonlySet<string>): PremiumDaySegments {
  const d = new Date(dayMs);
  const month = d.getMonth() + 1;
  const date = d.getDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  // 24.12. and 31.12. are holiday time from 14:00 only, listed or not.
  const afternoonDay = month === 12 && (date === 24 || date === 31);
  const listed = !afternoonDay && holidaySet.has(`${d.getFullYear()}-${pad(month)}-${pad(date)}`);
  const end = nextLocalMidnightMs(dayMs);
  const afternoon: Span = [localHourMs(dayMs, AFTERNOON_START_HOUR), end];
  const whole: Span = [dayMs, end];

  const is150Day = listed && ((month === 12 && (date === 25 || date === 26)) || (month === 5 && date === 1));
  const holiday150 = is150Day ? whole : month === 12 && date === 24 ? afternoon : null;
  const holiday = listed ? whole : holiday150 ?? (month === 12 && date === 31 ? afternoon : null);
  return { holiday, holiday150 };
}

/** Milliseconds of [aFrom, aTo) inside a span; 0 for no span. */
export function spanOverlapMs(aFrom: number, aTo: number, span: Span | null): number {
  if (!span) return 0;
  return Math.max(0, Math.min(aTo, span[1]) - Math.max(aFrom, span[0]));
}

/** Bucket seconds a caller sums per driver or row; the `LohnartSeconds` shape with the 150 class. */
export type PremiumBucketSeconds = Pick<
  LohnartSeconds,
  'night25Sec' | 'night40Sec' | 'sundaySec' | 'holidaySec' | 'holiday150Sec'
>;

/** One rounding: whole cents of `seconds` at `percent` of the hourly rate. */
export function premiumCents(seconds: number, hourlyRateCents: number, percent: number): number {
  return Math.round((seconds * hourlyRateCents * percent) / (3600 * 100));
}

export type PremiumPay = Record<PremiumKey, number> & { zuschlaegeCents: number };

/**
 * Cents per bucket. Sunday is paid on `sundaySec` (which excludes holiday time),
 * 150 on `holiday150Sec`, 125 on the rest of `holidaySec`.
 */
export function premiumPayFor(buckets: PremiumBucketSeconds, hourlyRateCents: number): PremiumPay {
  const r = PREMIUM_RATES;
  const night25 = premiumCents(buckets.night25Sec, hourlyRateCents, r.night25.percent);
  const night40 = premiumCents(buckets.night40Sec, hourlyRateCents, r.night40.percent);
  const sunday = premiumCents(buckets.sundaySec, hourlyRateCents, r.sunday.percent);
  const holiday125 = premiumCents(buckets.holidaySec - buckets.holiday150Sec, hourlyRateCents, r.holiday125.percent);
  const holiday150 = premiumCents(buckets.holiday150Sec, hourlyRateCents, r.holiday150.percent);
  return { night25, night40, sunday, holiday125, holiday150, zuschlaegeCents: night25 + night40 + sunday + holiday125 + holiday150 };
}
