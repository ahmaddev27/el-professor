/**
 * The Uber earnings wire contract, read strictly.
 *
 * Pure: no Deno, no `npm:`, no `jsr:` and no network, so vitest loads it, the
 * edge function validates the partner's answer with it and the screen
 * re-validates what the function returned with the very same code.
 *
 * ## Money is a string on the wire, and this refuses what does not match
 *
 * Reidey sends every amount as a plain decimal string, a dot, at most two
 * places. This product's display parser reads `1.234` as 1.23 and answers 0 for
 * what it cannot read, so a JSON number (or a comma, or a thousands separator)
 * is a figure silently wrong by a factor of a thousand. Nothing here coerces:
 * a value that is not exactly that shape makes the WHOLE answer unusable.
 *
 * Amounts leave this module as integer cents. No float is ever involved.
 *
 * ## Dates are ISO strings and are never put through a `Date`
 *
 * A date here names a calendar day, not a midnight: Uber's week is Monday 04:00
 * to the next Monday 04:00 Europe/Berlin, and a segment `from`..`to` covers
 * 04:00 on `from` to 04:00 on the day after `to`. Reidey applies the offset;
 * nothing in this module does.
 *
 * The business week is Monday to Sunday, and a weekday computed in the local
 * zone shifts on a DST night. Everything here is calendar arithmetic on
 * `YYYY-MM-DD` through `Date.UTC`, which has no daylight saving.
 */

const MONEY = /^(0|[1-9]\d{0,8})(\.\d{1,2})?$/;
const SIGNED_MONEY = /^-?(0|[1-9]\d{0,8})(\.\d{1,2})?$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** One driver's totals for one stretch of days, as Reidey reported them. */
export interface UberDriverEarnings {
  /** Reidey's driver id as text: the key `partner_driver_links` is keyed on. */
  externalDriverId: string;
  uberDriverUuid: string | null;
  /** Reidey's own spelling. Display only; never stored, never matched on. */
  name: string;
  fareCents: number;
  promotionCents: number;
  tipsCents: number;
  cashCents: number;
  netOutstandingCents: number;
  trips: number | null;
  /** Reidey's own reconciliation figure; signed. */
  differenceCents: number;
}

/**
 * An earner Uber reports whom Reidey cannot resolve to one of its own drivers:
 * typically a driver who left and was deleted on both sides, whose earnings are
 * still in Uber's history.
 *
 * Until 02.12.2026 Reidey sent no money for them, and they existed here only to
 * be NAMED (a recorded gap). Since then Reidey's answer may carry their four
 * figures in the drivers' own string format, and the owner's rule is that those
 * earnings are booked as income WITHOUT a driver ("ohne Fahrer"): the rows carry
 * Reidey's name and the key `uber:<uuid>`, and no driver is ever created or
 * linked for them (see `unmatchedIncomeKey`).
 *
 * The four figures come together or not at all: all four absent is Reidey's
 * older answer and means "no money" (null); all four present must each parse
 * like a driver's (signed, `parseCents(v, true)`); anything else refuses the
 * whole body, because half a set of figures is a total that is wrong.
 */
export interface UnmatchedEarner {
  name: string;
  uberDriverUuid: string | null;
  trips: number | null;
  fareCents: number | null;
  promotionCents: number | null;
  tipsCents: number | null;
  cashCents: number | null;
}

/** The four figures an unmatched earner carries, wire key and field. */
const UNMATCHED_MONEY: ReadonlyArray<{
  key: 'fare' | 'promotion' | 'tips' | 'cash';
  field: 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents';
}> = [
  { key: 'fare', field: 'fareCents' },
  { key: 'promotion', field: 'promotionCents' },
  { key: 'tips', field: 'tipsCents' },
  { key: 'cash', field: 'cashCents' },
];

/** What `income.source_driver_key` holds for an earner booked without a driver. */
export const UNMATCHED_KEY_PREFIX = 'uber:';

/** An Uber driver uuid we accept as a key; the database holds the same rule. */
const UBER_UUID = /^[A-Za-z0-9-]{1,64}$/;

/** The longest name the database stores for an earner (`btrim` length). */
export const MAX_EARNER_NAME = 100;

/**
 * `uber:<uuid>`, lower-cased, or null when the uuid cannot be a key. The type
 * test is not decoration: `RegExp.test(undefined)` reads the word "undefined",
 * which this pattern accepts.
 */
export function uberKeyOfUuid(uuid: string | null | undefined): string | null {
  return typeof uuid === 'string' && UBER_UUID.test(uuid) ? `${UNMATCHED_KEY_PREFIX}${uuid.toLowerCase()}` : null;
}

/** True for a key that names no driver of ours: `uber:<uuid>`. */
export function isUnmatchedKey(key: string): boolean {
  return key.startsWith(UNMATCHED_KEY_PREFIX);
}

