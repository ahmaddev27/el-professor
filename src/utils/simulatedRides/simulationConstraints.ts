import { effectOfNote, type ConstraintCertainty } from '../constraintDecisionLog';
import { noteExclusionIntervals } from '../driverNoteValidation';
import type { StructuredNote } from '../monatsplanungPhase3';
import { verificationOf, type NoteProvenance } from '../noteProvenance';
import { wallTimeToInstant } from '../fahrtenbuchImportParser';
import { noteClockWindow } from '../noteClockWindow';
import { operatingDayIn, operatingDayStartIn } from './period';
import type { SimulationTenantSettings } from './tenantSettings';

/**
 * What a driver's notes and a vehicle's facts do to a SIMULATED shift
 * (external audit round 4, the owner's decision 5 of 29.10.2026).
 *
 * ## The rule, and why it is not the planner's
 *
 * "احترم القيود التشغيلية المؤكدة ... ولا تعتبر الملاحظات غير المؤكدة قيودًا
 * قطعية" — respect the confirmed constraints, and do not treat unconfirmed
 * notes as hard ones. So, for a generated month:
 *
 * | event                                             | effect on a simulated shift |
 * |---------------------------------------------------|-----------------------------|
 * | blocking note with its own window (`confirmed`)   | hard: no shift inside it    |
 * | blocking note whose window is only the notice date| review: the shift may run, and the decision says so |
 * | past event (Blitzer, accident, breakdown, …)      | review: never a block       |
 * | TÜV expired before the operating day              | hard: the vehicle stays off |
 * | no TÜV date recorded                              | review                      |
 * | negative Werkstatt check (no downtime window)     | review                      |
 *
 * The real planner (`monatsplanungPhase3`) still blocks on a notice-date
 * window, and this module does not change it: that rule moves a hard
 * constraint in a plan that becomes a Stundennachweis, and the owner's
 * decision is about the simulation. The certainty is read from
 * `effectOfNote`, the decision log's own classification, and the window from
 * `noteExclusionIntervals`, the planner's own helper — so "confirmed" here means
 * exactly what the log prints, and the window is exactly the planner's.
 */

export interface NoteVerdict {
  /** A confirmed blocking note the window falls into, or null. */
  blocking: StructuredNote | null;
  /** Blocking notes whose window is not confirmed and that the window falls into. They do not block. */
  review: StructuredNote[];
}

const overlaps = (note: StructuredNote, startMs: number, endMs: number): boolean =>
  noteExclusionIntervals(note).some(iv => startMs < iv.end && endMs > iv.start);

/** A note as the simulator's loader returns it: the planner's fields plus the reviewer's verdict. */
export type SimulationNote = StructuredNote & Pick<NoteProvenance, 'verification_status'>;

/** True when a reviewer marked the note as rejected. An unknown or missing status reads as unverified. */
export function isRejectedNote(note: StructuredNote): boolean {
  return verificationOf(note as SimulationNote) === 'rejected';
}

/**
 * Blocks in the simulation: exclude_from_plan, a window of its own
 * (`effectOfNote` certainty 'confirmed'), and not rejected by a reviewer.
 * Everything else that is exclude_from_plan is review only.
 *
 * Why a rejected note does not block (owner, 03.12.2026): a reviewer has said
 * the note is wrong, so keeping a driver off the road on it would invent an
 * absence. Monatsplanung still blocks on it (its helper does not read the
 * status), which is deliberate: that plan becomes a Stundennachweis.
 */
export function blocksInSimulation(note: StructuredNote): boolean {
  if (isRejectedNote(note)) return false;
  if (note.note_planning_behavior === 'exclude_from_plan') return effectOfNote(note).certainty === 'confirmed';
  return isTimedStoppingEvent(note);
}

/** A must-include note stops its driver for no minute: its day is a required day, its stop a ride-free stretch (owner, 26.12.2026). */
const isMustInclude = (note: StructuredNote): boolean => note.note_planning_behavior === 'must_include_in_plan';

/** Past events that stop the car. A Blitzer or a wait does not, so they stay review only. */
const STOPPING_EVENT_TYPES: ReadonlySet<string> = new Set(['breakdown', 'kontrolle', 'accident']);
const CLOCK_TIME = /^\d{1,2}:\d{2}/;

