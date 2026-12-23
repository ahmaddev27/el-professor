import { describe, expect, it } from 'vitest';
import { NOTE_TYPES } from './noteRules';
import { NOTE_TYPE_LABEL_KEYS, noteTypeLabelKey, protectingNoteTypeKeys } from './noteTypeLabelKeys';
import { de } from '../i18n/de';
import {
  checkRemovalReason, driverTripsOrExpression, filterNoteTrips, linkCountsByNote, newLinkRows, noteFilterSeed,
  noteTripWindow, normalizePlate, operatingDayOf, platesOf, preselectedPlate, rejectedNoteStillProtects, toTimeInput,
  tripRowState,
  type NoteTripListFields,
} from './noteTripWindow';

const DRIVER = '11111111-1111-4111-8111-111111111111';

const trip = (over: Partial<NoteTripListFields> = {}): NoteTripListFields => ({
  id: 't1', trip_date: '2026-12-01', start_time: '10:00:00', end_time: '10:30:00', car_identifier: 'B-XX 1234',
  route_start: null, route_end: null, assignment_planning_run_id: null,
  original_driver_id: DRIVER, original_driver_name: 'A', assigned_driver_id: DRIVER, assigned_driver_name: 'A',
  is_canceled: false, is_simulated: false, ...over,
});

describe('noteTripWindow', () => {
  it('uses start..end widened by one day on each side', () => {
    expect(noteTripWindow({ note_date: '2026-12-05', start_date: '2026-12-02', end_date: '2026-12-04' }))
      .toEqual({ from: '2026-12-01', to: '2026-12-05' });
  });
  it('falls back to the operating day of note_date: before 04:00 it is the day before', () => {
    expect(noteTripWindow({ note_date: '2026-12-05T03:59:00' })).toEqual({ from: '2026-12-03', to: '2026-12-05' });
    expect(noteTripWindow({ note_date: '2026-12-05T04:00:00' })).toEqual({ from: '2026-12-04', to: '2026-12-06' });
    expect(operatingDayOf('2026-12-05')).toBe('2026-12-05');
  });
  it('reads a stored moment with an offset on the Berlin clock, in winter and in summer', () => {
    // PostgREST's shape for a timestamptz: 03:30 UTC is 04:30 in Berlin (CET), the same day.
    expect(operatingDayOf('2026-12-05T03:30:00+00:00')).toBe('2026-12-05');
    expect(operatingDayOf('2026-12-05T02:59:00Z')).toBe('2026-12-04');
    // CEST: 02:30 UTC is 04:30 in Berlin; 01:59 UTC is 03:59.
    expect(operatingDayOf('2026-07-05T02:30:00+00:00')).toBe('2026-07-05');
    expect(operatingDayOf('2026-07-05T01:59:00+00')).toBe('2026-07-04');
    // Midnight in Berlin is the evening before in UTC; the operating day is still the day before.
    expect(operatingDayOf('2026-12-04T23:30:00+00:00')).toBe('2026-12-04');
  });
  it('control: the same instants read off the text as written would move to the wrong day', () => {
    expect(operatingDayOf('2026-12-05T03:30:00')).toBe('2026-12-04');
    expect(operatingDayOf('2026-07-05T02:30:00')).toBe('2026-07-04');
  });
  it('crosses month and year ends', () => {
    expect(noteTripWindow({ note_date: '2026-12-31' })).toEqual({ from: '2026-12-30', to: '2027-01-01' });
  });
  it('an end before the start is a one-day note; an unreadable date is no window', () => {
    expect(noteTripWindow({ note_date: 'x', start_date: '2026-12-05', end_date: '2026-12-01' }))
      .toEqual({ from: '2026-12-04', to: '2026-12-06' });
    expect(noteTripWindow({ note_date: 'garbage' })).toBeNull();
  });
});