/**
 * The income key under which an unmatched earner is booked, or null when the
 * earner stays a recorded gap: no money (Reidey's older answer), no uuid or one
 * that cannot be a key, or a name that is empty or longer than the database
 * stores once its spaces are trimmed (as SQL `btrim` trims them). A name is
 * never invented.
 */
export function unmatchedIncomeKey(earner: UnmatchedEarner): string | null {
  if (!hasMoney(earner)) return null;
  if (bookedEarnerName(earner.name) === null) return null;
  return uberKeyOfUuid(earner.uberDriverUuid);
}

/** Whether Reidey sent the earner's four figures (its newer answer). */
export function hasMoney(earner: UnmatchedEarner): earner is UnmatchedEarner & {
  fareCents: number; promotionCents: number; tipsCents: number; cashCents: number;
} {
  return UNMATCHED_MONEY.every(({ field }) => earner[field] !== null);
}

/**
 * The name an earner is booked under: Reidey's, with the spaces at either end
 * removed exactly as SQL `btrim` removes them, or null when nothing is left or
 * more is left than the database stores. Never a name of our own.
 */
export function bookedEarnerName(name: string): string | null {
  const trimmed = name.replace(/^ +| +$/g, '');
  return trimmed === '' || Array.from(trimmed).length > MAX_EARNER_NAME ? null : trimmed;
}

export interface EarningsBody {
  drivers: UberDriverEarnings[];
  unmatched: UnmatchedEarner[];
}

export type ParseOutcome<T> = { ok: true; value: T } | { ok: false; problem: string };

/** `"664.19"` becomes 66419; anything else is null. Never a float. */
export function parseCents(value: unknown, signed = false): number | null {
  if (typeof value !== 'string') return null;
  if (!(signed ? SIGNED_MONEY : MONEY).test(value)) return null;
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return negative && cents !== 0 ? -cents : cents;
}

/** The four kinds of income row an Uber figure becomes. Stored data: never translated. */
export type FigureType = 'umsatz' | 'aktionen' | 'trinkgeld' | 'bargeld';

/**
 * A figure Reidey sent below zero that is NOT stored: only a negative `bargeld`
 * (a cash adjustment) is left, see `figureBecomesRow`. It is carried here so it
 * is reported and never silently dropped.
 */
export interface NegativeFigure {
  externalDriverId: string;
  /** Reidey's spelling. Display only. */
  name: string;
  type: FigureType;
  /** Always below zero. */
  cents: number;
}

const FIGURES: ReadonlyArray<{
  type: FigureType;
  field: 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents';
}> = [
  { type: 'umsatz', field: 'fareCents' },
  { type: 'aktionen', field: 'promotionCents' },
  { type: 'trinkgeld', field: 'tipsCents' },
  { type: 'bargeld', field: 'cashCents' },
];

/**
 * The types whose negative figure is stored as a row (16.10.2026): a refunded
 * fare, a clawed-back promotion, a reversed tip. `income_amount_check` admits a
 * negative for exactly these, and only on `source = 'uber'`.
 *
 * `bargeld` is deliberately NOT here. Its negative would reach the till
 * (Bargeldbestand, Overview cash panel, `bar_zuruck`) as cash that left, and an
 * Uber cash adjustment is not known to be a movement of cash out of the
 * company's till; a wrong till is worse than a refused figure, so it is
 * reported on the run and the screens instead.
 */
export const NEGATIVE_STORABLE_TYPES: readonly FigureType[] = ['umsatz', 'aktionen', 'trinkgeld'];

/**
 * Whether a figure becomes an income row. Zero is no row (except a `umsatz` of
 * 0 that carries trips); a positive is always a row; a negative only for the
 * types above. One rule for the browser import, the scheduled pull and the
 * summary, so they cannot disagree about which rows exist.
 */
export function figureBecomesRow(type: FigureType, cents: number, trips: number | null): boolean {
  if (cents > 0) return true;
  if (cents < 0) return NEGATIVE_STORABLE_TYPES.includes(type);
  return type === 'umsatz' && (trips ?? 0) > 0;
}

/** Every figure below zero that is not stored, in driver then type order. */
export function negativeFigures(drivers: readonly UberDriverEarnings[]): NegativeFigure[] {
  const found: NegativeFigure[] = [];
  for (const d of drivers) {
    for (const { type, field } of FIGURES) {
      if (d[field] < 0 && !NEGATIVE_STORABLE_TYPES.includes(type)) found.push({ externalDriverId: d.externalDriverId, name: d.name, type, cents: d[field] });
    }
  }
  return found;
}