/**
 * Owner decision 14.12.2026, simulator only: a breakdown, a control or an
 * accident blocks its DRIVER in its own clock window, when the note has its own
 * start date, is not a whole-day note and carries a readable start and end time.
 * An untimed or notice-dated note stays review only. The real planner does not
 * read this and keeps not blocking these types.
 */
export function hasStoppingShape(note: StructuredNote): boolean {
  return STOPPING_EVENT_TYPES.has(note.note_type)
    && !!note.start_date && ISO_DAY.test(note.start_date)
    && note.is_full_day === false
    && CLOCK_TIME.test(note.start_time ?? '') && CLOCK_TIME.test(note.end_time ?? '');
}

/**
 * Since 26.12.2026 neither a must-include note (it needs its day, it never takes
 * the driver off the plan) nor a note with a contradictory time (it neither
 * blocks nor steers) is a block.
 */
function isTimedStoppingEvent(note: StructuredNote): boolean {
  if (!hasStoppingShape(note) || noteClockWindow(note)?.contradictory === true) return false;
  return !isMustInclude(note) || carriesTypedRides(note);
}

/** Whether the run marked this note as one that carries typed rides (`markNotesWithTypedRides`). */
const carriesTypedRides = (note: StructuredNote): boolean => (note as { carriesTypedRides?: true }).carriesTypedRides === true;

/**
 * A must-include stopping note that carries typed rides in this run keeps today's behaviour completely
 * (brief 3.3): it blocks its driver in its own time. The run marks its own copy of such a note once; the
 * note's own typed ride is planned without it (`notesWithout`), so only another ride is kept out.
 */
export function markNotesWithTypedRides(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  typedNoteIds: ReadonlySet<string>,
): ReadonlyMap<string, readonly StructuredNote[]> {
  if (typedNoteIds.size === 0) return notes;
  const out = new Map<string, readonly StructuredNote[]>();
  for (const [key, list] of notes) out.set(key, list.map(n => (typedNoteIds.has(n.id) ? { ...n, carriesTypedRides: true } : n)));
  return out;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}/;

