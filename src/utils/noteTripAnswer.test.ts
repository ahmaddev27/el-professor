import { describe, expect, it } from 'vitest';
import { ourTripsAnswerNote, type NoteAnswerInput, type NoteAnswerNote } from './noteTripAnswer';
import { noteOwnDays, noteTripWindow, tripOperatingDay, type NoteTripListFields } from './noteTripWindow';
import type { TripExportMarks } from './tripExports';

const DRIVER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const NOTE_ID = 'note-1';

/** A note made at noon on 10.12.2026 in Berlin, car `XX-AB 100`, 13:00 to 15:00. */
const note = (patch: Partial<NoteAnswerNote> = {}): NoteAnswerNote => ({
  id: NOTE_ID, note_date: '2026-12-10T11:00:00+00:00', start_date: null, end_date: null,
  plate: 'XX-AB 100', startTime: '13:00:00', endTime: '15:00:00', ...patch,
});

let seq = 0;
const trip = (patch: Partial<NoteTripListFields> = {}): NoteTripListFields => ({
  id: `trip-${++seq}`, trip_date: '2026-12-10', start_time: '14:00:00', end_time: '14:20:00',
  car_identifier: 'XX-AB 100', route_start: 'Musterweg 1', route_end: 'Beispielstr. 2',
  original_driver_id: DRIVER, original_driver_name: 'Fahrer Eins',
  assigned_driver_id: DRIVER, assigned_driver_name: 'Fahrer Eins',
  is_canceled: false, is_simulated: false, assignment_planning_run_id: null, ...patch,
});

const input = (patch: Partial<NoteAnswerInput> = {}): NoteAnswerInput => ({
  note: note(), links: [], proposals: [], trips: [], marks: new Map(), ...patch,
});
const answers = (patch: Partial<NoteAnswerInput> = {}) => ourTripsAnswerNote(input(patch));