/** 66419 becomes "664.19": the plain decimal string the database casts once. */
export function centsToDecimal(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Whether `iso` is a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(iso: unknown): iso is string {
  if (typeof iso !== 'string') return false;
  const m = ISO_DATE.exec(iso);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

function utcMs(iso: string): number {
  const m = ISO_DATE.exec(iso)!;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function fromUtcMs(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const DAY_MS = 86_400_000;

export function addDaysIso(iso: string, days: number): string {
  return fromUtcMs(utcMs(iso) + days * DAY_MS);
}

/** Days from `a` to `b`, positive when `b` is later. */
export function diffDaysIso(a: string, b: string): number {
  return Math.round((utcMs(b) - utcMs(a)) / DAY_MS);
}

/** The Monday of the week `iso` falls in (Monday to Sunday weeks). */
export function mondayOf(iso: string): string {
  const weekday = new Date(utcMs(iso)).getUTCDay(); // 0 = Sunday
  return addDaysIso(iso, -((weekday + 6) % 7));
}

/** A stretch of days inside ONE business week. */
export interface WeekSegment {
  from: string;
  to: string;
  /** The Monday of the business week this stretch lies in. */
  monday: string;
}

/**
 * The widest range one import may cover. The longest business month is 5 Uber
 * weeks = 35 days; 38 leaves room for a partial piece at either end. It also
 * caps the outbound calls at 6, because the function asks Reidey once per week.
 */
export const MAX_RANGE_DAYS = 38;

/**
 * Cuts `from`..`to` (inclusive) at every Sunday, so each piece lies inside one
 * business week. The first and last piece may be shorter than a week.
 *
 * The dates are calendar days, but they are NOT midnights. Uber's week runs
 * Monday 04:00 to the next Monday 04:00 (Europe/Berlin), so a segment
 * `from`..`to` means "from 04:00 on `from` until 04:00 on the day AFTER `to`".
 * The ISO dates stay as they are because Reidey takes `date_format:Y-m-d`;
 * Reidey applies the 04:00 offset on its side. This function does only
 * calendar arithmetic and knows nothing of the hour.
 */
export function splitIntoBusinessWeeks(from: string, to: string): ParseOutcome<WeekSegment[]> {
  if (!isIsoDate(from) || !isIsoDate(to)) return { ok: false, problem: 'invalid_range' };
  if (diffDaysIso(from, to) < 0) return { ok: false, problem: 'invalid_range' };
  if (diffDaysIso(from, to) + 1 > MAX_RANGE_DAYS) return { ok: false, problem: 'range_too_long' };
  const segments: WeekSegment[] = [];
  let start = from;
  while (diffDaysIso(start, to) >= 0) {
    const monday = mondayOf(start);
    const sunday = addDaysIso(monday, 6);
    const end = diffDaysIso(sunday, to) < 0 ? to : sunday;
    segments.push({ from: start, to: end, monday });
    start = addDaysIso(end, 1);
  }
  return { ok: true, value: segments };
}

/**
 * The most days one DAILY pull may cover. The function asks Reidey once per day
 * with a 15 s timeout each, and the edge runtime ends a worker at 60 s
 * (`workerTimeoutMs` in `main/index.ts`), so three calls are the most that fit
 * even when every one of them times out. The backfill asks again for the next
 * three; nothing is lost by asking in small pieces.
 */
export const MAX_DAY_MODE_DAYS = 3;

/** Cuts `from`..`to` (inclusive) into single days, each inside its own business week. */
export function splitIntoDays(from: string, to: string): ParseOutcome<WeekSegment[]> {
  if (!isIsoDate(from) || !isIsoDate(to)) return { ok: false, problem: 'invalid_range' };
  if (diffDaysIso(from, to) < 0) return { ok: false, problem: 'invalid_range' };
  if (diffDaysIso(from, to) + 1 > MAX_DAY_MODE_DAYS) return { ok: false, problem: 'range_too_long' };
  const segments: WeekSegment[] = [];
  for (let day = from; diffDaysIso(day, to) >= 0; day = addDaysIso(day, 1)) {
    segments.push({ from: day, to: day, monday: mondayOf(day) });
  }
  return { ok: true, value: segments };
}

/** A segment is acceptable when it is one stretch inside one business week. */
export function isWeekSegment(value: unknown): value is { from: string; to: string } {
  if (typeof value !== 'object' || value === null) return false;
  const { from, to } = value as Record<string, unknown>;
  if (!isIsoDate(from) || !isIsoDate(to)) return false;
  return diffDaysIso(from, to) >= 0 && mondayOf(from) === mondayOf(to);
}

function readDriver(raw: unknown): ParseOutcome<UberDriverEarnings> {
  if (typeof raw !== 'object' || raw === null) return { ok: false, problem: 'driver_malformed' };
  const r = raw as Record<string, unknown>;
  if (typeof r.driver_id !== 'number' || !Number.isSafeInteger(r.driver_id) || r.driver_id <= 0) {
    return { ok: false, problem: 'driver_id_invalid' };
  }
  if (typeof r.name !== 'string') return { ok: false, problem: 'name_invalid' };
  if (r.uber_driver_uuid != null && typeof r.uber_driver_uuid !== 'string') {
    return { ok: false, problem: 'uuid_invalid' };
  }
  // Reidey formats every figure with one function that prefixes '-' when the
  // value is below zero, so any of the four can carry a sign (a refund, a
  // clawback, a reversal, a cash adjustment). Refusing it lost the whole day.
  const fare = parseCents(r.fare, true);
  const promotion = parseCents(r.promotion, true);
  const tips = parseCents(r.tips, true);
  const cash = parseCents(r.cash, true);
  const net = parseCents(r.net_outstanding, true);
  const difference = parseCents(r.difference, true);
  if (fare === null || promotion === null || tips === null || cash === null
      || net === null || difference === null) {
    return { ok: false, problem: 'amount_invalid' };
  }
  const trips = r.trips ?? null;
  if (trips !== null && (typeof trips !== 'number' || !Number.isSafeInteger(trips) || trips < 0)) {
    return { ok: false, problem: 'trips_invalid' };
  }
  return {
    ok: true,
    value: {
      externalDriverId: String(r.driver_id),
      uberDriverUuid: (r.uber_driver_uuid as string | null | undefined) ?? null,
      name: r.name,
      fareCents: fare, promotionCents: promotion, tipsCents: tips, cashCents: cash,
      netOutstandingCents: net, trips, differenceCents: difference,
    },
  };
}

/**
 * Reads Reidey's 200 body for the range `from`..`to`. The answer must name the
 * same range and EUR; one driver that does not parse refuses the whole body,
 * because a preview with a driver quietly missing is a total that is too low.
 */
export function parseEarningsBody(
  body: unknown, from: string, to: string,
): ParseOutcome<EarningsBody> {
  const data = (body as { data?: Record<string, unknown> } | null)?.data;
  if (typeof data !== 'object' || data === null) return { ok: false, problem: 'malformed' };
  if (data.from !== from || data.to !== to) return { ok: false, problem: 'range_mismatch' };
  if (data.currency !== 'EUR') return { ok: false, problem: 'currency_unsupported' };
  if (!Array.isArray(data.drivers)) return { ok: false, problem: 'malformed' };
  const drivers: UberDriverEarnings[] = [];
  const seen = new Set<string>();
  for (const raw of data.drivers) {
    const read = readDriver(raw);
    if (!read.ok) return read;
    if (seen.has(read.value.externalDriverId)) return { ok: false, problem: 'driver_duplicated' };
    seen.add(read.value.externalDriverId);
    drivers.push(read.value);
  }
  const unmatched = readUnmatched((body as { meta?: { unmatched?: unknown } }).meta?.unmatched);
  if (!unmatched.ok) return unmatched;
  return { ok: true, value: { drivers, unmatched: unmatched.value } };
}

/**
 * meta.unmatched: absent means none; present must be exactly the agreed shape,
 * in either of Reidey's two answers (with or without the four figures).
 */
export function readUnmatched(raw: unknown): ParseOutcome<UnmatchedEarner[]> {
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, problem: 'unmatched_invalid' };
  const out: UnmatchedEarner[] = [];
  for (const item of raw) {
    const r = item as Record<string, unknown> | null;
    const trips = r?.trips ?? null;
    if (typeof r !== 'object' || r === null || typeof r.name !== 'string' || r.name.trim() === ''
        || (r.uber_driver_uuid != null && typeof r.uber_driver_uuid !== 'string')
        || (trips !== null && (typeof trips !== 'number' || !Number.isSafeInteger(trips) || trips < 0))) {
      return { ok: false, problem: 'unmatched_invalid' };
    }
    const money = readUnmatchedMoney(r);
    if (!money) return { ok: false, problem: 'unmatched_invalid' };
    out.push({
      name: r.name, uberDriverUuid: (r.uber_driver_uuid as string | null | undefined) ?? null, trips, ...money,
    });
  }
  return { ok: true, value: out };
}

type UnmatchedMoney = Pick<UnmatchedEarner, 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents'>;

/** All four figures, all four null when none was sent, or null for anything in between. */
function readUnmatchedMoney(r: Record<string, unknown>): UnmatchedMoney | null {
  const sent = UNMATCHED_MONEY.filter(({ key }) => r[key] !== undefined).length;
  if (sent === 0) return { fareCents: null, promotionCents: null, tipsCents: null, cashCents: null };
  if (sent !== UNMATCHED_MONEY.length) return null;
  const money = { fareCents: 0, promotionCents: 0, tipsCents: 0, cashCents: 0 };
  for (const { key, field } of UNMATCHED_MONEY) {
    const cents = parseCents(r[key], true);
    if (cents === null) return null;
    money[field] = cents;
  }
  return money;
}
