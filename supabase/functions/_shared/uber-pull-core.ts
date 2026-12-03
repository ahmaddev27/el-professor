/**
 * The scheduled Uber pull: which operating day is due, what is still to claim,
 * and the income rows of one day. Decided here and tested without a database.
 *
 * No Deno, `npm:` or `jsr:` import, so vitest runs this file in Node like
 * abrechnung-schedule-core.ts, and nothing here reads a clock or a database:
 * the job passes `now` and the rows in.
 *
 * ## The rules this file is the only place for
 *
 * 1. **Uber's operating day D runs from D 04:00 to D+1 04:00 (Europe/Berlin).**
 *    At a Berlin wall time T the day still RUNNING is T's date, or the day
 *    before when T is earlier than 04:00.
 *
 * 2. **A run pulls the most recent COMPLETED operating day**, the one before the
 *    running day, never the running one: a half day would be imported as a whole
 *    one. `uber_pull_claim` refuses a day that is not complete as a second wall.
 *
 * 3. **Every company is pulled at 06:00 Europe/Berlin, with no switch of its
 *    own** (owner, 30.11.2026). A MORNING is the Berlin date of the latest
 *    06:00: before 06:00 it is still yesterday's. Every tick of that morning
 *    plans the same days, so a tick at 06:10 and one at 15:40 ask for the same
 *    ones, and whatever the first ticks did not reach is claimed by a later one.
 *
 * 4. **A morning pulls the seven completed operating days before it**, the day
 *    before first, so a figure Uber corrects later is taken in. Each day is
 *    claimed once per morning; the database's writer replaces a driver's day
 *    only when its figures changed. A day that failed is pulled again by the
 *    next morning: nothing is retried within one.
 *
 * 5. **Never a week or a month.** One claim is one operating day; the screens
 *    sum days into weeks and months.
 *
 * Comparisons are on Berlin WALL-CLOCK minutes, not instants, the way the
 * database's claim computes the morning (`now() AT TIME ZONE 'Europe/Berlin'`).
 */
import { addDays, berlinParts } from './abrechnung-schedule-core.ts';
import {
  centsToDecimal,
  mondayOf,
  negativeFigures,
  figureBecomesRow,
  bookedEarnerName,
  hasMoney,
  uberKeyOfUuid,
  unmatchedIncomeKey,
  type NegativeFigure,
  type UberDriverEarnings,
  type UnmatchedEarner,
} from './uber-earnings-core.ts';

/** Uber's operating day starts here, in minutes after midnight Berlin time. */
export const OPERATING_DAY_START_MINUTES = 4 * 60;

/** Every company's morning pull, in minutes after midnight Berlin time. */
export const DAILY_PULL_MINUTES = 6 * 60;

/** How many completed operating days one morning pulls, the day before it first. */
export const WINDOW_DAYS = 7;

/** The operating day a Berlin wall-clock moment falls in. */
export function operatingDayOf(day: string, minutes: number): string {
  return minutes < OPERATING_DAY_START_MINUTES ? addDays(day, -1) : day;
}

/** The operating day still running at `instant`. */
export function runningOperatingDay(instant: Date): string {
  const parts = berlinParts(instant);
  return operatingDayOf(parts.day, parts.minutes);
}

/** The most recent operating day that has COMPLETED at `instant`. */
export function completedOperatingDay(instant: Date): string {
  return addDays(runningOperatingDay(instant), -1);
}

export type UberPullOutcome =
  | 'imported' | 'imported_with_gap' | 'unchanged' | 'nothing_to_import' | 'blocked_unlinked' | 'blocked_unmatched'
  | 'already_imported' | 'not_connected' | 'seal_unreadable' | 'token_rejected'
  | 'partner_refused' | 'partner_unavailable' | 'partner_malformed'
  | 'company_blocked' | 'refused' | 'failed';

/**
 * An outcome that wrote what was asked, had nothing to write, or found every
 * figure already stored (`unchanged`, the normal answer for the six days before
 * yesterday).
 */
const SUCCESS_OUTCOMES: ReadonlySet<string> = new Set(['imported', 'unchanged', 'nothing_to_import']);