describe('filters', () => {
  const trips = [trip({ id: 'a', start_time: '08:00:00' }), trip({ id: 'b', car_identifier: 'K-YY 9', start_time: '22:15:00' }),
    trip({ id: 'c', start_time: null })];
  it('plate: punctuation and case do not matter', () => {
    expect(normalizePlate('b-xx 1234')).toBe('BXX1234');
    expect(filterNoteTrips(trips, { plate: 'B XX-1234', timeFrom: '', timeTo: '' }).map(x => x.id)).toEqual(['a', 'c']);
  });
  it('time: inclusive bounds; a trip without a time never matches a time filter', () => {
    expect(filterNoteTrips(trips, { plate: '', timeFrom: '08:00', timeTo: '22:15' }).map(x => x.id)).toEqual(['a', 'b']);
    expect(filterNoteTrips(trips, { plate: '', timeFrom: '', timeTo: '' })).toHaveLength(3);
  });
  describe('time window', () => {
    const at = (t: string | null, i: number) => trip({ id: `x${i}`, start_time: t });
    const times = ['21:27:00', '08:41:00', '06:00:00', '01:30:00', '03:00:00', '04:00:00', '05:59:00', null];
    const all = times.map(at);
    const ids = (from: string, to: string) =>
      filterNoteTrips(all, { plate: '', timeFrom: from, timeTo: to }).map(x => x.start_time);
    it('a window across midnight (from after to) matches from-or-later and to-or-earlier, inclusive', () => {
      expect(ids('06:00', '03:00')).toEqual(['21:27:00', '08:41:00', '06:00:00', '01:30:00', '03:00:00']);
    });
    it('a same-day window is unchanged', () => {
      expect(ids('06:00', '09:00')).toEqual(['08:41:00', '06:00:00']);
    });
    it('one bound only is unchanged', () => {
      expect(ids('06:00', '')).toEqual(['21:27:00', '08:41:00', '06:00:00']);
      expect(ids('', '03:00')).toEqual(['01:30:00', '03:00:00']);
    });
    it('both empty keeps a trip without a time; from equal to matches only that minute', () => {
      expect(ids('', '')).toHaveLength(8);
      expect(ids('06:00', '06:00')).toEqual(['06:00:00']);
    });
  });
  it('the plate chooser lists each plate once and preselects the note car', () => {
    expect(platesOf(trips)).toEqual(['B-XX 1234', 'K-YY 9']);
    expect(preselectedPlate('k-yy9', ['B-XX 1234', 'K-YY 9'])).toBe('K-YY 9');
    expect(preselectedPlate('Z-1', ['B-XX 1234'])).toBe('');
    expect(preselectedPlate(null, ['B-XX 1234'])).toBe('');
  });
});

describe('driverTripsOrExpression', () => {
  it('matches original or assigned id, and unknown-original trips by name', () => {
    expect(driverTripsOrExpression(DRIVER, 'Max "M" Muster')).toBe(
      `original_driver_id.eq.${DRIVER},assigned_driver_id.eq.${DRIVER},`
      + 'and(original_driver_id.is.null,original_driver_name.eq."Max \\"M\\" Muster")');
  });
  it('refuses an id that is not a UUID: it goes into the query text', () => {
    expect(() => driverTripsOrExpression('x),or(id.neq.0', null)).toThrow();
  });
});

describe('tripRowState', () => {
  const ctx = (links: { noteId: string }[] = []) => ({ noteDriverId: DRIVER, noteId: 'n1', links });
  it('a plain trip is selectable without warnings', () => {
    expect(tripRowState(trip(), ctx())).toMatchObject({ selectable: true, problem: null, warnings: [] });
  });
  it('a reassigned trip is disabled with the reason', () => {
    expect(tripRowState(trip({ assigned_driver_id: 'other' }), ctx()))
      .toMatchObject({ selectable: false, problem: 'trip_already_reassigned' });
  });
  it('a trip with no original driver can be ticked, with a warning', () => {
    const state = tripRowState(trip({ original_driver_id: null, assigned_driver_id: null }), ctx());
    expect(state.selectable).toBe(true);
    expect(state.warnings).toEqual(['no_original_driver']);
  });
  it('a trip of another driver can be ticked, with a warning', () => {
    const state = tripRowState(trip({ original_driver_id: 'o', assigned_driver_id: 'o' }), ctx());
    expect(state).toMatchObject({ selectable: true, warnings: ['other_driver'] });
  });
  it('a trip already linked by this note is ticked and not selectable; by another note it stays selectable', () => {
    expect(tripRowState(trip(), ctx([{ noteId: 'n1' }]))).toMatchObject({ linked: true, selectable: false });
    expect(tripRowState(trip(), ctx([{ noteId: 'n2' }]))).toMatchObject({ linkedByOtherNote: true, selectable: true });
  });
});

