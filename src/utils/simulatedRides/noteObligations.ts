/**
 * Notes that must be in the plan, and what became of each (owner, 26.12.2026).
 *
 * The shared contract of the brief `notes-in-simulated-book`: the engine
 * (`fullMonth.ts`) fills `FullMonthResult.noteObligations` with one
 * `NoteObligation` per listed note, and the result screen
 * (`NoteObligationsPanel`) draws them. Pure: types, the closed set of causes
 * with their German sentence and next step, the maps from the codes the engine
 * already records onto those causes, the outcome rule and the order.
 *
 * Listed: every note with `must_include_in_plan`, not rejected, whose driver is
 * one of the run's drivers and whose day lies in the chosen period.
 *
 * The day. A note with a live link to a trip in `result.realTrips` belongs to
 * that trip's operating day. Otherwise the binding days as for a vehicle
 * binding, except that a note with a contradictory time (`noteClockWindow`)
 * falls on its calendar date, not its instant: a note dated the 28th at 03:00
 * falls on operating day 27 by its clock, while its linked ride at 04:41 stands
 * on the 28th.
 *
 * Text. The German sentences are the engine's own (sheet H may print them);
 * the screen renders `engineText(t, text, key)` with the keys of
 * `noteObligationKeys`, so a German dictionary entry must be exactly the text
 * here. Written for a fleet manager: no codes, no engine words.
 */
import type { DayStatus, NotPlannedReason } from './driverMonthPlan';
import type { CapacityReason } from './fullMonth';
import { wholeMinute } from './time';

export type NoteObligationOutcome = 'simulated' | 'real_rides' | 'typed_rides' | 'partly' | 'missing';

/** Why a listed note is `partly` or `missing`. Closed: every member has a sentence and a next step. */
export type NoteObligationCause =
  | 'absent'
  | 'no_uber_activity'
  | 'no_income_in_range'
  | 'driver_inactive'
  | 'driver_not_planned'
  | 'driver_configuration'
  | 'no_open_day'
  | 'weekday_closed'
  | 'work_window'
  | 'hours_too_few'
  | 'driver_resting'
  | 'car_not_in_run'
  | 'car_out'
  | 'car_taken'
  | 'car_conflict'
  | 'no_car_free'
  | 'other_car'
  | 'time_not_met'
  | 'time_partly_met'
  | 'before_first_day'
  | 'typed_rides_not_placed'
  | 'no_ride_produced'
  | 'only_declined'
  | 'day_unreadable'
  | 'not_placed';

export interface NoteObligation {
  noteId: string;
  noteType: string;
  driverId: string;
  driverName: string;
  /** Operating days the note falls on, cut to the chosen period. */
  days: string[];
  /** The note's car: its plate, or null when it names none. */
  plate: string | null;
  /** The note's own time as read, null when it names none or it is contradictory. */
  time: { startMs: number; endMs: number } | null;
  timeContradictory: boolean;
  outcome: NoteObligationOutcome;
  /** Set for `partly` and `missing`, a stable code; the union is closed and every member has a text and a next step. */
  cause: NoteObligationCause | null;
  /**
   * Only with the cause `time_partly_met`: the part of the note's window the duty covers (`{from}` to `{to}` of its text),
   * on the minute the screen prints.
   */
  covered?: { startMs: number; endMs: number };
  /** `simulated`/`partly`: the duty. `real_rides`: how many real rides of his stand on the day. */
  duty: { plate: string; startMs: number; endMs: number } | null;
  realRides: number;
  /**
   * A note of one operating day that names a window by its own clock times, on a day of real rides of its driver
   * (27.12.2026, part 3): what the time record counts of that day, the blocks of `realTripBlocks` that hold a ride of
   * the note's operating day or of one its window touches, with the number of rides in them, whether the note is a
   * stop (kontrolle, accident, breakdown), and the note's window. No block means every ride of the day is cancelled
   * or has no usable times. Null for a note over several days, a note without a window or with a contradictory one.
   */
  realWindow: {
    count: number;
    blocks: { startMs: number; endMs: number }[];
    stop: boolean;
    noteStartMs: number;
    noteEndMs: number;
  } | null;
}