/** Anything but a success, and a claim with no outcome at all (a crash), is a failure a person must see. */
export function isFailure(outcome: string | null): boolean {
  return outcome === null || !(SUCCESS_OUTCOMES.has(outcome) || outcome === GAP_OUTCOME);
}

/**
 * The day was written for every earner Reidey sent, and at least one earner it
 * could not place has no earnings. Not a success, because money is missing, and
 * not a failure, because the rows are there: the screen shows it as a third
 * thing, with the names.
 */
export const GAP_OUTCOME = 'imported_with_gap';

export function isGap(outcome: string | null): boolean {
  return outcome === GAP_OUTCOME;
}

/** One company from `uber_pull_daily_candidates`. */
export interface UberDailyCompany {
  company_id: string;
  /** The company's daily claims of the last mornings, whatever their outcome. */
  runs: ReadonlyArray<{ day_key: string; occurrence_day: string | null; outcome: string | null }>;
}

/**
 * The morning `now` belongs to: the Berlin date of the latest 06:00, so a
 * moment before 06:00 is still the previous day's morning. The database's
 * `uber_pull_claim_daily` computes the same date and accepts this one or the
 * one before.
 */
export function morningOf(now: Date): string {
  const parts = berlinParts(now);
  return parts.minutes < DAILY_PULL_MINUTES ? addDays(parts.day, -1) : parts.day;
}

/** One claim the job should try: `offset` days before the morning (1 is the day before). */
export interface UberDailyTask {
  day: string;
  offset: number;
}

/** What is still to be claimed for one company this morning. */
export interface UberDailyPlan {
  companyId: string;
  morning: string;
  /** In offset order: the day before the morning first. */
  tasks: UberDailyTask[];
}

/**
 * The days of this morning still to claim for one company, or null when every
 * one is held. A day claimed this morning is never claimed again this morning,
 * whatever its outcome: a failure is pulled again by the next one. A day that
 * has not completed (never the case after 06:00, but the rule is stated, not
 * assumed) is not planned; the database refuses it as a second wall.
 */
export function planDaily(company: UberDailyCompany, now: Date): UberDailyPlan | null {
  const morning = morningOf(now);
  const running = runningOperatingDay(now);
  const held = new Set(
    company.runs.filter((r) => r.occurrence_day === morning).map((r) => r.day_key),
  );
  const tasks: UberDailyTask[] = [];
  for (let offset = 1; offset <= WINDOW_DAYS; offset++) {
    const day = addDays(morning, -offset);
    if (day >= running || held.has(day)) continue;
    tasks.push({ day, offset });
  }
  return tasks.length === 0 ? null : { companyId: company.company_id, morning, tasks };
}

/**
 * `Woche N`: how many Mondays of the Monday's month have passed, this one
 * included. Same value as the screen's `weekNumberOf` (pinned by a parity test).
 */
export function businessWeekNumber(monday: string): number {
  const dayOfMonth = Number(monday.slice(8, 10));
  return Math.floor((dayOfMonth - 1) / 7) + 1;
}

/** The text written to `income.description`; `Woche \d+` must stay first. */
export function importDescription(week: number): string {
  return `Woche ${week} - Uber`;
}

/** One element of the `p_rows` array the system writer takes. */
export interface UberImportRow {
  /**
   * Reidey's driver id (digits), or `uber:<uuid>` for an earner Reidey could
   * not place, whose earnings are booked without a driver (owner, 02.12.2026).
   * Stored as `income.source_driver_key`.
   */
  external_driver_id: string;
  type: 'umsatz' | 'aktionen' | 'trinkgeld' | 'bargeld';
  amount: string;
  date: string;
  week: number;
  description: string;
  trip_count: number | null;
  period_start: string;
  period_end: string;
  /**
   * Only on an `uber:` row: the name the row is stored under, Reidey's own
   * spelling (`bookedEarnerName`). A driver's row never carries one: its name
   * is our `drivers` row's, read through the link by the database.
   */
  driver_name?: string;
}

/** The four figures and the trip count a row set is built from. */
interface Figures {
  fareCents: number;
  promotionCents: number;
  tipsCents: number;
  cashCents: number;
  trips: number | null;
}

