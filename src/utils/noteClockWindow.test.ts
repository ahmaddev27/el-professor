import { describe, expect, it } from 'vitest';
import { MAX_OVERNIGHT_MINUTES, clockMinute, noteClockWindow } from './noteClockWindow';

const oneDay = { start_date: '2026-11-28', end_date: null, note_date: null, is_full_day: false };

describe('noteClockWindow', () => {
  it('reads a window inside one day', () => {
    expect(noteClockWindow({ ...oneDay, start_time: '13:40', end_time: '13:50:00' })).toEqual({
      start: '13:40', end: '13:50', startMinute: 820, endMinute: 830, endsNextDay: false, minutes: 10, contradictory: false,
    });
  });

  it('reads equal times as one moment, not a day across midnight', () => {
    const w = noteClockWindow({ ...oneDay, start_time: '05:11', end_time: '05:11' });
    expect(w).toMatchObject({ minutes: 0, endsNextDay: false, contradictory: false });
  });

  it('reads a short window across midnight as such', () => {
    const w = noteClockWindow({ ...oneDay, start_time: '22:00', end_time: '03:00' });
    expect(w).toMatchObject({ endsNextDay: true, minutes: 300, contradictory: false });
  });

  it('calls a reversed single-date pair longer than 12 hours contradictory (the owner case 06:00 to 03:00)', () => {
    const w = noteClockWindow({ ...oneDay, start_time: '06:00', end_time: '03:00' });
    expect(w).toMatchObject({ start: '06:00', end: '03:00', endsNextDay: true, minutes: 21 * 60, contradictory: true });
  });

  it('keeps exactly 12 hours across midnight readable', () => {
    const w = noteClockWindow({ ...oneDay, start_time: '15:00', end_time: '03:00' });
    expect(w).toMatchObject({ minutes: MAX_OVERNIGHT_MINUTES, contradictory: false });
    expect(noteClockWindow({ ...oneDay, start_time: '14:59', end_time: '03:00' })?.contradictory).toBe(true);
  });

  it('treats an end date equal to the start date, and a note dated only by note_date, as one date', () => {
    expect(noteClockWindow({ ...oneDay, end_date: '2026-11-28', start_time: '06:00', end_time: '03:00' })?.contradictory).toBe(true);
    expect(noteClockWindow({ start_date: null, end_date: null, note_date: '2026-11-28T00:00:00Z', start_time: '06:00', end_time: '03:00' })?.contradictory).toBe(true);
  });

  it('never calls a range note contradictory', () => {
    const w = noteClockWindow({ start_date: '2026-11-28', end_date: '2026-11-30', start_time: '06:00', end_time: '03:00' });
    expect(w).toMatchObject({ endsNextDay: true, minutes: 21 * 60, contradictory: false });
  });

  it('has no window without two readable times or on a whole-day note', () => {
    expect(noteClockWindow({ ...oneDay, start_time: '06:00', end_time: null })).toBeNull();
    expect(noteClockWindow({ ...oneDay, start_time: '24:00', end_time: '03:00' })).toBeNull();
    expect(noteClockWindow({ ...oneDay, start_time: '06:60', end_time: '03:00' })).toBeNull();
    expect(noteClockWindow({ ...oneDay, is_full_day: true, start_time: '06:00', end_time: '07:00' })).toBeNull();
  });

  it('reads H:MM and HH:MM:SS, and nothing else', () => {
    expect(clockMinute('5:11')).toBe(311);
    expect(clockMinute('05:11:59')).toBe(311);
    expect(clockMinute('05:11 Uhr')).toBeNull();
    expect(clockMinute('')).toBeNull();
    expect(clockMinute(undefined)).toBeNull();
  });
});
