/**
 * Uber earnings import: the rules that turn Reidey's per-week totals into
 * `income` rows. Pure; no React, no network, no Supabase.
 *
 * The wire format is read by `supabase/functions/_shared/uber-earnings-core.ts`
 * (shared with the edge function, which refuses what does not match); this file
 * is what the screen does with the answer.
 *
 * ## The mapping is one to one, and `type` is stored data
 *
 *   fare      -> umsatz       promotion -> aktionen
 *   tips      -> trinkgeld    cash      -> bargeld
 *
 * The four words are what `income_type_check` admits and what every aggregate
 * matches; they are never translated.
 *
 * ## One row per driver, per type, per business week
 *
 * A business week belongs to the month containing its MONDAY, and the screen's
 * `Woche N` is the week's index inside that business month. `Woche N` is written
 * into `income.description` and matched back with a regex elsewhere, so it is
 * stored data and stays German in both UI languages.
 *
 * `trip_count` goes on the `umsatz` row only: `tallyTrips` counts net-fare rows,
 * so the same number on all four types would be a count the screen ignores.
 *
 * ## Which driver a row belongs to is not decided here
 *
 * The browser sends Reidey's driver id and nothing else about the person. The
 * database resolves it through `partner_driver_links` (confirmed by a human) and
 * writes OUR `drivers` row's name. A name from Reidey is display text only.
 *
 * ## An earner Reidey cannot place is booked without a driver (02.12.2026)
 *
 * The earnings of drivers who left are still in Uber's history, and Reidey
 * cannot place them on any driver of its own. Since Reidey sends their four
 * figures, a name and the Uber uuid, the day's money is booked under
 * `uber:<uuid>` with Reidey's name and no driver: no driver is created, none is
 * linked, and `partner_driver_links` is not touched. The rule which earner
 * qualifies is the nightly job's (`bookableUnmatched`), applied per day; on top
 * of it this file refuses what the database would refuse across the payload (one
 * Uber account under two names, or also under a driver on another day), and the
 * screen blocks rather than send it. An earner Reidey sends without figures
 * blocks as before. A driver's rows carry the uuid Reidey gave the driver, so
 * the database takes along the day rows booked earlier without a driver under
 * that uuid (`income_import_uber`).
 */
import {
  addDaysIso,
  centsToDecimal,
  isUnmatchedKey,
  type UnmatchedEarner,
  uberKeyOfUuid,
  unmatchedIncomeKey,
  isWeekSegment,
  mondayOf,
  negativeFigures,
  figureBecomesRow,
  type FigureType,
  type NegativeFigure,
  type UberDriverEarnings,
  type WeekSegment,
} from '../../supabase/functions/_shared/uber-earnings-core';
import {
  bookableUnmatched,
  negativeBookedFigures,
  type BookableEarner,
} from '../../supabase/functions/_shared/uber-pull-core';
import { getWeekNumberForDate } from './weekCalculations';

export type IncomeImportType = 'umsatz' | 'aktionen' | 'trinkgeld' | 'bargeld';

/** Order is the order rows are written and listed in. */
export const IMPORT_TYPES: ReadonlyArray<{
  type: IncomeImportType;
  field: 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents';
}> = [
  { type: 'umsatz', field: 'fareCents' },
  { type: 'aktionen', field: 'promotionCents' },
  { type: 'trinkgeld', field: 'tipsCents' },
  { type: 'bargeld', field: 'cashCents' },
];

/** Written to `income.source`; part of the unique index that refuses a re-import. */
export const UBER_SOURCE = 'uber';

export interface WeekEarnings {
  segment: WeekSegment;
  drivers: UberDriverEarnings[];
  /**
   * The earners Reidey could not place on this stretch, with their figures when
   * Reidey sends them. Absent in the answer of an edge function of the previous
   * release; then only the answer's own list is known and every earner on it
   * blocks, as before.
   */
  unmatched?: UnmatchedEarner[];
}

/** Our driver a partner driver is confirmed to be, keyed by external id. */
export type DriverLinks = Readonly<Record<string, { driverId: string; driverName: string }>>;