const TYPES: ReadonlyArray<{
  type: UberImportRow['type'];
  field: 'fareCents' | 'promotionCents' | 'tipsCents' | 'cashCents';
}> = [
  { type: 'umsatz', field: 'fareCents' },
  { type: 'aktionen', field: 'promotionCents' },
  { type: 'trinkgeld', field: 'tipsCents' },
  { type: 'bargeld', field: 'cashCents' },
];

/**
 * The rows of one operating day, by the screen's own rule: one row per driver
 * per type, a zero amount is not a row (except a `umsatz` of 0 with trips), and
 * the trip count rides on the `umsatz` row only.
 */
export function buildDayRows(day: string, drivers: readonly UberDriverEarnings[]): UberImportRow[] {
  return drivers.flatMap((driver) => figureRows(day, driver.externalDriverId, driver));
}

/** One key's rows of one day; `name` only for an `uber:` key. */
function figureRows(day: string, key: string, figures: Figures, name?: string): UberImportRow[] {
  const week = businessWeekNumber(mondayOf(day));
  const rows: UberImportRow[] = [];
  for (const { type, field } of TYPES) {
    const cents = figures[field];
    if (!figureBecomesRow(type, cents, figures.trips)) continue;
    rows.push({
      external_driver_id: key,
      type,
      amount: centsToDecimal(cents),
      date: day,
      week,
      description: importDescription(week),
      trip_count: type === 'umsatz' ? figures.trips : null,
      period_start: day,
      period_end: day,
      ...(name === undefined ? {} : { driver_name: name }),
    });
  }
  return rows;
}

/**
 * An earner Reidey could not place, booked as income without a driver (owner,
 * 02.12.2026: "the earnings of drivers we deleted, who left us, are still in
 * Uber's history; pull them, without adding the drivers back").
 */
export interface BookableEarner {
  /** `uber:<uuid>`, lower-cased: the rows' `source_driver_key`. */
  key: string;
  /** Reidey's spelling, spaces trimmed: the rows' `driver_name`. */
  name: string;
  figures: Figures;
}

/**
 * The unmatched earners whose earnings are booked without a driver. Every other
 * one stays a recorded gap, as before this rule:
 *
 * - no money: Reidey's older answer, or the earner came without figures;
 * - no usable uuid, or no name (`unmatchedIncomeKey`): a name is never invented;
 * - the same uuid twice in the day's list: which figures are right is unknown;
 * - a uuid one of the day's placed drivers also carries: Reidey contradicts
 *   itself, and booking both would count the earnings twice.
 */
export function bookableUnmatched(
  unmatched: readonly UnmatchedEarner[], drivers: readonly UberDriverEarnings[],
): BookableEarner[] {
  const placedKeys = new Set(drivers.map((d) => uberKeyOfUuid(d.uberDriverUuid)).filter((k): k is string => k !== null));
  const count = new Map<string, number>();
  for (const earner of unmatched) {
    const key = uberKeyOfUuid(earner.uberDriverUuid);
    if (key !== null) count.set(key, (count.get(key) ?? 0) + 1);
  }
  const out: BookableEarner[] = [];
  for (const earner of unmatched) {
    const key = unmatchedIncomeKey(earner);
    if (key === null || count.get(key) !== 1 || placedKeys.has(key) || !hasMoney(earner)) continue;
    out.push({
      key,
      name: bookedEarnerName(earner.name)!,
      figures: {
        fareCents: earner.fareCents, promotionCents: earner.promotionCents,
        tipsCents: earner.tipsCents, cashCents: earner.cashCents, trips: earner.trips,
      },
    });
  }
  return out;
}

/** The rows of the earners booked without a driver, each carrying its name. */
export function buildUnmatchedDayRows(day: string, bookable: readonly BookableEarner[]): UberImportRow[] {
  return bookable.flatMap((b) => figureRows(day, b.key, b.figures, b.name));
}