function addDays(day: string, days: number): string {
  const d = new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** `YYYY-MM-DD` strings compare as dates, so the zone never enters. */
function span(note: StructuredNote): { from: string; to: string } | null {
  const from = note.start_date ?? note.note_date?.slice(0, 10) ?? null;
  const to = note.end_date ?? from;
  return from && to && ISO_DAY.test(from) && ISO_DAY.test(to) ? { from: from.slice(0, 10), to: to.slice(0, 10) } : null;
}

/**
 * Whether a note's dates touch the month, with one day of margin each side
 * (an operating day reaches into the next calendar day). Counts what the month
 * can feel, not what was loaded.
 */
export function noteTouchesPeriod(note: StructuredNote, firstDay: string, lastDay: string): boolean {
  const s = span(note);
  return s !== null && s.from <= addDays(lastDay, 1) && s.to >= addDays(firstDay, -1);
}

/**
 * Notes cut to the period, for the simulator only. `noteExclusionIntervals`
 * stops after 366 days, counted from the note's start, so a long absence that
 * began long before the month stopped blocking inside it and failed open.
 * That helper is shared with Monatsplanung and stays as it is; the simulator
 * hands it a window that starts at the period instead.
 *
 * Only a note with its own start and end date, start <= end, overlapping the
 * period (one day of margin each side) is cut; it is a copy, and it keeps its
 * `start_date`, so its certainty stays `confirmed`. Every other note, notice-
 * dated, single-day, malformed or outside the period, is passed through.
 */
export function clipNotesToPeriod(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  firstDay: string,
  lastDay: string,
): Map<string, StructuredNote[]> {
  const lo = addDays(firstDay, -1);
  const hi = addDays(lastDay, 1);
  const out = new Map<string, StructuredNote[]>();
  for (const [driverId, list] of notes) {
    out.set(driverId, list.map(note => {
      const { start_date: start, end_date: end } = note;
      if (!start || !end || !ISO_DAY.test(start) || !ISO_DAY.test(end)) return note;
      const from = start.slice(0, 10);
      const to = end.slice(0, 10);
      if (from > to || to < lo || from > hi) return note;
      return { ...note, start_date: from < lo ? lo : start, end_date: to > hi ? hi : end };
    }));
  }
  return out;
}

export function noteVerdict(
  driverId: string | undefined,
  startMs: number,
  endMs: number,
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
): NoteVerdict {
  const out: NoteVerdict = { blocking: null, review: [] };
  if (!driverId) return out;
  for (const note of notes.get(driverId) ?? []) {
    const blocks = blocksInSimulation(note);
    if (!blocks && note.note_planning_behavior !== 'exclude_from_plan') continue;
    if (!overlaps(note, startMs, endMs)) continue;
    if (blocks) {
      if (!out.blocking) out.blocking = note;
    } else {
      out.review.push(note);
    }
  }
  return out;
}

// ── Vehicle bindings (07.12.2026) ───────────────────────────────────────────

/** A note as the simulator's loader returns it, with the two columns a vehicle binding reads. */
export type BindingNote = SimulationNote & { car_id?: string | null; ride_start_at?: string | null };

export interface VehicleBinding {
  carId: string;
  plate: string;
  noteId: string;
  /** The instant the note names (its ride, else its start time on a one-day note), when it names one that day. */
  at?: Date;
}

/** Two notes of one driver named different cars for one operating day: neither binds. */
export interface VehicleBindingConflict {
  driverId: string;
  day: string;
  noteIds: string[];
  plates: string[];
}

export interface VehicleBindings {
  /** `drivers.id` -> operating day -> the binding. A conflicted day is not in it. */
  bindings: Map<string, Map<string, VehicleBinding>>;
  conflicts: VehicleBindingConflict[];
}

type BindingSettings = Pick<SimulationTenantSettings, 'timeZone' | 'operatingDayStartHour'>;
/** The chosen days. */
type DayPeriod = { firstDay: string; lastDay: string };

const HHMM = /^(\d{2}):(\d{2})/;

/** The note's time as an instant on `date`, or null when it has none or the clocks make it unreadable. */
function noteInstant(note: BindingNote, date: string, settings: BindingSettings): number | null {
  if (note.ride_start_at) {
    const ms = Date.parse(note.ride_start_at);
    return Number.isNaN(ms) ? null : ms;
  }
  const t = note.start_time ? HHMM.exec(note.start_time) : null;
  if (!t || note.is_full_day) return null;
  const r = wallTimeToInstant({ year: +date.slice(0, 4), month: +date.slice(5, 7), day: +date.slice(8, 10), hour: +t[1], minute: +t[2], second: 0 }, settings.timeZone);
  return r.kind === 'ok' ? r.ms : null;
}

/**
 * The operating days a note's dates fall on, each with the note's instant when
 * it names one. The 04:00 cut is the one `driverMonthPlan.noteExclusions` uses
 * (the operating day of a calendar date is that date, and its night tail runs
 * to 04:00 of the next): a note dated D whose own time is before the cut, a
 * ride at 01:30 or a start time of 02:00, belongs to operating day D-1, because
 * that is the day the driver's duty that night is on. A note with no time, and
 * every day of a range, is the operating day of its calendar date. A note that
 * names a window takes the day and the start of the part a duty can cover
 * (`noteDutyWindow`); `period` holds that choice to the chosen days.
 */
export function bindingDays(note: BindingNote, settings: BindingSettings, period?: DayPeriod): { day: string; at: number | null }[] {
  const s = span(note);
  if (!s) return [];
  if (noteClockWindow(note)?.contradictory) return [{ day: s.from, at: null }];
  if (s.from === s.to) {
    const window = noteDutyWindow(note, settings, period);
    if (window) return [{ day: window.day, at: window.startMs }];
    const at = noteInstant(note, s.from, settings);
    const day = at !== null ? operatingDayIn(at, settings.timeZone, settings.operatingDayStartHour) : s.from;
    return [{ day, at }];
  }
  const out: { day: string; at: number | null }[] = [];
  for (let d = s.from; d <= s.to && out.length < 400; d = addDays(d, 1)) {
    out.push({ day: d, at: null });
  }
  return out;
}

/**
 * The vehicle a driver's note ties his operating day to (owner, 07.12.2026).
 *
 * A binding is a `must_include_in_plan` note with a `car_id` that is one of the
 * run's cars, not rejected by a reviewer (a rejected note is review only, like
 * `blocksInSimulation`), on its own date or dates. A note with no car binds
 * nothing; an `exclude_from_plan` note never binds (it blocks, whatever car it
 * names). Notes arrive already clipped to the period; the days returned are cut
 * to `[firstDay, lastDay]` here too. Two notes naming different cars for one
 * driver and day cancel each other: neither binds and the pair is returned as
 * a conflict. This reads `driver_notes` through the simulator's own rules and
 * never edits Monatsplanung's reading; a note never invents a duty.
 */
export function vehicleBindings(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  cars: readonly { id: string; plate: string }[],
  period: { firstDay: string; lastDay: string },
  settings: BindingSettings,
): VehicleBindings {
  const plateOf = new Map(cars.map(c => [c.id, c.plate] as const));
  const bindings = new Map<string, Map<string, VehicleBinding>>();
  const conflicts: VehicleBindingConflict[] = [];
  for (const [driverId, list] of notes) {
    const perDay = new Map<string, VehicleBinding[]>();
    for (const raw of list) {
      const note = raw as BindingNote;
      if (note.note_planning_behavior !== 'must_include_in_plan' || isRejectedNote(note)) continue;
      const plate = note.car_id ? plateOf.get(note.car_id) : undefined;
      if (!note.car_id || plate === undefined) continue;
      for (const { day, at } of bindingDays(note, settings, period)) {
        if (day < period.firstDay || day > period.lastDay) continue;
        const binding: VehicleBinding = { carId: note.car_id, plate, noteId: note.id, ...(at !== null ? { at: new Date(at) } : {}) };
        perDay.set(day, [...(perDay.get(day) ?? []), binding]);
      }
    }
    for (const [day, found] of perDay) {
      const cars = new Set(found.map(b => b.carId));
      if (cars.size > 1) {
        conflicts.push({ driverId, day, noteIds: found.map(b => b.noteId), plates: [...new Set(found.map(b => b.plate))] });
        continue;
      }
      const days = bindings.get(driverId) ?? new Map<string, VehicleBinding>();
      days.set(day, found[0]);
      bindings.set(driverId, days);
    }
  }
  return { bindings, conflicts };
}

/** A time a driver's note names on one operating day, which a simulated ride should run over (owner, 18.12.2026). */
export interface NoteTimeAnchor {
  /** The instant the note names: its ride start, else its start time on a one-day note. */
  at: number;
  noteId: string;
  /** A note that names a window (`noteDutyWindow`): where the part of this operating day ends. Absent: an instant. */
  endAt?: number;
  /** The start the note itself names, when `at` is the cut hour of a time that began before it: what a sentence prints. */
  namedAt?: number;
  /** The run's car the note names, or null for a note with no car (a Blitzer that names none rides any vehicle). */
  carId: string | null;
  plate: string | null;
  /** Exact place of the note, when the owner recorded one. */
  location?: { lat: number; lon: number };
}

/**
 * The times a driver's notes name, per operating day (owner, 18.12.2026: "the
 * notes time must be noted too"). A `must_include_in_plan` note that is not
 * rejected and does not block in the simulator (a timed breakdown, control or
 * accident blocks, 14.12.2026, and its time is a block, not a ride), dated one
 * day and naming an instant that day, gives an anchor: the duty is placed so a
 * simulated ride runs at that minute, on the note's car when it names one of
 * the run's cars. A note that names a window (`noteDutyWindow`) gives the start
 * of its planned part with `endAt`: the duty is placed over that part, and no
 * ride is asked for at one minute. A note naming a car outside the run gives
 * none; a note over several dates gives none, because it names no instant.
 * The day is `bindingDays`' cut, so the anchor and the vehicle binding of one
 * note always fall on the same day.
 */
export function noteTimeAnchors(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  cars: readonly { id: string; plate: string }[],
  period: { firstDay: string; lastDay: string },
  settings: BindingSettings,
): Map<string, Map<string, NoteTimeAnchor[]>> {
  const plateOf = new Map(cars.map(c => [c.id, c.plate] as const));
  const out = new Map<string, Map<string, NoteTimeAnchor[]>>();
  for (const [driverId, list] of notes) {
    for (const raw of list) {
      const note = raw as BindingNote;
      if (note.note_planning_behavior !== 'must_include_in_plan' || isRejectedNote(note) || blocksInSimulation(note) || hasStoppingShape(note) || noteClockWindow(note)?.contradictory) continue;
      const plate = note.car_id ? plateOf.get(note.car_id) : null;
      if (plate === undefined) continue;
      const days = bindingDays(note, settings, period);
      if (days.length !== 1) continue;
      const { day, at } = days[0];
      if (at === null || day < period.firstDay || day > period.lastDay) continue;
      const window = noteDutyWindow(note, settings, period);
      const endAt = window ? { endAt: window.endMs } : {};
      const namedAt = window && window.namedStartMs !== at ? { namedAt: window.namedStartMs } : {};
      const perDay = out.get(driverId) ?? new Map<string, NoteTimeAnchor[]>();
      const location = typeof note.latitude === 'number' && Number.isFinite(note.latitude)
        && typeof note.longitude === 'number' && Number.isFinite(note.longitude)
        ? { lat: note.latitude, lon: note.longitude } : undefined;
      perDay.set(day, [...(perDay.get(day) ?? []), {
        at, ...endAt, ...namedAt, noteId: note.id, carId: note.car_id ?? null, plate,
        ...(location ? { location } : {}),
      }]);
      out.set(driverId, perDay);
    }
  }
  for (const perDay of out.values()) for (const list of perDay.values()) list.sort((a, b) => a.at - b.at || a.noteId.localeCompare(b.noteId));
  return out;
}

/**
 * The window a one-day note names, for a duty to cover (27.12.2026): its own clock start and end. No duty runs
 * across the cut hour, so a time that does is two parts on two operating days: the longer part counts, on a tie the
 * one the time starts in, and with `period` only a part on a chosen day. 03:00 to 06:00 is thus covered from 04:00
 * to 06:00 on the date it is written on, also when that date is the only day chosen. `namedStartMs` and
 * `namedEndMs` are the whole time the note names. Null for a stopping note (those are stops), a note with a ride
 * start or with typed rides, a range, a contradictory or unreadable time, and a note whose end is not after its
 * start: that one stays an instant.
 */
export function noteDutyWindow(
  note: BindingNote,
  settings: BindingSettings,
  period?: DayPeriod,
): { day: string; startMs: number; endMs: number; namedStartMs: number; namedEndMs: number } | null {
  if (hasStoppingShape(note) || note.ride_start_at || carriesTypedRides(note)) return null;
  const found = stopsOfNote(note, settings);
  if (found.length !== 1 || found[0].endMs <= found[0].startMs) return null;
  const { day, startMs, endMs } = found[0];
  const nextDay = addDays(day, 1);
  const cut = operatingDayStartIn(nextDay, settings.timeZone, settings.operatingDayStartHour);
  const parts = cut.kind !== 'ok' || endMs <= cut.ms
    ? [{ day, startMs, endMs }]
    : [{ day, startMs, endMs: cut.ms }, { day: nextDay, startMs: cut.ms, endMs }];
  const longest = parts
    .filter(p => !period || (p.day >= period.firstDay && p.day <= period.lastDay))
    .sort((a, b) => (b.endMs - b.startMs) - (a.endMs - a.startMs))[0];
  return longest ? { ...longest, namedStartMs: startMs, namedEndMs: endMs } : null;
}

/** A must-include stopping note's time in one driver's day: no ride runs inside it, the day stays in the plan. */
export interface NoteStop {
  startMs: number;
  endMs: number;
  noteId: string;
  /** The run's car the note names, or null. */
  carId: string | null;
}

/**
 * The stops of must-include breakdown, control and accident notes with a readable,
 * non-contradictory clock window, per driver and operating day (owner, 26.12.2026).
 * `withTypedRides`: ids of notes that carry typed rides in this run; they keep today's
 * behaviour and give no stop.
 */
export function noteStops(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  cars: readonly { id: string; plate: string }[],
  period: { firstDay: string; lastDay: string },
  settings: BindingSettings,
  withTypedRides?: ReadonlySet<string>,
): Map<string, Map<string, NoteStop[]>> {
  const carIds = new Set(cars.map(c => c.id));
  const out = new Map<string, Map<string, NoteStop[]>>();
  for (const [driverId, list] of notes) {
    for (const note of list as readonly BindingNote[]) {
      if (!isMustInclude(note) || isRejectedNote(note) || !hasStoppingShape(note) || withTypedRides?.has(note.id)) continue;
      const carId = note.car_id && carIds.has(note.car_id) ? note.car_id : null;
      for (const stop of stopsOfNote(note, settings)) {
        if (stop.day > period.lastDay) continue;
        // A stop that began before the period and reaches into it is kept (filed under its own start day):
        // whatever a stop touches is kept free, on every operating day (review 26.12.2026, point 16).
        const reachesIn = operatingDayIn(Math.max(stop.endMs, stop.startMs + 1) - 1, settings.timeZone, settings.operatingDayStartHour) >= period.firstDay;
        if (stop.day < period.firstDay && !reachesIn) continue;
        const perDay = out.get(driverId) ?? new Map<string, NoteStop[]>();
        perDay.set(stop.day, [...(perDay.get(stop.day) ?? []), { startMs: stop.startMs, endMs: stop.endMs, noteId: note.id, carId }]);
        out.set(driverId, perDay);
      }
    }
  }
  for (const perDay of out.values()) for (const list of perDay.values()) list.sort((x, y) => x.startMs - y.startMs || x.noteId.localeCompare(y.noteId));
  return out;
}

/** Every stop of one driver, whichever day it is filed under, that overlaps the span, by start. */
export function stopsTouching(
  perDay: ReadonlyMap<string, readonly NoteStop[]> | undefined,
  fromMs: number,
  toMs: number,
): NoteStop[] {
  const out: NoteStop[] = [];
  for (const list of perDay?.values() ?? []) for (const stop of list) if (stop.startMs < toMs && Math.max(stop.endMs, stop.startMs + 1) > fromMs) out.push(stop);
  return out.sort((x, y) => x.startMs - y.startMs || x.noteId.localeCompare(y.noteId));
}

/**
 * The must-include stop of another note that a span of one driver's runs into, or null.
 * A typed ride may not run into it (owner, 26.12.2026); a zero-minute stop counts as one millisecond.
 */
export function stopRunInto(
  driverId: string, startMs: number, endMs: number,
  notes: ReadonlyMap<string, readonly StructuredNote[]>, settings: BindingSettings,
  ownNoteId: string,
): NoteStop['noteId'] | null {
  for (const note of (notes.get(driverId) ?? []) as readonly BindingNote[]) {
    if (note.id === ownNoteId || !isMustInclude(note) || isRejectedNote(note) || !hasStoppingShape(note)) continue;
    for (const stop of stopsOfNote(note, settings)) {
      if (startMs < Math.max(stop.endMs, stop.startMs + 1) && endMs > stop.startMs) return note.id;
    }
  }
  return null;
}

/** The offset of a zone at an instant, in ms (wall clock read as UTC, less the instant). */
function zoneOffsetMs(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms));
  const n = (t: string): number => +(parts.find(x => x.type === t)?.value ?? 0);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second')) - Math.floor(ms / 1000) * 1000;
}