/** One element of the `p_rows` array `income_import_uber` takes. */
export interface IncomeImportRow {
  /** Reidey's driver id, or `uber:<uuid>` for an earner booked without a driver. */
  external_driver_id: string;
  type: IncomeImportType;
  /** A plain decimal string; the database casts it once. */
  amount: string;
  date: string;
  week: number;
  description: string;
  trip_count: number | null;
  period_start: string;
  period_end: string;
  /** An earner's row only: the name it is stored under (Reidey's, trimmed). */
  driver_name?: string;
  /** A driver's row only: the Uber uuid Reidey gave that driver, lower-cased. */
  uber_driver_uuid?: string;
}

function localDate(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** `Woche N`, the screen's own week index (1-based within the business month). */
export function weekNumberOf(segment: WeekSegment): number {
  return getWeekNumberForDate(localDate(segment.monday));
}

/** Uber's reporting week starts and ends at 04:00 Europe/Berlin, not at midnight. */
export const UBER_WEEK_START_HOUR = 4;

function germanDate(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

/**
 * Uber's own window for a segment, as the screen prints it in brackets:
 * `[05.10.2026 04:00 – 12.10.2026 04:00]`. The end is the day AFTER the
 * segment's last day, because a segment `from`..`to` means "04:00 on `from` to
 * 04:00 on the day after `to`". For a whole week that is Monday to the
 * following Monday; a first or last piece cut by the owner's range ends sooner.
 * Pure calendar arithmetic on ISO dates, so DST nights cannot move it.
 */
export function uberWindowLabel(segment: WeekSegment): string {
  const time = `${String(UBER_WEEK_START_HOUR).padStart(2, '0')}:00`;
  return `[${germanDate(segment.from)} ${time} – ${germanDate(addDaysIso(segment.to, 1))} ${time}]`;
}

/** The text written to `income.description`; `Woche \d+` must stay first. */
export function importDescription(week: number): string {
  return `Woche ${week} - Uber`;
}

/** The four figures and the trips a row is built from, a driver's or an earner's. */
type RowFigures = Pick<UberDriverEarnings, 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents' | 'trips'>;

function figureRows(
  key: string, figures: RowFigures, segment: WeekSegment, week: number,
  extra: Pick<IncomeImportRow, 'driver_name' | 'uber_driver_uuid'> = {},
): IncomeImportRow[] {
  const rows: IncomeImportRow[] = [];
  for (const { type, field } of IMPORT_TYPES) {
    const cents = figures[field];
    if (!figureBecomesRow(type, cents, figures.trips)) continue;
    rows.push({
      external_driver_id: key,
      type,
      amount: centsToDecimal(cents),
      date: segment.from,
      week,
      description: importDescription(week),
      trip_count: type === 'umsatz' ? figures.trips : null,
      period_start: segment.from,
      period_end: segment.to,
      ...extra,
    });
  }
  return rows;
}

function rowsForDriver(
  driver: UberDriverEarnings, segment: WeekSegment, week: number, uuid: string | null = null,
): IncomeImportRow[] {
  return figureRows(driver.externalDriverId, driver, segment, week, uuid === null ? {} : { uber_driver_uuid: uuid });
}

/**
 * The Uber uuid each driver's rows carry, lower-cased and without the prefix.
 * Only a driver Reidey gave exactly one uuid across the pull, and only a uuid
 * exactly one driver carries: otherwise which earlier rows were whose is
 * unknown and nothing is taken along (`income_import_uber` refuses both).
 */
function driverUuids(weeks: readonly WeekEarnings[]): Map<string, string> {
  const keysOf = new Map<string, Set<string>>();
  const driversOf = new Map<string, Set<string>>();
  for (const d of weeks.flatMap(w => w.drivers)) {
    const key = uberKeyOfUuid(d.uberDriverUuid);
    if (key === null) continue;
    keysOf.set(d.externalDriverId, (keysOf.get(d.externalDriverId) ?? new Set()).add(key));
    driversOf.set(key, (driversOf.get(key) ?? new Set()).add(d.externalDriverId));
  }
  const out = new Map<string, string>();
  for (const [driver, keys] of keysOf) {
    const [key] = [...keys];
    if (keys.size === 1 && driversOf.get(key)!.size === 1) out.set(driver, key.slice('uber:'.length));
  }
  return out;
}

/**
 * The earners booked without a driver on one stretch, by the nightly job's own
 * rule (`bookableUnmatched`): Reidey sent their four figures, a name and an Uber
 * uuid, the uuid is listed once that day and is no placed driver's. Only on a
 * one-day stretch, because an earner's row covers one day.
 */
export function earnersBookableIn(week: WeekEarnings): BookableEarner[] {
  if (week.segment.from !== week.segment.to) return [];
  return bookableUnmatched(week.unmatched ?? [], week.drivers);
}

/** An earner booked on one day. */
export interface BookedEarnerDay {
  segment: WeekSegment;
  earner: BookableEarner;
}

/**
 * Why an earner Reidey could not place is not booked:
 *
 * - `unmatched`: no figures (Reidey's older answer), no name or no uuid, or a
 *   stretch longer than a day. Exactly the earner that blocked before.
 * - `contradictory`: the uuid is listed twice that day, or also under a driver.
 * - `split_across_days`: across the pulled days the uuid appears under two
 *   names, or under a driver on another day. Each day alone is clear, so the
 *   days can be pulled one at a time; together the database refuses them.
 */
export type UnbookedReason = 'unmatched' | 'contradictory' | 'split_across_days';

export interface UnbookedEarner {
  name: string;
  uberDriverUuid: string | null;
  trips: number | null;
  reason: UnbookedReason;
}

export interface EarnerSplit {
  booked: BookedEarnerDay[];
  /** Once per earner and reason, trips summed over the days. */
  unbooked: UnbookedEarner[];
}

const sameEarner = (a: { name: string; uberDriverUuid: string | null }, b: { name: string; uberDriverUuid: string | null }) => {
  const ka = uberKeyOfUuid(a.uberDriverUuid);
  const kb = uberKeyOfUuid(b.uberDriverUuid);
  return ka !== null && kb !== null ? ka === kb : a.name === b.name;
};

/**
 * Which earners are booked and which are not, over the whole pull. `listed` is
 * the answer's own list: an earner on it that no stretch carries (an edge
 * function of the previous release sends no per-stretch list) is `unmatched`.
 */
export function splitEarners(weeks: readonly WeekEarnings[], listed: readonly UnmatchedEarner[] = []): EarnerSplit {
  const unbooked: UnbookedEarner[] = [];
  const note = (earner: { name: string; uberDriverUuid: string | null; trips: number | null }, reason: UnbookedReason) => {
    const known = unbooked.find(u => u.reason === reason && sameEarner(u, earner));
    if (!known) unbooked.push({ name: earner.name, uberDriverUuid: earner.uberDriverUuid, trips: earner.trips, reason });
    else if (earner.trips !== null) known.trips = (known.trips ?? 0) + earner.trips;
  };

  const candidates: BookedEarnerDay[] = [];
  for (const week of weeks) {
    const bookable = earnersBookableIn(week);
    const keys = new Set(bookable.map(b => b.key));
    const oneDay = week.segment.from === week.segment.to;
    for (const earner of week.unmatched ?? []) {
      const key = unmatchedIncomeKey(earner);
      if (key !== null && keys.has(key)) continue;
      note(earner, key === null || !oneDay ? 'unmatched' : 'contradictory');
    }
    for (const earner of bookable) candidates.push({ segment: week.segment, earner });
  }

  const driverKeys = new Set(weeks.flatMap(w => w.drivers)
    .map(d => uberKeyOfUuid(d.uberDriverUuid)).filter((k): k is string => k !== null));
  const namesOf = new Map<string, Set<string>>();
  for (const { earner } of candidates) {
    namesOf.set(earner.key, (namesOf.get(earner.key) ?? new Set()).add(earner.name));
  }
  const booked: BookedEarnerDay[] = [];
  for (const candidate of candidates) {
    const { key, name, figures } = candidate.earner;
    if (driverKeys.has(key) || namesOf.get(key)!.size > 1) {
      note({ name, uberDriverUuid: key.slice('uber:'.length), trips: figures.trips }, 'split_across_days');
    } else {
      booked.push(candidate);
    }
  }

  const carried = weeks.flatMap(w => w.unmatched ?? []);
  for (const earner of listed) {
    if (!carried.some(c => sameEarner(c, earner))) note(earner, 'unmatched');
  }
  return { booked, unbooked };
}

/**
 * Every row the import would write. A zero amount is not a row. A driver's rows
 * carry the Uber uuid Reidey gave them on that stretch (see `driverUuids`); an
 * earner's rows carry the name they are stored under.
 */
export function buildImportRows(weeks: readonly WeekEarnings[]): IncomeImportRow[] {
  const uuids = driverUuids(weeks);
  const driverRows = weeks.flatMap(({ segment, drivers }) => {
    const week = weekNumberOf(segment);
    return drivers.flatMap(driver => {
      const uuid = uuids.get(driver.externalDriverId) ?? null;
      const carried = uuid !== null && uberKeyOfUuid(driver.uberDriverUuid) === `uber:${uuid}`;
      return rowsForDriver(driver, segment, week, carried ? uuid : null);
    });
  });
  const earnerRows = splitEarners(weeks).booked.flatMap(({ segment, earner }) =>
    figureRows(earner.key, earner.figures, segment, weekNumberOf(segment), { driver_name: earner.name }));
  return [...driverRows, ...earnerRows];
}

/** A figure below zero with the day it belongs to, as the screens list it. */
export interface SkippedFigure extends NegativeFigure {
  /** YYYY-MM-DD of the pulled stretch's first day. */
  day: string;
}

/**
 * Every negative figure in the pulled weeks that is not stored (cash only): see
 * `negativeFigures`. An earner booked without a driver is held to the same rule,
 * so a negative cash figure of theirs is listed too, never dropped quietly.
 */
export function skippedFigures(weeks: readonly WeekEarnings[]): SkippedFigure[] {
  const drivers = weeks.flatMap(({ segment, drivers: list }) =>
    negativeFigures(list).map(f => ({ ...f, day: segment.from })));
  const earners = splitEarners(weeks).booked.flatMap(({ segment, earner }) =>
    negativeBookedFigures([earner]).map(f => ({ ...f, day: segment.from })));
  return [...drivers, ...earners];
}

/** The four words are domain vocabulary and stay German in both languages. */
const FIGURE_LABEL: Record<FigureType, string> = {
  umsatz: 'Umsatz', aktionen: 'Aktionen', trinkgeld: 'Trinkgeld', bargeld: 'Bargeld',
};

/** `Anna: Aktionen -12,00 € (14.08.2026)`. The money formatter is the screen's own. */
export function skippedFigureLabel(f: SkippedFigure, formatCents: (cents: number) => string): string {
  return `${f.name}: ${FIGURE_LABEL[f.type]} ${formatCents(f.cents)} (${germanDate(f.day)})`;
}

export interface UnlinkedDriver {
  externalDriverId: string;
  /** Reidey's spelling, to tell the operator who to link. Display only. */
  name: string;
}

/** Drivers that would produce a row but have no confirmed link, once each. */
export function findUnlinked(
  weeks: readonly WeekEarnings[], links: DriverLinks,
): UnlinkedDriver[] {
  const found = new Map<string, UnlinkedDriver>();
  for (const { segment, drivers } of weeks) {
    for (const driver of drivers) {
      if (links[driver.externalDriverId]) continue;
      if (rowsForDriver(driver, segment, 1).length === 0) continue;
      found.set(driver.externalDriverId, {
        externalDriverId: driver.externalDriverId, name: driver.name,
      });
    }
  }
  return [...found.values()];
}

export interface DriverPreview {
  /** Reidey's driver id, or `uber:<uuid>` for an earner booked without a driver. */
  externalDriverId: string;
  /** Reidey's spelling. */
  uberName: string;
  /** Our driver's name when linked; this is what would be stored. */
  ourName: string | null;
  /** An earner Reidey cannot place, booked under `uberName` with no driver. */
  withoutDriver: boolean;
  fareCents: number;
  promotionCents: number;
  tipsCents: number;
  cashCents: number;
  trips: number | null;
  /** Sum over the weeks. */
  differenceCents: number;
  /** Any single week non-zero: a sum can cancel two weeks that do not. */
  hasDifference: boolean;
  rowCount: number;
}

/**
 * One line per driver across the whole range, for the preview table, and one
 * per earner booked without a driver. `booked` is the whole pull's split when
 * a part of it is summarised (one week of the monthly view), because whether an
 * earner is booked is decided over every pulled day, never one week alone.
 */
export function summarizeByDriver(
  weeks: readonly WeekEarnings[], links: DriverLinks,
  booked: readonly BookedEarnerDay[] = splitEarners(weeks).booked,
): DriverPreview[] {
  const byDriver = new Map<string, DriverPreview>();
  for (const { segment, drivers } of weeks) {
    for (const d of drivers) {
      const row = byDriver.get(d.externalDriverId) ?? {
        externalDriverId: d.externalDriverId, uberName: d.name,
        ourName: links[d.externalDriverId]?.driverName ?? null, withoutDriver: false,
        fareCents: 0, promotionCents: 0, tipsCents: 0, cashCents: 0,
        trips: null, differenceCents: 0, hasDifference: false, rowCount: 0,
      };
      // What the import writes: a negative fare, promotion or tip is a row and
      // lowers the total like any other; a negative cash figure is not a row
      // (see figureBecomesRow), so it must not lower a total the rows do not carry.
      row.fareCents += d.fareCents;
      row.promotionCents += d.promotionCents;
      row.tipsCents += d.tipsCents;
      row.cashCents += Math.max(0, d.cashCents);
      if (d.trips !== null) row.trips = (row.trips ?? 0) + d.trips;
      row.differenceCents += d.differenceCents;
      row.hasDifference = row.hasDifference || d.differenceCents !== 0;
      row.rowCount += rowsForDriver(d, segment, 1).length;
      byDriver.set(d.externalDriverId, row);
    }
  }
  const segments = new Set(weeks.map(w => w.segment.from));
  for (const { segment, earner } of booked) {
    if (!segments.has(segment.from)) continue;
    const { figures } = earner;
    const row = byDriver.get(earner.key) ?? {
      externalDriverId: earner.key, uberName: earner.name, ourName: null, withoutDriver: true,
      fareCents: 0, promotionCents: 0, tipsCents: 0, cashCents: 0,
      trips: null, differenceCents: 0, hasDifference: false, rowCount: 0,
    };
    row.fareCents += figures.fareCents;
    row.promotionCents += figures.promotionCents;
    row.tipsCents += figures.tipsCents;
    row.cashCents += Math.max(0, figures.cashCents);
    if (figures.trips !== null) row.trips = (row.trips ?? 0) + figures.trips;
    row.rowCount += figureRows(earner.key, figures, segment, 1).length;
    byDriver.set(earner.key, row);
  }
  return [...byDriver.values()];
}

const CENT_FIELDS = [
  'fareCents', 'promotionCents', 'tipsCents', 'cashCents', 'netOutstandingCents', 'differenceCents',
] as const;

const isTrips = (v: unknown) => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);
/** Absent (an edge function of an earlier release), null or text. */
const isOptionalUuid = (v: unknown) => v === undefined || v === null || typeof v === 'string';

function isDriverShape(d: unknown): d is UberDriverEarnings {
  if (typeof d !== 'object' || d === null) return false;
  const r = d as Record<string, unknown>;
  return typeof r.externalDriverId === 'string' && /^[0-9]+$/.test(r.externalDriverId)
    && typeof r.name === 'string'
    && CENT_FIELDS.every(f => Number.isSafeInteger(r[f]))
    && isTrips(r.trips)
    && isOptionalUuid(r.uberDriverUuid);
}

const EARNER_CENT_FIELDS = ['fareCents', 'promotionCents', 'tipsCents', 'cashCents'] as const;

/**
 * An earner as the edge function sends it (its own `UnmatchedEarner`, not
 * Reidey's wire shape): the four figures all integers or all absent or null,
 * never a mix. Null when anything else arrives.
 */
function readEdgeEarner(raw: unknown): UnmatchedEarner | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || r.name.trim() === '' || !isOptionalUuid(r.uberDriverUuid)) return null;
  if (r.trips !== undefined && !isTrips(r.trips)) return null;
  const sent = EARNER_CENT_FIELDS.filter(f => r[f] !== undefined && r[f] !== null);
  if (sent.length !== 0 && sent.length !== EARNER_CENT_FIELDS.length) return null;
  if (!sent.every(f => Number.isSafeInteger(r[f]))) return null;
  const cents = (f: typeof EARNER_CENT_FIELDS[number]) => (sent.length === 0 ? null : r[f] as number);
  return {
    name: r.name,
    uberDriverUuid: (r.uberDriverUuid as string | null | undefined) ?? null,
    trips: (r.trips as number | null | undefined) ?? null,
    fareCents: cents('fareCents'), promotionCents: cents('promotionCents'),
    tipsCents: cents('tipsCents'), cashCents: cents('cashCents'),
  };
}