/** German, for sheet H and as the screen's fallback: what happened, and what the fleet manager can do. */
export const NOTE_OBLIGATION_CAUSE_TEXT: Record<NoteObligationCause, { text: string; nextStep: string }> = {
  absent: {
    text: 'Der Fahrer ist an diesem Tag laut einer anderen Notiz nicht im Einsatz.',
    nextStep: 'Die andere Notiz dieses Tages prüfen.',
  },
  no_uber_activity: {
    text: 'Uber meldet für diesen Tag keine Aktivität des Fahrers.',
    nextStep: 'Die Uber-Umsätze dieses Tages auf der Umsätze-Seite prüfen.',
  },
  no_income_in_range: {
    text: 'Der Fahrer hat in den gewählten Tagen keine Einnahmen, aus denen seine Stunden berechnet werden.',
    nextStep: 'Den Zeitraum erweitern oder die Umsätze des Fahrers prüfen.',
  },
  driver_inactive: {
    text: 'Der Fahrer ist inaktiv.',
    nextStep: 'Den Fahrer auf der Fahrer-Seite aktivieren.',
  },
  driver_not_planned: {
    text: 'Der Fahrer ist von der Planung ausgenommen.',
    nextStep: 'Auf der Fahrer-Seite die Planung für den Fahrer einschalten.',
  },
  driver_configuration: {
    text: 'Für den Fahrer fehlen die Angaben, aus denen seine Stunden berechnet werden.',
    nextStep: 'Arbeitszeitfenster, Gehaltsspanne und Stundenlohn auf der Fahrerseite prüfen.',
  },
  no_open_day: {
    text: 'Kein Tag des Zeitraums ist für den Fahrer offen.',
    nextStep: 'Arbeitstage und Arbeitszeitfenster des Fahrers auf der Fahrer-Seite prüfen.',
  },
  weekday_closed: {
    text: 'Dieser Wochentag ist für den Fahrer nicht als Arbeitstag eingestellt.',
    nextStep: 'Die Arbeitstage des Fahrers auf der Fahrer-Seite prüfen.',
  },
  work_window: {
    text: 'Das Arbeitszeitfenster des Fahrers lässt an diesem Tag keine Schicht zu.',
    nextStep: 'Das Arbeitszeitfenster des Fahrers auf der Fahrer-Seite prüfen.',
  },
  hours_too_few: {
    text: 'Die Stunden des Fahrers reichen nicht für alle Tage, und dieser Tag konnte nicht vorgezogen werden.',
    nextStep: 'Die Gehaltsspanne des Fahrers auf der Fahrer-Seite prüfen.',
  },
  driver_resting: {
    text: 'Die Ruhezeit nach der Schicht des Vortags lässt an diesem Tag keine passende Schicht zu.',
    nextStep: 'Die Uhrzeit der Notiz prüfen.',
  },
  car_not_in_run: {
    text: 'Das Fahrzeug der Notiz gehört nicht zu den Fahrzeugen, mit denen dieser Monat geplant wird.',
    nextStep: 'Das Fahrzeug auf der Fahrzeuge-Seite prüfen oder in der Notiz korrigieren.',
  },
  car_out: {
    text: 'Das Fahrzeug der Notiz ist an diesem Tag nicht einsatzbereit.',
    nextStep: 'TÜV und Verfügbarkeit des Fahrzeugs auf der Fahrzeuge-Seite prüfen.',
  },
  car_taken: {
    text: 'Das Fahrzeug der Notiz ist an diesem Tag schon mit anderen Schichten belegt.',
    nextStep: 'Die Uhrzeit oder das Fahrzeug der Notiz prüfen.',
  },
  car_conflict: {
    text: 'Zwei Notizen des Fahrers nennen für diesen Tag verschiedene Fahrzeuge.',
    nextStep: 'Eine der beiden Notizen korrigieren.',
  },
  no_car_free: {
    text: 'An diesem Tag war kein Fahrzeug für den Fahrer frei.',
    nextStep: 'Die Fahrzeuge und ihre Verfügbarkeit auf der Fahrzeuge-Seite prüfen.',
  },
  other_car: {
    text: 'Der Fahrer hat an diesem Tag eine Schicht, aber auf einem anderen Fahrzeug als dem der Notiz.',
    nextStep: 'Prüfen, ob das Fahrzeug der Notiz an diesem Tag frei ist.',
  },
  time_not_met: {
    text: 'Der Fahrer hat an diesem Tag eine Schicht, aber sie deckt die Uhrzeit der Notiz nicht ab.',
    nextStep: 'Die Uhrzeit der Notiz und das Arbeitszeitfenster des Fahrers prüfen.',
  },
  before_first_day: {
    text: 'Die Notiz beginnt vor 04:00 Uhr und gehört damit zum Betriebstag davor. Dieser Tag ist nicht ausgewählt.',
    nextStep: 'Den Tag davor mit auswählen. Am Monatsersten: den Vormonat erzeugen.',
  },
  time_partly_met: {
    text: 'Die Schicht deckt nur einen Teil der Uhrzeit der Notiz ab ({from} bis {to}).',
    nextStep: 'Stunden und Arbeitszeitfenster des Fahrers prüfen. Eine simulierte Schicht läuft nicht über 04:00 Uhr hinweg.',
  },
  typed_rides_not_placed: {
    text: 'Nicht alle Fahrten, die auf der Notiz eingetragen sind, stehen im Fahrtenbuch.',
    nextStep: 'Die Liste der nicht übernommenen Fahrten nennt den Grund je Fahrt.',
  },
  only_declined: {
    text: 'An diesem Tag stehen nur abgelehnte Aufträge. Sie kommen nicht ins Fahrtenbuch.',
    nextStep: 'Die gefahrenen Fahrten dieses Tages in Reidey exportieren.',
  },
  no_ride_produced: {
    text: 'Die Schicht dieses Tages ergab keine Fahrt.',
    nextStep: 'Die Fahrten erneut erzeugen.',
  },
  day_unreadable: {
    text: 'Dieser Tag konnte nicht berechnet werden.',
    nextStep: 'Die Fahrten erneut erzeugen. Bleibt es so, bitte den Support informieren.',
  },
  not_placed: {
    text: 'Für diesen Tag konnte keine Schicht geplant werden.',
    nextStep: 'Die Angaben des Fahrers und die Notiz prüfen.',
  },
};