/**
 * One element of the day sync's `p_reported`. A plain string is a Reidey driver
 * id, as before 02.12.2026. An object is either a driver id carrying the Uber
 * uuid Reidey gave it (so the writer can take along that day's rows booked
 * earlier without a driver for the same uuid), or an `uber:` key with the name
 * its rows are stored under.
 */
export type ReportedEntry =
  | string
  | { key: string; uber_driver_uuid: string }
  | { key: string; name: string };

/**
 * Every driver and every booked earner of the day, once each. A uuid two
 * driver ids share is sent with neither: which of them the earlier rows
 * belonged to is unknown, so nothing is taken along.
 */
export function reportedEntries(
  drivers: readonly UberDriverEarnings[], bookable: readonly BookableEarner[],
): ReportedEntry[] {
  const owners = new Map<string, Set<string>>();
  for (const d of drivers) {
    const key = uberKeyOfUuid(d.uberDriverUuid);
    if (key === null) continue;
    owners.set(key, (owners.get(key) ?? new Set()).add(d.externalDriverId));
  }
  const seen = new Set<string>();
  const out: ReportedEntry[] = [];
  for (const d of drivers) {
    if (seen.has(d.externalDriverId)) continue;
    seen.add(d.externalDriverId);
    const key = uberKeyOfUuid(d.uberDriverUuid);
    out.push(key !== null && owners.get(key)!.size === 1
      ? { key: d.externalDriverId, uber_driver_uuid: key.slice('uber:'.length) }
      : d.externalDriverId);
  }
  for (const b of bookable) out.push({ key: b.key, name: b.name });
  return out;
}

/** A booked earner's figure below zero that is not stored, carried like a driver's. */
export function negativeBookedFigures(bookable: readonly BookableEarner[]): NegativeFigure[] {
  return negativeFigures(bookable.map((b) => ({
    externalDriverId: b.key, uberDriverUuid: null, name: b.name,
    fareCents: b.figures.fareCents, promotionCents: b.figures.promotionCents,
    tipsCents: b.figures.tipsCents, cashCents: b.figures.cashCents,
    netOutstandingCents: 0, trips: b.figures.trips, differenceCents: 0,
  })));
}

/** The earners that would produce a row, once each. */
export function driversWithRows(drivers: readonly UberDriverEarnings[], day: string): UberDriverEarnings[] {
  return drivers.filter((d) => buildDayRows(day, [d]).length > 0);
}

/** What uber_pull_place_unlinked takes: Reidey's id and its spelling of the name. */
export interface EarnerToPlace { external_driver_id: string; name: string }

/** Most earners one call may place; the database refuses more (`too_many`). */
export const MAX_PLACED_PER_DAY = 5;

/** Reidey's ids are digits only (the writer's own check), so this is numeric order. */
function byExternalId(a: EarnerToPlace, b: EarnerToPlace): number {
  const ia = a.external_driver_id;
  const ib = b.external_driver_id;
  if (ia.length !== ib.length) return ia.length - ib.length;
  return ia < ib ? -1 : ia > ib ? 1 : 0;
}

/**
 * The earners with money on the day and no confirmed link, once each, in the
 * order of Reidey's id. They are the ones the database may place (link to the
 * one certain namesake, or create the driver) before the day is written, so a
 * new hire does not lose the company a day.
 */
export function earnersToPlace(
  drivers: readonly UberDriverEarnings[], day: string, linked: ReadonlySet<string>,
): EarnerToPlace[] {
  const seen = new Set<string>();
  const out: EarnerToPlace[] = [];
  for (const d of driversWithRows(drivers, day)) {
    if (linked.has(d.externalDriverId) || seen.has(d.externalDriverId)) continue;
    seen.add(d.externalDriverId);
    out.push({ external_driver_id: d.externalDriverId, name: d.name });
  }
  return out.sort(byExternalId);
}

/**
 * The earners one placement call is given: at most MAX_PLACED_PER_DAY, because
 * the database refuses a larger call as a whole and would then create nobody
 * (owner, 30.11.2026: a driver we do not have is created from Uber's data).
 * The rest are placed by a later claim that sees them, at the latest the next
 * morning, which pulls the day again.
 *
 * `held` are the earners a person must decide on (a row they rejected or
 * unlinked, or one the certain-match rule already held back). They go last, so
 * five of them can never take every place and keep a new hire from being
 * created; they are still tried when there is room, because a person may have
 * changed what made them doubtful.
 */