/** A wall time as an instant. The hour that exists twice (October) takes the earlier instant; one the clocks skip gives none. */
function instantOf(wall: { year: number; month: number; day: number; hour: number; minute: number; second: number }, zone: string): number | null {
  const r = wallTimeToInstant(wall, zone);
  if (r.kind === 'ok') return r.ms;
  if (r.kind === 'nonexistent') return null;
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  const day = 86_400_000;
  const offsets = new Set([asUtc - day, asUtc + day].map(p => zoneOffsetMs(p, zone)));
  return Math.min(...[...offsets].map(o => asUtc - o));
}

/**
 * The stops of a stopping note by its own clock times (never `ride_start_at`), one per day of its dates:
 * a range repeats its times on every day (`noteClockWindow`). Empty when unreadable or contradictory. It reads no
 * note type, so the obligations panel takes any note's window from it too (`noteObligationBuild.ts`).
 */
export function stopsOfNote(note: BindingNote, settings: BindingSettings): { day: string; startMs: number; endMs: number }[] {
  const s = span(note);
  const w = noteClockWindow(note);
  if (!s || !w || w.contradictory) return [];
  const out: { day: string; startMs: number; endMs: number }[] = [];
  for (let date = s.from, n = 0; date <= s.to && n < 366; date = addDays(date, 1), n++) {
    const ms = instantOf({ year: +date.slice(0, 4), month: +date.slice(5, 7), day: +date.slice(8, 10), hour: Math.floor(w.startMinute / 60), minute: w.startMinute % 60, second: 0 }, settings.timeZone);
    if (ms === null) continue;
    out.push({ day: operatingDayIn(ms, settings.timeZone, settings.operatingDayStartHour), startMs: ms, endMs: ms + w.minutes * 60_000 });
  }
  return out;
}