describe('ourTripsAnswerNote', () => {
  it('a live link of this note answers it, one of another note does not', () => {
    expect(answers({ links: [{ noteId: NOTE_ID }] })).toBe(true);
    expect(answers({ links: [{ noteId: 'note-2' }] })).toBe(false);
  });

  it('an offered proposal answers it, a withdrawn one does not', () => {
    expect(answers({ proposals: [{ trip_id: 'p-1' }] })).toBe(true);
    expect(answers({ proposals: [{ trip_id: 'p-1' }], marks: new Map([['p-1', 'withdrawn']]) as TripExportMarks })).toBe(false);
    expect(answers({ proposals: [{ trip_id: 'p-1' }], marks: new Map([['p-1', 'exported']]) as TripExportMarks })).toBe(true);
  });

  it('a trip of the note’s day, car and time answers it', () => {
    expect(answers({ trips: [trip()] })).toBe(true);
  });

  it('a fitting trip that cannot be ticked still answers it', () => {
    // Planned onto another driver: the dialog shows it disabled with the way back.
    expect(answers({ trips: [trip({ assigned_driver_id: OTHER, assigned_driver_name: 'Fahrer Zwei' })] })).toBe(true);
    // Simulated: not protectable, but it is here.
    expect(answers({ trips: [trip({ is_simulated: true })] })).toBe(true);
  });

  it('a cancelled trip does not count, nor one whose cancellation is not known', () => {
    expect(answers({ trips: [trip({ is_canceled: true })] })).toBe(false);
    expect(answers({ trips: [trip({ is_canceled: null })] })).toBe(false);
  });

  it('trips of the driver that do not fit the time or the plate do not answer it', () => {
    expect(answers({ trips: [trip({ start_time: '16:30:00' }), trip({ car_identifier: 'XX-CD 200' })] })).toBe(false);
    // The plate is compared normalized, as the filter does.
    expect(answers({ trips: [trip({ car_identifier: 'xx ab-100' })] })).toBe(true);
  });

  it('a withdrawn trip alone does not answer it', () => {
    const only = trip();
    expect(answers({ trips: [only], marks: new Map([[only.id, 'withdrawn']]) as TripExportMarks })).toBe(false);
  });

  it('no trips, no link and no proposal: not answered', () => {
    expect(answers()).toBe(false);
  });

  it('a note without time and plate is answered by any ride of its own day', () => {
    const bare = note({ plate: null, startTime: null, endTime: null });
    expect(answers({ note: bare, trips: [trip({ car_identifier: 'XX-CD 200', start_time: '05:10:00' })] })).toBe(true);
  });

  it('a note without a readable date is never answered by a trip', () => {
    expect(answers({ note: note({ note_date: 'kaputt' }), trips: [trip()] })).toBe(false);
  });

  describe('the note’s own days, not the list’s window', () => {
    for (const [label, patch] of [
      ['with a time', {}],
      ['without a time', { startTime: null, endTime: null }],
    ] as const) {
      it(`${label}: the same car and time the day before or after does not answer it`, () => {
        const n = note(patch);
        expect(answers({ note: n, trips: [trip({ trip_date: '2026-12-09' })] })).toBe(false);
        expect(answers({ note: n, trips: [trip({ trip_date: '2026-12-11' })] })).toBe(false);
        expect(answers({ note: n, trips: [trip({ trip_date: '2026-12-10' })] })).toBe(true);
      });
    }

    it('a ride at 01:30 answers the note of the evening before, not the one of its own calendar day', () => {
      const early = trip({ trip_date: '2026-12-11', start_time: '01:30:00' });
      const bare = { plate: null, startTime: null, endTime: null };
      expect(answers({ note: note({ ...bare, start_date: '2026-12-10' }), trips: [early] })).toBe(true);
      expect(answers({ note: note({ ...bare, start_date: '2026-12-11' }), trips: [early] })).toBe(false);
    });

    it('a note over several days is answered by a ride of any of them, not by one past its end', () => {
      const span = note({ start_date: '2026-12-08', end_date: '2026-12-10', startTime: null, endTime: null });
      expect(answers({ note: span, trips: [trip({ trip_date: '2026-12-08' })] })).toBe(true);
      expect(answers({ note: span, trips: [trip({ trip_date: '2026-12-09' })] })).toBe(true);
      expect(answers({ note: span, trips: [trip({ trip_date: '2026-12-11' })] })).toBe(false);
      expect(answers({ note: span, trips: [trip({ trip_date: '2026-12-07' })] })).toBe(false);
    });

    it('a note whose shift runs over midnight is answered by the night ride of its own operating day', () => {
      const night = note({ start_date: '2026-12-10', startTime: '22:00', endTime: '02:00' });
      // 01:00 on the 11th belongs to the operating day of the 10th.
      expect(answers({ note: night, trips: [trip({ trip_date: '2026-12-11', start_time: '01:00:00' })] })).toBe(true);
      expect(answers({ note: night, trips: [trip({ trip_date: '2026-12-10', start_time: '23:15:00' })] })).toBe(true);
      // 01:00 on the 10th belongs to the 9th: not this note's.
      expect(answers({ note: night, trips: [trip({ trip_date: '2026-12-10', start_time: '01:00:00' })] })).toBe(false);
    });

    it('a trip without a readable start time is not counted (its day is a guess)', () => {
      const bare = note({ plate: null, startTime: null, endTime: null });
      expect(answers({ note: bare, trips: [trip({ start_time: null })] })).toBe(false);
    });
  });
});

describe('noteOwnDays and noteTripWindow share one rule', () => {
  it('the window is the own days widened by one day on each side', () => {
    expect(noteOwnDays(note())).toEqual({ from: '2026-12-10', to: '2026-12-10' });
    expect(noteTripWindow(note())).toEqual({ from: '2026-12-09', to: '2026-12-11' });
    const span = note({ start_date: '2026-12-08', end_date: '2026-12-10' });
    expect(noteOwnDays(span)).toEqual({ from: '2026-12-08', to: '2026-12-10' });
    expect(noteTripWindow(span)).toEqual({ from: '2026-12-07', to: '2026-12-11' });
    // A note made at 03:30 in Berlin belongs to the day before.
    expect(noteOwnDays(note({ note_date: '2026-12-10T02:30:00+00:00' }))).toEqual({ from: '2026-12-09', to: '2026-12-09' });
    expect(noteOwnDays(note({ note_date: 'kaputt' }))).toBeNull();
  });

  it('a trip belongs to its date, or to the day before when it starts before 04:00', () => {
    expect(tripOperatingDay({ trip_date: '2026-12-10', start_time: '03:59:59' })).toBe('2026-12-09');
    expect(tripOperatingDay({ trip_date: '2026-12-10', start_time: '04:00:00' })).toBe('2026-12-10');
    expect(tripOperatingDay({ trip_date: '2026-12-10', start_time: null })).toBeNull();
    expect(tripOperatingDay({ trip_date: '2026-12-10', start_time: 'x' })).toBeNull();
  });
});
