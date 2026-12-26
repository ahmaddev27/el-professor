/**
 * Do the trips we already hold answer this note? The note's trip dialog asks
 * Reidey for newly exported trips only when they do not (owner, 26.12.2026:
 * "no load; look in our own trips first"). Pure, so the dialog and its hook
 * only call it.
 *
 * In doubt the answer is NO: one small question to Reidey costs about half a
 * second, a wrong "answered" hides a ride until the hourly run.
 */
import { offeredForLinking, type TripExportMarks } from './tripExports';
import {
  filterNoteTrips, noteFilterSeed, noteOwnDays, tripOperatingDay,
  type NoteTripListFields, type NoteWindowFields,
} from './noteTripWindow';

export interface NoteAnswerNote extends NoteWindowFields {
  id: string;
  /** The note's car, as the dialog pre-fills its plate filter. */
  plate: string | null;
  /** The note's own time window, as the dialog pre-fills its time filters. */
  startTime?: string | null;
  endTime?: string | null;
}

export interface NoteAnswerInput {
  note: NoteAnswerNote;
  /** The company's live links (any note). */
  links: readonly { noteId: string }[];
  /** The database's proposals for this note. */
  proposals: readonly { trip_id: string }[];
  /** The list the dialog loaded: the window's trips plus the linked ones. */
  trips: readonly NoteTripListFields[];
  marks: TripExportMarks;
}

/**
 * True when the note has a live link, when a proposal for it is offered, or
 * when at least one offered trip of the note's OWN days passes the filter the
 * note pre-fills (plate and time), before anybody changes it. The own days are
 * not the list's window, which is one day wider on each side: the filter knows
 * no date, so yesterday's ride with the same car would otherwise pass it. A
 * cancelled trip does not count; a trip that is here but cannot be ticked for
 * another reason (another note's, planned onto another driver) does.
 */
export function ourTripsAnswerNote({ note, links, proposals, trips, marks }: NoteAnswerInput): boolean {
  if (links.some(link => link.noteId === note.id)) return true;
  if (offeredForLinking(proposals, proposal => proposal.trip_id, marks).length > 0) return true;
  const days = noteOwnDays(note);
  if (!days) return false;
  const offered = offeredForLinking(trips, trip => trip.id, marks);
  return filterNoteTrips(offered, noteFilterSeed(note)).some(trip => {
    if (trip.is_canceled !== false) return false;
    const day = tripOperatingDay(trip);
    return day !== null && day >= days.from && day <= days.to;
  });
}