/** A list of earners; absent is none, anything malformed is null. */
function readEdgeEarners(raw: unknown): UnmatchedEarner[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: UnmatchedEarner[] = [];
  for (const item of raw) {
    const earner = readEdgeEarner(item);
    if (!earner) return null;
    out.push(earner);
  }
  return out;
}

/**
 * Reads the edge function's answer. Anything that is not exactly the shape it
 * sends is null, so the screen shows its error state rather than a table with a
 * NaN in it: a figure whose load failed is not shown.
 */
export function readPullAnswer(
  data: unknown,
): { weeks: WeekEarnings[]; links: DriverLinks; unmatched: UnmatchedEarner[] } | null {
  const answer = data as { ok?: unknown; weeks?: unknown; links?: unknown } | null;
  if (!answer || answer.ok !== true || !Array.isArray(answer.weeks)) return null;
  if (typeof answer.links !== 'object' || answer.links === null) return null;
  const weeks: WeekEarnings[] = [];
  for (const raw of answer.weeks as unknown[]) {
    const w = raw as { from: string; to: string; monday?: unknown; drivers?: unknown; unmatched?: unknown } | null;
    if (!w || !isWeekSegment(w)) return null;
    if (typeof w.monday !== 'string' || mondayOf(w.from) !== w.monday) return null;
    if (!Array.isArray(w.drivers) || !w.drivers.every(isDriverShape)) return null;
    const drivers = (w.drivers as Array<UberDriverEarnings & { uberDriverUuid?: string | null }>)
      .map(d => ({ ...d, uberDriverUuid: d.uberDriverUuid ?? null }));
    const segment = { from: w.from, to: w.to, monday: w.monday };
    if (w.unmatched === undefined) {
      weeks.push({ segment, drivers });
      continue;
    }
    const unmatched = readEdgeEarners(w.unmatched);
    if (!unmatched) return null;
    weeks.push({ segment, drivers, unmatched });
  }
  const links: Record<string, { driverId: string; driverName: string }> = {};
  for (const [key, value] of Object.entries(answer.links as Record<string, unknown>)) {
    const link = value as { driverId?: unknown; driverName?: unknown };
    if (typeof link?.driverId !== 'string' || typeof link?.driverName !== 'string') return null;
    links[key] = { driverId: link.driverId, driverName: link.driverName };
  }
  const unmatched = readEdgeEarners((answer as { unmatched?: unknown }).unmatched);
  if (!unmatched) return null;
  return { weeks, links, unmatched };
}

