import { effectOfNote, type ConstraintCertainty } from '../constraintDecisionLog';
import { noteExclusionIntervals } from '../driverNoteValidation';
import type { StructuredNote } from '../monatsplanungPhase3';
import { verificationOf, type NoteProvenance } from '../noteProvenance';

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
  return note.note_planning_behavior === 'exclude_from_plan'
    && !isRejectedNote(note)
    && effectOfNote(note).certainty === 'confirmed';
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
    if (note.note_planning_behavior !== 'exclude_from_plan') continue;
    if (!overlaps(note, startMs, endMs)) continue;
    if (blocksInSimulation(note)) {
      if (!out.blocking) out.blocking = note;
    } else {
      out.review.push(note);
    }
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
