/**
 * What the engine tells about the notes that must be in the plan (owner,
 * 26.12.2026): the days each needs worked (`buildRequiredDays`, the input of
 * `planDriverMonth`) and what became of each (`buildNoteObligations`, the
 * result's `noteObligations`). Pure; the contract is `noteObligations.ts`.
 *
 * The day of a note: a live link to a real trip decides it (the trip's operating
 * day); otherwise the binding days, except that a contradictory time names no
 * instant, so the note falls on its calendar date.
 */
import type { StructuredNote } from '../monatsplanungPhase3';
import { noteClockWindow } from '../noteClockWindow';
import type { DriverMonthPlan, RequiredDay } from './driverMonthPlan';
import {
  CAPACITY_CAUSE,
  BOUND_CAR_CAUSE,
  DAY_STATUS_CAUSE,
  NOT_PLANNED_CAUSE,
  compareObligations,
  obligationOutcome,
  type BoundCarCause,
  type NoteObligation,
  type NoteObligationCause,
} from './noteObligations';
import type { NoteRide, NoteRidesReport } from './noteRides';
import { operatingDayIn } from './period';
import type { RealTrip } from './realTrips';
import { realTripBlocks } from './realTripBlocks';
import { wholeMinute } from './time';
import { bindingDays, hasStoppingShape, isRejectedNote, noteDutyWindow, stopsOfNote as noteWindowsOf, type BindingNote, type NoteStop } from './simulationConstraints';
import type { SimRide, SimShift } from './types';

type NoteSettings = { timeZone: string; operatingDayStartHour: number };
type Period = { firstDay: string; lastDay: string };

/** A listed note: must be in the plan, not rejected by a reviewer. */
export const isMustNote = (note: StructuredNote): boolean =>
  note.note_planning_behavior === 'must_include_in_plan' && !isRejectedNote(note);

