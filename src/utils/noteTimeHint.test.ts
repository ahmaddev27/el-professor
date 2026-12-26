import { describe, expect, it } from 'vitest';
import { noteTimeHint } from './noteTimeHint';

/** The hint under the note form's two time fields: how an end before the start is read. Never a refusal. */

const base = { start_date: '2026-11-28', end_date: '2026-11-28', note_date: '2026-11-28T08:00', is_full_day: false };

describe('noteTimeHint', () => {
  it('an end before the start ends the next day, with both dates and the length', () => {
    expect(noteTimeHint({ ...base, start_time: '22:00', end_time: '03:00' }))
      .toEqual({ contradictory: false, from: '28.11. 22:00', to: '29.11. 03:00', hours: '5' });
  });

  it('06:00 to 03:00 on one date is contradictory and 21 hours long', () => {
    expect(noteTimeHint({ ...base, start_time: '06:00', end_time: '03:00' }))
      .toEqual({ contradictory: true, from: '28.11. 06:00', to: '29.11. 03:00', hours: '21' });
  });

  it('equal times are one moment: no hint', () => {
    expect(noteTimeHint({ ...base, start_time: '13:40', end_time: '13:40' })).toBeNull();
  });

  it('an end after the start, a whole day and a missing time give no hint', () => {
    expect(noteTimeHint({ ...base, start_time: '08:00', end_time: '09:00' })).toBeNull();
    expect(noteTimeHint({ ...base, is_full_day: true, start_time: '06:00', end_time: '03:00' })).toBeNull();
    expect(noteTimeHint({ ...base, start_time: '06:00', end_time: '' })).toBeNull();
  });

  it('a date range is never contradictory', () => {
    const hint = noteTimeHint({ ...base, end_date: '2026-11-30', start_time: '06:00', end_time: '03:00' });
    expect(hint?.contradictory).toBe(false);
  });

  it('carries the month over and shows a half hour with a comma', () => {
    expect(noteTimeHint({ ...base, start_date: '2026-11-30', end_date: '2026-11-30', start_time: '23:00', end_time: '03:30' }))
      .toEqual({ contradictory: false, from: '30.11. 23:00', to: '01.12. 03:30', hours: '4,5' });
  });
});