describe('removal reason and new links', () => {
  it('needs 1..500 characters after trimming', () => {
    expect(checkRemovalReason('   ')).toEqual({ ok: false, key: 'noteTrips.removal.reasonEmpty' });
    expect(checkRemovalReason(' ok ')).toEqual({ ok: true, reason: 'ok' });
    expect(checkRemovalReason('x'.repeat(500)).ok).toBe(true);
    expect(checkRemovalReason('x'.repeat(501))).toEqual({ ok: false, key: 'noteTrips.removal.reasonTooLong' });
  });
  it('one row per distinct ticked trip, carrying the company, note and account', () => {
    expect(newLinkRows('c', 'n', 'u', ['t1', 't2', 't1'])).toEqual([
      { company_id: 'c', note_id: 'n', trip_id: 't1', created_by: 'u' },
      { company_id: 'c', note_id: 'n', trip_id: 't2', created_by: 'u' },
    ]);
  });
  it('counts per note; a rejected note with links still protects', () => {
    expect([...linkCountsByNote([{ noteId: 'a' }, { noteId: 'a' }, { noteId: 'b' }])]).toEqual([['a', 2], ['b', 1]]);
    expect(rejectedNoteStillProtects('rejected', 1)).toBe(true);
    expect(rejectedNoteStillProtects('rejected', 0)).toBe(false);
    expect(rejectedNoteStillProtects('approved', 3)).toBe(false);
  });
});

describe('note type labels', () => {
  it('cover every note type noteRules lists, each key in the German dictionary', () => {
    for (const type of NOTE_TYPES) {
      const key = noteTypeLabelKey(type);
      expect(key, type).not.toBeNull();
      expect((de as Record<string, string>)[key as string], type).toBeTruthy();
    }
    expect(Object.keys(NOTE_TYPE_LABEL_KEYS).sort()).toEqual([...NOTE_TYPES].sort());
  });
  it('an unknown type has no label, and duplicates collapse', () => {
    expect(noteTypeLabelKey('nope')).toBeNull();
    expect(noteTypeLabelKey('constructor')).toBeNull();
    expect(protectingNoteTypeKeys([{ noteType: 'accident' }, { noteType: 'accident' }, { noteType: 'nope' }]))
      .toEqual([NOTE_TYPE_LABEL_KEYS.accident]);
  });
});

describe('tripRowState: how the link was made', () => {
  const trip = { id: 't1', original_driver_id: 'd1', assigned_driver_id: 'd1', is_canceled: false } as never;
  it('marks a live link of this note made from the order time as automatic', () => {
    const s = tripRowState(trip, { noteDriverId: 'd1', noteId: 'n1', links: [{ noteId: 'n1', linkMethod: 'automatic_reidey' }] });
    expect(s.linked).toBe(true);
    expect(s.automatic).toBe(true);
  });
  it('does not mark a manual link, an unknown method or another note\'s automatic link', () => {
    for (const links of [
      [{ noteId: 'n1', linkMethod: 'manual' }],
      [{ noteId: 'n1' }],
      [{ noteId: 'n2', linkMethod: 'automatic_reidey' }],
    ]) {
      expect(tripRowState(trip, { noteDriverId: 'd1', noteId: 'n1', links }).automatic).toBe(false);
    }
  });
});

describe('noteFilterSeed / toTimeInput: the dialog opens on the note\'s own window', () => {
  it('normalizes HH:MM:SS and HH:MM, and refuses anything else', () => {
    expect(toTimeInput('05:00:00')).toBe('05:00');
    expect(toTimeInput('05:30')).toBe('05:30');
    expect(toTimeInput(null)).toBe('');
    expect(toTimeInput('')).toBe('');
    expect(toTimeInput('nonsense')).toBe('');
  });
  it('seeds the plate (normalized) and the time range from the note, so an empty trips table still preselects', () => {
    expect(noteFilterSeed({ plate: 'SG YA 15', startTime: '05:00:00', endTime: '06:00:00' }))
      .toEqual({ plate: 'SGYA15', timeFrom: '05:00', timeTo: '06:00' });
  });
  it('is empty for a note with no plate or times, and for no note at all', () => {
    expect(noteFilterSeed({ plate: null })).toEqual({ plate: '', timeFrom: '', timeTo: '' });
    expect(noteFilterSeed(null)).toEqual({ plate: '', timeFrom: '', timeTo: '' });
  });
  it('the seeded plate matches the chooser option value (normalizePlate), so the select shows it', () => {
    const seed = noteFilterSeed({ plate: 'SG YA 15', startTime: null, endTime: null });
    expect(seed.plate).toBe(normalizePlate('SG YA 15'));
  });
});