/** One name the operator must resolve before the import can run. */
export interface BlockingEarner {
  name: string;
  /**
   * - `unmatched_at_reidey`: Reidey cannot place the Uber earner and sends no
   *   figures for them (or no name or uuid), so nothing can be booked;
   * - `unmatched_contradictory`: Reidey names the same Uber account twice on a
   *   day, or also under one of its drivers;
   * - `unmatched_split`: across the pulled days the same Uber account comes
   *   under two names, or also under a driver; each day alone can be pulled;
   * - `unmatched_driver_day`: the earner's day already holds a driver's Uber
   *   rows this pull does not cover, and that driver may be the earner;
   * - `unlinked_here`: we have not linked the Reidey driver.
   */
  kind: 'unmatched_at_reidey' | 'unmatched_contradictory' | 'unmatched_split' | 'unmatched_driver_day' | 'unlinked_here';
  /** Reidey's driver id, for `unlinked_here`. */
  externalDriverId: string | null;
  /** YYYY-MM-DD, for `unmatched_driver_day`. */
  day?: string;
}

const UNBOOKED_KIND: Record<UnbookedReason, BlockingEarner['kind']> = {
  unmatched: 'unmatched_at_reidey',
  contradictory: 'unmatched_contradictory',
  split_across_days: 'unmatched_split',
};