/** The dictionary keys of a cause; the screen builds them, so the German entry must be the text above. */
export function noteObligationKeys(cause: NoteObligationCause): { messageKey: string; nextStepKey: string } {
  return {
    messageKey: `simrides.cal.obligation.cause.${cause}`,
    nextStepKey: `simrides.cal.obligation.next.${cause}`,
  };
}

/**
 * The codes the engine already records, each mapped onto a cause. Exhaustive
 * `Record`s, so a new code in any of the source unions fails the typecheck
 * until it is mapped. `null`: not a cause, the outcome rule decides
 * (`planned`, real trips on the day).
 */
export const DAY_STATUS_CAUSE: Record<DayStatus | 'driver_not_in_pool', NoteObligationCause | null> = {
  planned: null,
  real_trips: null,
  not_needed: 'hours_too_few',
  driver_not_planned: 'driver_not_planned',
  weekday_not_allowed: 'weekday_closed',
  absent: 'absent',
  window_too_short: 'work_window',
  no_uber_activity: 'no_uber_activity',
  no_range_income: 'no_income_in_range',
  clock_unreadable: 'day_unreadable',
  driver_not_in_pool: 'driver_not_planned',
};

export const NOT_PLANNED_CAUSE: Record<NotPlannedReason, NoteObligationCause> = {
  inactive: 'driver_inactive',
  planning_disabled: 'driver_not_planned',
  configuration_required: 'driver_configuration',
  no_eligible_day: 'no_open_day',
};

export const CAPACITY_CAUSE: Record<CapacityReason, NoteObligationCause | null> = {
  no_vehicle_in_fleet: 'no_car_free',
  no_driver_in_pool: 'driver_not_planned',
  operating_day_has_no_start_instant: 'day_unreadable',
  no_vehicle_free: 'no_car_free',
  driver_blocked_by_note: 'absent',
  driver_weekday_not_allowed: 'weekday_closed',
  driver_resting: 'driver_resting',
  driver_not_needed: 'hours_too_few',
  driver_window_too_short: 'work_window',
  driver_window_unreadable: 'work_window',
  driver_no_uber_activity: 'no_uber_activity',
  driver_no_range_income: 'no_income_in_range',
  driver_has_real_trips: null,
  driver_configuration_required: 'driver_configuration',
  real_trip_bridge_incomplete: 'no_ride_produced',
  shift_produced_no_ride: 'no_ride_produced',
  vehicle_tuev_expired: 'car_out',
  vehicle_unavailable: 'car_out',
};