/** The calendar date of a one-date note, for a contradictory time. */
function calendarDate(note: StructuredNote): string | null {
  const day = (note.start_date ?? note.note_date ?? '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
}

/** The note's days cut to the period, with the instant it names (one-day notes only). */
function ownDays(note: StructuredNote, settings: NoteSettings, period?: Period): { days: string[]; at: number | null } {
  if (noteClockWindow(note)?.contradictory) {
    const day = calendarDate(note);
    return { days: day ? [day] : [], at: null };
  }
  const found = bindingDays(note as BindingNote, settings, period);
  return { days: found.map(d => d.day), at: found.length === 1 ? found[0].at : null };
}

/** The operating days a note falls on in the period (`links`: the trips of the note's live links). */
export function noteDaysIn(
  note: StructuredNote,
  period: Period,
  settings: NoteSettings,
  linkedTrips: readonly RealTrip[],
): { days: string[]; at: number | null } {
  if (linkedTrips.length > 0) {
    const days = [...new Set(linkedTrips.map(t => t.operatingDay))].sort();
    return { days: days.filter(d => d >= period.firstDay && d <= period.lastDay), at: null };
  }
  const own = ownDays(note, settings, period);
  return { days: own.days.filter(d => d >= period.firstDay && d <= period.lastDay), at: own.at };
}

/**
 * The operating day before the chosen days, for a one-date note that is written on a chosen day while its time lies
 * before the cut hour (03:10 on the first chosen day). Nobody would find such a note in the panel otherwise.
 */
function dayBeforePeriod(note: StructuredNote, period: Period, settings: NoteSettings): string | null {
  const date = isOneDayNote(note) ? calendarDate(note) : null;
  if (date === null || date < period.firstDay || date > period.lastDay) return null;
  const day = ownDays(note, settings).days[0];
  return day !== undefined && day < period.firstDay ? day : null;
}

/** Real trips of `realTrips` a note links to, by trip id. */
function linkedTripsOf(note: StructuredNote, links: ReadonlyMap<string, readonly string[]> | undefined, byId: ReadonlyMap<string, RealTrip>, driverId: string): RealTrip[] {
  // The full read, and only a trip of the note's own driver (review of 26.12.2026, point 7).
  return (note.id ? links?.get(note.id) ?? [] : []).map(id => byId.get(id)).filter((t): t is RealTrip => t !== undefined && t.driverId === driverId);
}

/** Every stop of one note, earliest first: one per day of a range (a range repeats its times on every day). */
function stopsOfNote(stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>, driverId: string, noteId: string): NoteStop[] {
  const found: NoteStop[] = [];
  for (const list of stops.get(driverId)?.values() ?? []) found.push(...list.filter(s => s.noteId === noteId));
  return found.sort((a, b) => a.startMs - b.startMs);
}

const stopOf = (stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>, driverId: string, noteId: string): NoteStop | null =>
  stopsOfNote(stops, driverId, noteId)[0] ?? null;

/** Whether the note's own dates name one day (read before any cut to the month). */
function isOneDayNote(note: StructuredNote): boolean {
  const from = (note.start_date ?? note.note_date ?? '').slice(0, 10);
  const to = (note.end_date ?? note.start_date ?? note.note_date ?? '').slice(0, 10);
  return from !== '' && from === to;
}

/** The window of a one-day note that names one on its single day (`noteDutyWindow`), else null. A linked note is asked on its trips' day, where the real ride stands and no duty is planned. */
function windowOnDay(note: StructuredNote, days: readonly string[], settings: NoteSettings): ReturnType<typeof noteDutyWindow> {
  return days.length === 1 ? noteDutyWindow(note as BindingNote, settings, { firstDay: days[0], lastDay: days[0] }) : null;
}

export interface RequiredDaysEnv {
  notes: ReadonlyMap<string, readonly StructuredNote[]>;
  period: Period;
  settings: NoteSettings;
  stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>;
  /** Notes carrying typed rides in this run keep today's behaviour completely. */
  typedNoteIds: ReadonlySet<string>;
  links?: ReadonlyMap<string, readonly string[]>;
  realTrips: readonly RealTrip[];
}

/** The days each driver's must-include notes need worked, as `planDriverMonth` reads them. Empty when no note qualifies. */
export function buildRequiredDays(env: RequiredDaysEnv): Map<string, RequiredDay[]> {
  const out = new Map<string, RequiredDay[]>();
  const byId = new Map(env.realTrips.map(t => [t.tripId, t] as const));
  for (const [driverId, list] of env.notes) {
    for (const note of list) {
      if (!isMustNote(note) || env.typedNoteIds.has(note.id)) continue;
      const { days, at } = noteDaysIn(note, env.period, env.settings, linkedTripsOf(note, env.links, byId, driverId));
      if (days.length === 0) continue;
      // One day by the note's OWN dates, not by what is left of them in the month: a range cut to one day opens no weekday.
      const oneDay = isOneDayNote(note);
      const stop = oneDay && days.length === 1 ? stopOf(env.stops, driverId, note.id) : null;
      // A window note (27.12.2026) asks the day for its whole window, a stop keeps its own; a note with one moment stays an instant.
      const window = oneDay && !stop ? windowOnDay(note, days, env.settings) : null;
      const row: RequiredDay = {
        noteId: note.id,
        days,
        oneDay,
        fromMs: stop ? stop.startMs : window ? window.startMs : at,
        toMs: stop ? stop.endMs : window ? window.endMs : at,
        stop: stop !== null,
      };
      out.set(driverId, [...(out.get(driverId) ?? []), row]);
    }
  }
  return out;
}

/**
 * Every fixed ride, typed on a note or a real trip to be built into a duty, asks its own operating day of the plan
 * (28.12.2026): `{ noteId: 'fixed:<id>', days: [day], oneDay: true, from: its start, to: its end, stop: false }`.
 * The plan then keeps the day, opens its weekday and widens its window around the ride, so the duty can grow to the
 * day's planned minutes instead of standing alone. Added into `into`, the notes' own days.
 */
export function fixedRideRequiredDays(
  typed: readonly NoteRide[], embeddable: readonly RealTrip[], settings: NoteSettings, period: Period, into: Map<string, RequiredDay[]>,
): void {
  const add = (id: string, driverId: string, day: string, startMs: number, endMs: number): void => {
    if (day < period.firstDay || day > period.lastDay) return;
    const row: RequiredDay = { noteId: `fixed:${id}`, days: [day], oneDay: true, fromMs: startMs, toMs: endMs, stop: false };
    into.set(driverId, [...(into.get(driverId) ?? []), row]);
  };
  for (const r of typed) add(r.id, r.driverId, operatingDayIn(r.startMs, settings.timeZone, settings.operatingDayStartHour), r.startMs, r.endMs);
  for (const t of embeddable) add(t.tripId, t.driverId as string, t.operatingDay, t.startMs as number, t.endMs as number);
}

export interface ObligationEnv extends RequiredDaysEnv {
  drivers: readonly { id: string; name: string }[];
  vehicles: readonly { id: string; plate: string }[];
  poolIds: ReadonlySet<string>;
  plans: ReadonlyMap<string, DriverMonthPlan>;
  shifts: readonly SimShift[];
  rides: readonly SimRide[];
  typedRides: NoteRidesReport;
  /** Per driver: the days he was planned a duty for and no duty was placed, with the capacity refusal. */
  missed: ReadonlyMap<string, readonly { date: string; reason: keyof typeof CAPACITY_CAUSE }[]>;
  /** The bound-car reviews of the run. */
  boundReviews: readonly { driverId: string; day: string; cause: BoundCarCause }[];
  /** Days on which two notes of one driver name different cars. */
  carConflicts: readonly { driverId: string; day: string; noteIds: readonly string[] }[];
}

function dayStatusCause(plan: DriverMonthPlan, days: readonly string[]): NoteObligationCause | null {
  for (const day of days) {
    const status = plan.days.find(d => d.date === day)?.status;
    const cause = status ? DAY_STATUS_CAUSE[status] : null;
    if (cause) return cause;
  }
  return null;
}

/** Why the driver has no duty on these days, from what the plan and the placement already recorded. */
function noDutyCause(env: ObligationEnv, driverId: string, days: readonly string[]): NoteObligationCause | null {
  const plan = env.plans.get(driverId);
  if (!env.poolIds.has(driverId) || !plan?.planned) {
    if (!plan?.notPlannedReason) return 'driver_not_planned';
    // "No open day" says nothing; the note's own days know why (e.g. no income in the range).
    const own = plan.notPlannedReason === 'no_eligible_day' ? dayStatusCause(plan, days) : null;
    return own ?? NOT_PLANNED_CAUSE[plan.notPlannedReason];
  }
  for (const day of days) {
    const status = plan.days.find(d => d.date === day)?.status;
    const cause = status ? DAY_STATUS_CAUSE[status] : null;
    if (cause) return cause;
    // The note's own car comes first: "no car free" would blame the fleet for what the note's car did.
    const bound = env.boundReviews.find(r => r.driverId === driverId && r.day === day);
    if (bound) return BOUND_CAR_CAUSE[bound.cause];
    const missedReason = env.missed.get(driverId)?.find(m => m.date === day)?.reason;
    const capacity = missedReason ? CAPACITY_CAUSE[missedReason] : null;
    if (capacity) return capacity;
  }
  return null;
}

const ridesOf = (env: ObligationEnv, driverId: string, days: ReadonlySet<string>): SimRide[] =>
  env.rides.filter(r => r.driver.id === driverId && r.status === 'completed' && r.startMs !== null && r.endMs !== null && days.has(dayOfShift(env, r.shiftId)));

const dayOfShift = (env: ObligationEnv, shiftId: string): string => env.shifts.find(s => s.id === shiftId)?.operatingDay ?? '';

/** One obligation per listed note, sorted. */
export function buildNoteObligations(env: ObligationEnv): NoteObligation[] {
  const out: NoteObligation[] = [];
  const byId = new Map(env.realTrips.map(t => [t.tripId, t] as const));
  const plateOf = new Map(env.vehicles.map(v => [v.id, v.plate] as const));
  const nameOf = new Map(env.drivers.map(d => [d.id, d.name] as const));
  for (const [driverId, list] of env.notes) {
    if (!nameOf.has(driverId)) continue;
    for (const note of list) {
      if (!isMustNote(note)) continue;
      const linked = linkedTripsOf(note, env.links, byId, driverId);
      const { days, at } = noteDaysIn(note, env.period, env.settings, linked);
      const driverName = nameOf.get(driverId) ?? '';
      if (days.length === 0) {
        const day = linked.length === 0 ? dayBeforePeriod(note, env.period, env.settings) : null;
        if (day !== null) out.push(beforePeriodLine({ driverId, driverName, note, days: [day], at, linked, plateOf }));
        continue;
      }
      out.push(obligationOf(env, { driverId, driverName, note, days, at, linked, plateOf }));
    }
  }
  return out.sort(compareObligations);
}

interface One {
  driverId: string;
  driverName: string;
  note: StructuredNote;
  days: string[];
  at: number | null;
  linked: readonly RealTrip[];
  plateOf: ReadonlyMap<string, string>;
}

/**
 * How a duty (first begin to last end, a break inside counts) stands to a note's window, on the minute the screen
 * prints: `whole` when it covers all of it, else `part` is what it covers (null when it only touches or misses it).
 */
function coverOf(duty: { startMs: number; endMs: number }, window: { startMs: number; endMs: number }): { whole: boolean; part: { startMs: number; endMs: number } | null } {
  const from = Math.max(wholeMinute(duty.startMs), wholeMinute(window.startMs));
  const to = Math.min(wholeMinute(duty.endMs), wholeMinute(window.endMs));
  const part = to > from ? { startMs: from, endMs: to } : null;
  return { whole: part !== null && from === wholeMinute(window.startMs) && to === wholeMinute(window.endMs), part };
}

/** The line of a note whose operating day is the one before the chosen days: nothing was planned for it. */
function beforePeriodLine(o: One): NoteObligation {
  const carId = (o.note as BindingNote).car_id ?? null;
  return {
    noteId: o.note.id, noteType: o.note.note_type, driverId: o.driverId, driverName: o.driverName, days: o.days,
    plate: carId ? o.plateOf.get(carId) ?? null : null,
    time: o.at !== null ? { startMs: o.at, endMs: o.at } : null, timeContradictory: false,
    outcome: 'missing', cause: 'before_first_day', duty: null, realRides: 0, realWindow: null,
  };
}

function obligationOf(env: ObligationEnv, o: One): NoteObligation {
  const { driverId, note, days } = o;
  const daySet = new Set(days);
  const carId = (note as BindingNote).car_id ?? null;
  const plate = carId ? o.plateOf.get(carId) ?? null : null;
  const contradictory = noteClockWindow(note)?.contradictory === true;
  const stop = contradictory ? null : stopOf(env.stops, driverId, note.id);
  const time = stop ? { startMs: stop.startMs, endMs: stop.endMs } : !contradictory && o.at !== null ? { startMs: o.at, endMs: o.at } : null;

  // Only what reaches the book counts (`bookRealTrips`): a declined order does not (point 8).
  const ownDay = env.realTrips.filter(t => t.driverId === driverId && daySet.has(t.operatingDay));
  const realOnes = [...new Map([...o.linked, ...ownDay].filter(t => t.status !== 'declined').map(t => [t.tripId, t] as const)).values()];
  const realIds = new Set(realOnes.map(t => t.tripId));
  const onlyDeclined = realIds.size === 0 && ownDay.length > 0;
  const typed = env.typedRides.rows.filter(r => r.ride.noteId === note.id);
  const shifts = env.shifts.filter(s => s.driver.id === driverId && daySet.has(s.operatingDay));
  const onCar = plate === null ? shifts : shifts.filter(s => s.vehicle.plate === plate);
  const chosen = onCar.length > 0 ? onCar : shifts;
  const conflict = env.carConflicts.some(c => c.driverId === driverId && daySet.has(c.day) && c.noteIds.includes(note.id));
  const carMissing = carId !== null && plate === null;
  const carMet = !conflict && !carMissing && (carId === null || onCar.length > 0);
  // One operating day only: the day whose shift holds the time, else the first day with a shift. Two parts of one duty stay joined.
  const holdsTime = (s: SimShift): boolean => time !== null && s.startMs <= time.startMs && time.endMs <= (s.plannedEndMs ?? s.endMs);
  const dutyDay = chosen.length === 0 ? null : (chosen.find(holdsTime) ?? [...chosen].sort((a, b) => (a.operatingDay < b.operatingDay ? -1 : a.operatingDay > b.operatingDay ? 1 : a.startMs - b.startMs))[0]).operatingDay;
  const dutyShifts = chosen.filter(s => s.operatingDay === dutyDay);
  const duty = chosen.length === 0 ? null : {
    plate: dutyShifts[0].vehicle.plate,
    startMs: Math.min(...dutyShifts.map(s => s.startMs)),
    endMs: Math.max(...dutyShifts.map(s => s.plannedEndMs ?? s.endMs)),
  };
  const held = stopsOfNote(env.stops, driverId, note.id);
  // The plan asks for the part inside the operating day; the line is judged on the whole time the note names, so
  // 03:00-06:00 covered from 04:00 is partly, never met.
  const asked = stop || contradictory ? null : windowOnDay(note, days, env.settings);
  const covers = asked && duty ? coverOf(duty, { startMs: asked.namedStartMs, endMs: asked.namedEndMs }) : null;
  const timeMet = covers ? covers.whole : time === null || (stop
    ? held.some(h => chosen.some(s => s.startMs <= h.startMs && h.endMs <= (s.plannedEndMs ?? s.endMs)))
    : ridesOf(env, driverId, daySet).some(r => (r.startMs as number) <= time.startMs && time.startMs <= (r.endMs as number)));
  const shape = conflict ? 'car_conflict' : carMissing ? 'car_not_in_run' : null;
  // Two drivers, one car, one time: another driver's shift on the note's plate holds the note's time.
  // Only the part the plan asked for: a shift of the night before says nothing about 04:00 to 06:00.
  const span = asked ?? time;
  const spanMet = asked && duty ? coverOf(duty, asked).whole : timeMet;
  const taken = duty !== null && plate !== null && span !== null && !spanMet
    && env.shifts.some(s => s.driver.id !== driverId && s.vehicle.plate === plate && s.startMs <= span.endMs && span.startMs <= (s.plannedEndMs ?? s.endMs));
  const partlyMet = covers !== null && !covers.whole && covers.part !== null && carMet;
  const cause = duty ? shape ?? (taken ? 'car_taken' : partlyMet ? 'time_partly_met' : null) : onlyDeclined ? 'only_declined' : noDutyCause(env, driverId, days) ?? shape;
  const { outcome, cause: finalCause } = obligationOutcome({
    realRides: realIds.size,
    typedRides: { total: typed.length, placed: typed.filter(r => r.placed).length },
    duty,
    carMet,
    timeMet,
    cause,
  });
  return {
    noteId: note.id,
    noteType: note.note_type,
    driverId,
    driverName: o.driverName,
    days,
    plate,
    time,
    timeContradictory: contradictory,
    outcome,
    cause: finalCause,
    duty: outcome === 'simulated' || outcome === 'partly' ? duty : null,
    realRides: realIds.size,
    // A stop by the note itself, not by `env.stops`: that leaves out a stop carrying typed rides, which the driver still stood.
    realWindow: days.length === 1 ? realWindowOf(env, note, driverId, daySet, hasStoppingShape(note)) : null,
    ...(finalCause === 'time_partly_met' && covers?.part ? { covered: covers.part } : {}),
  };
}

/** The operating days an instant pair touches: 03:00 to 06:00 touches the day before 04:00 and the day after. */
function daysTouched(env: ObligationEnv, window: { startMs: number; endMs: number }): string[] {
  const { timeZone, operatingDayStartHour } = env.settings;
  return [...new Set([window.startMs, window.endMs - 1].map(ms => operatingDayIn(ms, timeZone, operatingDayStartHour)))];
}

/** The driver's real trips as the time record gets them: cut to the chosen days; `realTripBlocks` itself leaves a declined order out. */
function bookTripsOf(env: ObligationEnv, driverId: string): RealTrip[] {
  const { firstDay, lastDay } = env.period;
  return env.realTrips.filter(t => t.driverId === driverId && t.operatingDay >= firstDay && t.operatingDay <= lastDay);
}

/**
 * The note's own window (its clock times, read as its stops are) against the blocks the time record counts
 * (`realTripBlocks`) on the note's operating day and on the days its window touches. A note dated the 28th at
 * 03:00 to 06:00 falls on the 27th by its clock, while a ride it links to stands on the 28th: the window is the one
 * instant pair the note names, whichever day it is filed under.
 */
function realWindowOf(
  env: ObligationEnv,
  note: StructuredNote,
  driverId: string,
  daySet: ReadonlySet<string>,
  stop: boolean,
): NoteObligation['realWindow'] {
  const windows = noteWindowsOf(note as BindingNote, env.settings).filter(w => w.endMs > w.startMs);
  const window = windows.find(w => daySet.has(w.day)) ?? (windows.length === 1 ? windows[0] : null);
  if (window === null) return null;
  const looked = new Set([...daySet, ...daysTouched(env, window)]);
  const trips = bookTripsOf(env, driverId);
  const dayOf = new Map(trips.map(t => [t.tripId, t.operatingDay] as const));
  const realBlocks = realTripBlocks(trips).blocks.filter(b => b.driverId === driverId && b.tripIds.some(id => looked.has(dayOf.get(id) ?? '')));
  const simulatedBlocks = env.shifts
    .filter(s => s.driver.id === driverId && looked.has(s.operatingDay))
    .map(s => ({ startMs: s.startMs, endMs: s.plannedEndMs ?? s.endMs }));
  const blocks = [...realBlocks.map(b => ({ startMs: b.startMs, endMs: b.endMs })), ...simulatedBlocks]
    .sort((a, b) => a.startMs - b.startMs);
  return {
    count: realBlocks.reduce((n, b) => n + b.tripIds.length, 0),
    blocks,
    stop,
    noteStartMs: window.startMs,
    noteEndMs: window.endMs,
  };
}