/** Every earner that stops the import, from every cause, named. */
export function blockingEarners(
  unlinked: readonly UnlinkedDriver[], unbooked: readonly UnbookedEarner[],
  driverDays: readonly EarnerDriverDay[] = [],
): BlockingEarner[] {
  return [
    ...unbooked.map(u => ({ name: u.name, kind: UNBOOKED_KIND[u.reason], externalDriverId: null })),
    ...driverDays.map(d => ({ name: d.name, kind: 'unmatched_driver_day' as const, externalDriverId: null, day: d.day })),
    ...unlinked.map(u => ({ name: u.name, kind: 'unlinked_here' as const, externalDriverId: u.externalDriverId })),
  ];
}

/** An Uber row already stored with its key, as the earner checks need it. */
export interface StoredUberRow {
  source_driver_key: string | null;
  source_period_start: string | null;
  source_period_end: string | null;
  date: string;
}

/** An earner's day the database would refuse (`unmatched_day_has_driver_rows`). */
export interface EarnerDriverDay {
  name: string;
  day: string;
}

/**
 * The browser's copy of `income_import_uber`'s backstop: an earner's day that
 * holds Uber rows of a driver (a Reidey id) whose key this payload does not
 * cover on that day. That driver may be the very person Reidey no longer
 * places, so booking the earner would count the day twice. Once per earner and
 * day.
 */