/** Why the note's bound car was not free (`boundCarCause` in fullMonth.ts returns exactly these). */
export type BoundCarCause = 'not_usable_today' | 'unavailable' | 'busy' | 'shift_cap_reached';

export const BOUND_CAR_CAUSE: Record<BoundCarCause, NoteObligationCause> = {
  not_usable_today: 'car_out',
  unavailable: 'car_out',
  busy: 'car_taken',
  shift_cap_reached: 'car_taken',
};

/** What the engine knows about one listed note, gathered over its days. */
export interface ObligationFacts {
  /** Real rides of this driver on one of the note's days, the note's linked trip included. */
  realRides: number;
  /** Rides typed on this note in this run: how many, and how many were placed. */
  typedRides: { total: number; placed: number };
  /** His duty on one of the days, on the note's car when one was found there, else the first. */
  duty: { plate: string; startMs: number; endMs: number } | null;
  /** The duty is on the note's car, or the note names none. */
  carMet: boolean;
  /** A ride runs over the note's instant, or the duty holds the stop ride-free; true when the note names no usable time. */
  timeMet: boolean;
  /** What the engine recorded (mapped through the tables above): why no duty held the note, or why the duty missed its car or time. */
  cause: NoteObligationCause | null;
}

/** The rule of the contract, in its order: real rides, typed rides, the duty, else missing. */
export function obligationOutcome(f: ObligationFacts): { outcome: NoteObligationOutcome; cause: NoteObligationCause | null } {
  if (f.realRides > 0) return { outcome: 'real_rides', cause: null };
  if (f.typedRides.total > 0) {
    if (f.typedRides.placed === f.typedRides.total) return { outcome: 'typed_rides', cause: null };
    return { outcome: f.typedRides.placed > 0 ? 'partly' : 'missing', cause: 'typed_rides_not_placed' };
  }
  if (f.duty) {
    if (f.carMet && f.timeMet) return { outcome: 'simulated', cause: null };
    return { outcome: 'partly', cause: f.cause ?? (f.carMet ? 'time_not_met' : 'other_car') };
  }
  return { outcome: 'missing', cause: f.cause ?? 'not_placed' };
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorted by day, driver name, note id (code-point order, so the same in every browser). */
export function compareObligations(a: NoteObligation, b: NoteObligation): number {
  return compareText(a.days[0] ?? '', b.days[0] ?? '')
    || compareText(a.driverName, b.driverName)
    || compareText(a.noteId, b.noteId);
}

type RealWindow = NonNullable<NoteObligation['realWindow']>;

/**
 * Whether the time record's blocks hold the note's window, on the minute the screen prints. A note that is no stop
 * needs ONE block that holds all of it. A stop sits in a gap of a real day on purpose, so it needs only a block
 * that begins at or before it and a block that ends at or after it; rides on one side or only inside leave it open.
 */
export function realWindowCovered(w: RealWindow): boolean {
  const from = wholeMinute(w.noteStartMs);
  const to = wholeMinute(w.noteEndMs);
  if (w.blocks.length === 0) return false;
  if (!w.stop) return w.blocks.some(b => b.startMs <= from && to <= b.endMs);
  // For a control/accident window, a real ride inside the window is evidence
  // that the driver's car was present there. It must not be reported as a gap.
  if (w.blocks.some(b => b.startMs < to && b.endMs > from)) return true;
  return Math.min(...w.blocks.map(b => b.startMs)) <= from && Math.max(...w.blocks.map(b => b.endMs)) >= to;
}

/**
 * A note that names a window on a day of real rides which the blocks of the time record do not cover (27.12.2026,
 * part 3): nothing is simulated on that day, so the line says why instead of reading as "ignored". A note without a
 * window never does (`realWindow` null).
 */
export function realRidesMissWindow(o: NoteObligation): boolean {
  return o.outcome === 'real_rides' && o.realWindow !== null && !realWindowCovered(o.realWindow);
}

/** Something for the fleet manager to do: shown first, open. */
export function obligationNeedsAction(o: NoteObligation): boolean {
  return o.outcome === 'missing' || o.outcome === 'partly' || o.timeContradictory || realRidesMissWindow(o);
}