export function placementBatch(
  unlinked: readonly EarnerToPlace[], held: ReadonlySet<string>,
): EarnerToPlace[] {
  const fresh = unlinked.filter((e) => !held.has(e.external_driver_id)).sort(byExternalId);
  const waiting = unlinked.filter((e) => held.has(e.external_driver_id)).sort(byExternalId);
  return [...fresh, ...waiting].slice(0, MAX_PLACED_PER_DAY);
}

/** The longest one roster lookup may take, and the page size and count it reads. */
export const ROSTER_BUDGET_MS = 8_000;
/**
 * The worker is stopped at 60 s, the run stops claiming at 35 s and one earnings
 * call may take 15 s more, so a lookup must end by 45 s into the run.
 */
export const ROSTER_RUN_CUTOFF_MS = 45_000;
/** Less time than this is not worth a request. */
export const ROSTER_MIN_MS = 1_000;
export const ROSTER_MAX_PAGES = 20;
export const ROSTER_PER_PAGE = 100;

/**
 * The Reidey ids worth looking up in the roster before a placement: the batch's
 * earners that no person has to decide on (a held one is never refreshed by the
 * job) and that this run has not searched yet. Once each, in batch order.
 */
export function rosterSearchIds(
  batch: readonly EarnerToPlace[], held: ReadonlySet<string>, searched: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const e of batch) {
    const id = e.external_driver_id;
    if (held.has(id) || searched.has(id) || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/**
 * The roster rows of one page that belong to the wanted ids. The rows are passed
 * on exactly as they arrived: the database decides what a roster row means, and
 * only the id is read here. `pageSize` is how many rows the page held, so the
 * caller can tell an empty page from a page with no wanted driver on it.
 */
export function rosterRowsFor(
  payload: unknown, wanted: ReadonlySet<string>,
): { rows: unknown[]; found: string[]; pageSize: number } {
  const data = (payload as { data?: unknown } | null)?.data;
  if (typeof payload !== 'object' || payload === null || !Array.isArray(data)) {
    return { rows: [], found: [], pageSize: 0 };
  }
  const rows: unknown[] = [];
  const found: string[] = [];
  for (const row of data) {
    if (typeof row !== 'object' || row === null) continue;
    const id = (row as { id?: unknown }).id;
    const isId = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
    if (!isId || !wanted.has(String(id).trim())) continue;
    rows.push(row);
    if (!found.includes(String(id).trim())) found.push(String(id).trim());
  }
  return { rows, found, pageSize: data.length };
}

/** How many pages Reidey's roster has, read from page 1 the way the roster button reads it. */
export function rosterPageCount(payload: unknown): number {
  const meta = (payload as { meta?: { total?: unknown; per_page?: unknown } } | null)?.meta;
  const total = Number(meta?.total);
  const perPage = Number(meta?.per_page ?? ROSTER_PER_PAGE) || ROSTER_PER_PAGE;
  const pages = Number.isFinite(total) && total > 0 ? Math.ceil(total / perPage) : 1;
  return Math.min(pages, ROSTER_MAX_PAGES);
}

/**
 * The instant a roster lookup must be finished by, or null when too little time
 * is left. The worker is stopped at 60 s, the run stops claiming at 35 s with
 * one earnings call of up to 15 s still to come, so a lookup must end by 45 s
 * into the run; past that the earner is still placed, by name only.
 */
export function rosterDeadline(startedAt: number, now: number): number | null {
  const deadline = Math.min(startedAt + ROSTER_RUN_CUTOFF_MS, now + ROSTER_BUDGET_MS);
  return deadline - now < ROSTER_MIN_MS ? null : deadline;
}

/** Why a placement left an earner unplaced, as the run's detail and the screen's hint read it. */
export const PLACEMENT_BLOCK_REASONS = [
  'too_many', 'name_taken', 'name_ambiguous', 'name_inactive', 'name_missing', 'rejected', 'unlinked', 'limit_reached',
  'company_blocked', 'run_not_open',
] as const;
/** What `uber_pull_runs.unlinked` may say: a placement's reason, or none given. */
export const UNLINKED_REASONS = [...PLACEMENT_BLOCK_REASONS, 'not_linked'] as const;
export type UnlinkedReason = typeof UNLINKED_REASONS[number];
export type PlacementBlockReason = typeof PLACEMENT_BLOCK_REASONS[number];

export function isPlacementBlockReason(value: unknown): value is PlacementBlockReason {
  return typeof value === 'string' && (PLACEMENT_BLOCK_REASONS as readonly string[]).includes(value);
}

/**
 * Maps the system writer's refusal reason to the outcome the run records.
 * An unknown reason is `refused`, with the reason in the detail.
 */
export function outcomeOfRefusal(reason: string): UberPullOutcome {
  switch (reason) {
    case 'already_imported': return 'already_imported';
    case 'driver_not_linked': return 'blocked_unlinked';
    case 'company_blocked': return 'company_blocked';
    default: return 'refused';
  }
}

/** One earner with money and no confirmed link, as the run records it: a name, never an id. */
export interface UnlinkedNote { name: string; reason: UnlinkedReason }

/** The longest name `uber_pull_note_unlinked` stores. */
export const MAX_UNLINKED_NAME = 100;

/** Trimmed and cut to the database's limit by character, never inside one. */
function noteName(name: string): string {
  const clipped = Array.from(name.trim()).slice(0, MAX_UNLINKED_NAME).join('').trim();
  return clipped === '' ? '—' : clipped;
}

/**
 * Why each earner still unlinked after the placement was not placed. A refused
 * earner carries the database's reason (matched by the name it answered with,
 * the only thing it answers with); a call the database refused as a whole gives
 * its reason to everyone it was given; an earner left out of the call waits for
 * the next one (`too_many`); anything else is `not_linked`.
 */
export function unlinkedNotes(
  unlinked: readonly EarnerToPlace[], batch: readonly EarnerToPlace[], answer: unknown,
): UnlinkedNote[] {
  const sent = new Set(batch.map((e) => e.external_driver_id));
  const a = answer !== null && typeof answer === 'object'
    ? answer as { ok?: unknown; reason?: unknown; refused?: unknown } : {};
  const callReason = a.ok === false && isPlacementBlockReason(a.reason) ? a.reason : null;
  const refused = new Map<string, PlacementBlockReason>();
  if (Array.isArray(a.refused)) {
    for (const r of a.refused) {
      if (r === null || typeof r !== 'object') continue;
      const { name, reason } = r as { name?: unknown; reason?: unknown };
      if (typeof name === 'string' && isPlacementBlockReason(reason) && !refused.has(name.trim())) {
        refused.set(name.trim(), reason);
      }
    }
  }
  return unlinked.slice(0, MAX_UNMATCHED_NOTES).map((e): UnlinkedNote => {
    let reason: UnlinkedReason;
    if (!sent.has(e.external_driver_id)) reason = 'too_many';
    else if (callReason !== null) reason = callReason;
    else reason = refused.get(e.name.trim()) ?? 'not_linked';
    return { name: noteName(e.name), reason };
  });
}

/** One earner Reidey could not place, as the run records it. */
export interface UnmatchedNote {
  name: string;
  trips: number | null;
  /**
   * Present, and true, only when the earner's earnings are written in this run
   * without a driver (02.12.2026). An earner without it is a recorded gap.
   */
  booked?: true;
}

/** At most this many are recorded on a run; the database refuses more. */
export const MAX_UNMATCHED_NOTES = 200;

/**
 * Each earner once (by Uber uuid, else by name), in the order Reidey sent them.
 * One whose key is in `booked` is marked so and named by the name its rows
 * carry, which is what the writer compares it with.
 */
export function unmatchedNotes(
  unmatched: readonly UnmatchedEarner[], booked: ReadonlyMap<string, string> = new Map(),
): UnmatchedNote[] {
  const seen = new Set<string>();
  const notes: UnmatchedNote[] = [];
  for (const earner of unmatched) {
    const key = earner.uberDriverUuid ?? `name:${earner.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bookedKey = uberKeyOfUuid(earner.uberDriverUuid);
    const bookedName = bookedKey === null ? undefined : booked.get(bookedKey);
    notes.push(bookedName === undefined
      ? { name: earner.name, trips: earner.trips }
      : { name: bookedName, trips: earner.trips, booked: true });
  }
  return notes.slice(0, MAX_UNMATCHED_NOTES);
}

/** What one pulled day comes to. The job acts on this and decides nothing itself. */
export interface DayPlan {
  /**
   * Earners with money and no confirmed link. Their rows are not written; they
   * are recorded on the run first and the day settles `imported_with_gap`, so
   * the linked drivers do not lose the day for them (owner, 30.11.2026).
   */
  unlinked: EarnerToPlace[];
  /**
   * The rows of every LINKED earner, and (`bookUnmatched`) of every earner
   * Reidey could not place whose earnings it sent, under `uber:<uuid>` with no
   * driver. Unlinked earners have none.
   */
  rows: UberImportRow[];
  /**
   * Every driver Reidey sent for the day, once, rows or not. The writer judges
   * exactly these: one listed with nothing left loses that day's rows (Uber
   * corrected it to zero), one not listed is never touched.
   */
  reported: string[];
  /**
   * What the day sync takes as `p_reported`: `reported`, with each driver's
   * Uber uuid where it has one, and the booked earners' `uber:` keys.
   */
  entries: ReportedEntry[];
  /** Earners Reidey could not place; the booked ones are marked. */
  unmatched: UnmatchedNote[];
  /**
   * Figures below zero. `income.amount` cannot hold them, so they are not rows;
   * they are recorded on the run beside the unmatched earners, never dropped.
   */
  skipped: NegativeFigure[];
  /** What a day with no rows is recorded as. */
  emptyOutcome: 'nothing_to_import' | 'imported_with_gap';
}

/**
 * An earner Reidey could not place used to stop the whole day, writing none of
 * the matched drivers' rows. They sent no money for that earner, so nothing was
 * protected by it: the day is written for the earners that were sent and the
 * others are carried to the run's record (owner, 16.10.2026).
 *
 * The same now holds for an earner with money and no confirmed link (owner,
 * 30.11.2026, decision 1(b)): the linked drivers are written, the unlinked
 * earner is a recorded gap, and a later morning inside the window writes the
 * day again once the earner is linked. Before, one such earner stopped the day
 * for every driver of the company.
 *
 * Since 02.12.2026 Reidey may send an unplaced earner's figures, and the
 * nightly job (`bookUnmatched`) books them as income without a driver: rows
 * under `uber:<uuid>` carrying Reidey's name, no driver created or linked, and
 * the earner is no longer a gap. Without figures nothing changes. The history
 * rebuild does not book them yet and leaves the option off.
 */
export function planDay(
  day: string,
  drivers: readonly UberDriverEarnings[],
  unmatched: readonly UnmatchedEarner[],
  linked: ReadonlySet<string>,
  options: { bookUnmatched?: boolean } = {},
): DayPlan {
  const bookable = options.bookUnmatched ? bookableUnmatched(unmatched, drivers) : [];
  const notes = unmatchedNotes(unmatched, new Map(bookable.map((b) => [b.key, b.name])));
  const skipped = [...negativeFigures(drivers), ...negativeBookedFigures(bookable)].slice(0, MAX_UNMATCHED_NOTES);
  const unlinked = earnersToPlace(drivers, day, linked);
  const gapNotes = notes.filter((n) => n.booked !== true);
  return {
    unlinked,
    rows: [
      ...buildDayRows(day, drivers.filter((d) => linked.has(d.externalDriverId))),
      ...buildUnmatchedDayRows(day, bookable),
    ],
    reported: [...new Set(drivers.map((d) => d.externalDriverId))],
    entries: reportedEntries(drivers, bookable),
    unmatched: notes,
    skipped,
    emptyOutcome: gapNotes.length > 0 || skipped.length > 0 || unlinked.length > 0 ? GAP_OUTCOME : 'nothing_to_import',
  };
}