export function earnerDriverDays(
  rows: readonly IncomeImportRow[], stored: readonly StoredUberRow[],
): EarnerDriverDay[] {
  const covers = (key: string, day: string) => rows.some(r =>
    r.external_driver_id === key && r.period_start <= day && r.period_end >= day);
  const found = new Map<string, EarnerDriverDay>();
  for (const row of rows) {
    if (!isUnmatchedKey(row.external_driver_id)) continue;
    const day = row.date;
    const hit = stored.some(s => {
      const key = s.source_driver_key;
      if (key === null || !/^[0-9]{1,18}$/.test(key)) return false;
      const start = s.source_period_start ?? s.date;
      const end = s.source_period_end ?? s.date;
      return start <= day && end >= day && !covers(key, day);
    });
    if (hit) found.set(`${row.external_driver_id}|${day}`, { name: row.driver_name ?? row.external_driver_id, day });
  }
  return [...found.values()];
}

/** An income row already in the table, as far as the preview needs it. */
export interface ExistingIncome {
  driver_name: string;
  date: string;
  type: string;
  amount: number;
  source: string | null;
  source_period_start: string | null;
  source_period_end: string | null;
  /** Absent in a read made before 02.12.2026; an earner's earlier rows are found by it. */
  source_driver_key?: string | null;
}