export interface VehicleFacts {
  /** `YYYY-MM-DD`, or null/undefined when not recorded. */
  tuev_gueltig_bis?: string | null;
}

export type VehicleVerdict =
  | { kind: 'usable' }
  | { kind: 'review'; code: 'tuev_missing'; reason: string }
  | { kind: 'blocked'; code: 'tuev_expired'; reason: string; certainty: ConstraintCertainty };

/**
 * Whether a vehicle may carry a simulated shift on one operating day. The TÜV
 * date is the last day it is valid; both sides are `YYYY-MM-DD`, so the string
 * order is the calendar order and no zone enters the comparison.
 */
export function vehicleVerdict(vehicle: VehicleFacts, day: string): VehicleVerdict {
  const valid = vehicle.tuev_gueltig_bis;
  if (!valid) return { kind: 'review', code: 'tuev_missing', reason: 'Kein TÜV-Datum erfasst - Fahrzeug eingesetzt, bitte prüfen' };
  if (day > valid) {
    return { kind: 'blocked', code: 'tuev_expired', certainty: 'confirmed', reason: `TÜV am ${valid} abgelaufen - Fahrzeug nicht eingesetzt` };
  }
  return { kind: 'usable' };
}

/** One decision about one shift: placed, placed with something to review, or kept off with the reason. */
export interface ShiftDecision {
  day: string;
  /** The duty and part of an accepted shift of a day over 360 minutes (Round 8); absent for a single shift. */
  dutyId?: string;
  part?: 1 | 2;
  plate: string;
  /** `cars.id`, when the caller knew it. */
  vehicleId: string | null;
  /** `drivers.id`, when the decision names a driver. Never a name: a name is not an identity. */
  driverId: string | null;
  outcome: 'accepted' | 'accepted_with_review' | 'excluded';
  /** Stable code: `accepted`, a capacity reason, or the review cause. */
  code: string;
  /** German, for the workbook. */
  reason: string;
  /** The note id, `tuev`, or null. */
  eventRef: string | null;
  certainty: ConstraintCertainty | null;
  /** The shift's window, for an accepted shift. */
  startMs: number | null;
  endMs: number | null;
  /** How many identical refusals this row stands for (a refusal is recorded per attempt). */
  count: number;
}

/** Collapse identical refusals (same day, vehicle, driver, code, event) into one row with a count. */
export function collapseDecisions(rows: readonly ShiftDecision[]): ShiftDecision[] {
  const out = new Map<string, ShiftDecision>();
  for (const row of rows) {
    if (row.outcome !== 'excluded') {
      out.set(`${out.size}|accepted`, { ...row });
      continue;
    }
    const key = [row.day, row.plate, row.driverId ?? '', row.code, row.eventRef ?? ''].join('|');
    const seen = out.get(key);
    if (seen) seen.count += row.count;
    else out.set(key, { ...row });
  }
  return [...out.values()];
}