export interface ExistingInWeek {
  /** OUR driver's name: the text income rows are joined on. */
  driverName: string;
  segment: WeekSegment;
  manualCount: number;
  importedCount: number;
}

/**
 * Income that already stands for a driver and a business week this import would
 * write, WHATEVER its source. Two different things come out and must never be
 * confused, because a driver's pay rides on the difference:
 *
 * - `manualCount`: rows somebody typed. The import does not refuse them; both
 *   sets stand and every figure becomes their sum. A warning, not a block.
 * - `importedCount`: rows of an earlier import whose days overlap. The database
 *   refuses these (`already_imported`); the preview says so before the click.
 *
 * Matching is the product's own: the stored `driver_name` against OUR driver's
 * name with `===`, since `income` has no driver_id. An earner booked without a
 * driver is matched the same way for typed rows (a departed driver's hand-typed
 * days carry their name), and by its own key for an earlier import.
 */
export function findExistingIncome(
  weeks: readonly WeekEarnings[], links: DriverLinks, existing: readonly ExistingIncome[],
): ExistingInWeek[] {
  const found: ExistingInWeek[] = [];
  for (const { segment, earner } of splitEarners(weeks).booked) {
    let manualCount = 0;
    let importedCount = 0;
    for (const row of existing) {
      if (row.source === UBER_SOURCE) {
        if (row.source_driver_key !== earner.key) continue;
        const start = row.source_period_start ?? row.date;
        const end = row.source_period_end ?? row.date;
        if (start <= segment.to && end >= segment.from) importedCount += 1;
      } else if (row.driver_name === earner.name && row.date >= segment.from && row.date <= segment.to) {
        manualCount += 1;
      }
    }
    if (manualCount + importedCount > 0) {
      found.push({ driverName: earner.name, segment, manualCount, importedCount });
    }
  }
  for (const { segment, drivers } of weeks) {
    for (const d of drivers) {
      const link = links[d.externalDriverId];
      if (!link || rowsForDriver(d, segment, 1).length === 0) continue;
      let manualCount = 0;
      let importedCount = 0;
      for (const row of existing) {
        if (row.driver_name !== link.driverName) continue;
        // Rows booked without a driver under the same name are another key: the
        // database judges an earlier import per key and never refuses this one.
        if (row.source === UBER_SOURCE && isUnmatchedKey(row.source_driver_key ?? '')) continue;
        if (row.source === UBER_SOURCE) {
          const start = row.source_period_start ?? row.date;
          const end = row.source_period_end ?? row.date;
          if (start <= segment.to && end >= segment.from) importedCount += 1;
        } else if (row.date >= segment.from && row.date <= segment.to) {
          manualCount += 1;
        }
      }
      if (manualCount + importedCount > 0) {
        found.push({ driverName: link.driverName, segment, manualCount, importedCount });
      }
    }
  }
  return found;
}

/**
 * Whether the import may be confirmed. An earlier Uber import for the same
 * weeks used to stop it for good; now it stops it until the operator has chosen
 * to replace it. Nothing else changed: no rows, or a driver that cannot be
 * placed, still block, and the typed-rows caution is not an input at all.
 */
export function canConfirmImport(input: {
  rowCount: number;
  blockingCount: number;
  importedWeekCount: number;
  replaceChosen: boolean;
}): boolean {
  if (input.rowCount === 0 || input.blockingCount > 0) return false;
  return input.importedWeekCount === 0 || input.replaceChosen;
}

/**
 * The arguments of `income_import_uber`. The replace flag is sent only when the
 * operator chose it AND there is an earlier import to replace, so a stale tick
 * can never turn an ordinary import into one that deletes.
 */
export function importRpcArgs(
  rows: readonly IncomeImportRow[], importedWeekCount: number, replaceChosen: boolean,
): { p_rows: IncomeImportRow[]; p_replace: boolean } {
  return { p_rows: [...rows], p_replace: replaceChosen && importedWeekCount > 0 };
}

/** What the database answered; `deleted` is present only in replace mode. */
export function readImportAnswer(
  data: unknown, fallbackRows: number,
): { inserted: number; drivers: number; deleted: number } {
  const d = (data ?? {}) as { inserted?: unknown; drivers?: unknown; deleted?: unknown };
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  return { inserted: num(d.inserted, fallbackRows), drivers: num(d.drivers, 0), deleted: num(d.deleted, 0) };
}

/** One business month of the import: its weeks and the figures summed over them. */
export interface MonthGroup {
  /** The month containing the weeks' Mondays. */
  year: number;
  /** 1-12. */
  month: number;
  weeks: Array<{ segment: WeekSegment; weekNumber: number; drivers: DriverPreview[] }>;
  /** One line per driver, the sum of exactly the per-week lines in `weeks`. */
  drivers: DriverPreview[];
}

/** Adds `line` onto `into` (same driver). The one place a preview line is summed. */
function addPreview(into: DriverPreview, line: DriverPreview): void {
  into.fareCents += line.fareCents;
  into.promotionCents += line.promotionCents;
  into.tipsCents += line.tipsCents;
  into.cashCents += line.cashCents;
  if (line.trips !== null) into.trips = (into.trips ?? 0) + line.trips;
  into.differenceCents += line.differenceCents;
  into.hasDifference = into.hasDifference || line.hasDifference;
  into.rowCount += line.rowCount;
}

/** Sums per-driver lines of several weeks; the monthly view is built only from this. */
export function sumPreviews(lines: readonly DriverPreview[]): DriverPreview[] {
  const byDriver = new Map<string, DriverPreview>();
  for (const line of lines) {
    const known = byDriver.get(line.externalDriverId);
    if (known) addPreview(known, line);
    else byDriver.set(line.externalDriverId, { ...line });
  }
  return [...byDriver.values()];
}

/**
 * Groups the weeks by business month (the month of the week's MONDAY, which is
 * what gives Uber's four or five weeks a month). Each month's driver lines are
 * `sumPreviews` of the very per-week lines returned beside them, so the two
 * views cannot drift. Months and weeks come out in date order.
 */
export function groupByBusinessMonth(
  weeks: readonly WeekEarnings[], links: DriverLinks,
): MonthGroup[] {
  const months = new Map<string, MonthGroup>();
  const { booked } = splitEarners(weeks);
  const ordered = [...weeks].sort((a, b) => a.segment.from.localeCompare(b.segment.from));
  for (const week of ordered) {
    const [year, month] = week.segment.monday.split('-').map(Number);
    const key = `${year}-${month}`;
    const group = months.get(key) ?? { year, month, weeks: [], drivers: [] };
    group.weeks.push({
      segment: week.segment,
      weekNumber: weekNumberOf(week.segment),
      drivers: summarizeByDriver([week], links, booked),
    });
    months.set(key, group);
  }
  for (const group of months.values()) {
    group.drivers = sumPreviews(group.weeks.flatMap(w => w.drivers));
  }
  return [...months.values()];
}
