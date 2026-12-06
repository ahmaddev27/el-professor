import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  berlinOffsetMs,
  berlinWallClockToInstant,
  SAVED_STUNDENNACHWEIS_SOURCE,
  shiftsFromSavedStundennachweise,
  type SavedStundennachweisRecord,
} from './tripAnalysisShifts';

const iso = (ms: number) => new Date(ms).toISOString();

function record(rows: unknown[], extra: Partial<SavedStundennachweisRecord> = {}): SavedStundennachweisRecord {
  return { id: 'sn1', driver_id: 'drv1', month: 8, year: 2026, rows_json: rows, ...extra };
}

describe('berlinOffsetMs', () => {
  it('is +02:00 in summer and +01:00 in winter', () => {
    expect(berlinOffsetMs(Date.parse('2026-08-03T10:00:00Z'))).toBe(2 * 3_600_000);
    expect(berlinOffsetMs(Date.parse('2026-01-05T10:00:00Z'))).toBe(3_600_000);
  });
});

describe('berlinWallClockToInstant', () => {
  it("reads a summer and a winter time with Berlin's own offset", () => {
    expect(iso(berlinWallClockToInstant(2026, 8, 3, 8, 0).ms)).toBe('2026-08-03T06:00:00.000Z');
    expect(iso(berlinWallClockToInstant(2026, 1, 5, 8, 0).ms)).toBe('2026-01-05T07:00:00.000Z');
  });

  it('reads 24:00 as midnight at the end of the day', () => {
    expect(iso(berlinWallClockToInstant(2026, 8, 3, 24, 0).ms)).toBe('2026-08-03T22:00:00.000Z');
  });

  it('reads a time the spring switch skips with the winter offset, and says so', () => {
    const got = berlinWallClockToInstant(2026, 3, 29, 2, 30);
    expect(iso(got.ms)).toBe('2026-03-29T01:30:00.000Z');
    expect(got.adjusted).toBe(true);
  });

  it('takes the earlier of the two readings the autumn switch allows, and says so', () => {
    const got = berlinWallClockToInstant(2026, 10, 25, 2, 30);
    expect(iso(got.ms)).toBe('2026-10-25T00:30:00.000Z');
    expect(got.adjusted).toBe(true);
  });

  it('is exact on either side of a switch', () => {
    expect(berlinWallClockToInstant(2026, 3, 29, 1, 59).adjusted).toBe(false);
    expect(iso(berlinWallClockToInstant(2026, 3, 29, 3, 0).ms)).toBe('2026-03-29T01:00:00.000Z');
    expect(iso(berlinWallClockToInstant(2026, 10, 25, 3, 0).ms)).toBe('2026-10-25T02:00:00.000Z');
  });
});

describe('shiftsFromSavedStundennachweise', () => {
  it("turns each von/bis pair into an absolute interval of the record's driver", () => {
    const { shifts, unreadable, dstAdjusted } = shiftsFromSavedStundennachweise([
      record([{ date_key: '2026-08-03', von1: '08:00', bis1: '12:00', von2: '13:00', bis2: '16:30', von3: '', bis3: '' }]),
    ]);
    expect(unreadable).toBe(0);
    expect(dstAdjusted).toBe(0);
    expect(shifts).toEqual([
      { id: 'sn1:2026-08-03:1', driver_id: 'drv1', start_ms: Date.parse('2026-08-03T06:00:00Z'), end_ms: Date.parse('2026-08-03T10:00:00Z'), source: SAVED_STUNDENNACHWEIS_SOURCE },
      { id: 'sn1:2026-08-03:2', driver_id: 'drv1', start_ms: Date.parse('2026-08-03T11:00:00Z'), end_ms: Date.parse('2026-08-03T14:30:00Z'), source: SAVED_STUNDENNACHWEIS_SOURCE },
    ]);
  });

  it('ends a pair whose bis is before its von on the next day', () => {
    const { shifts } = shiftsFromSavedStundennachweise([record([{ date_key: '2026-08-31', von1: '22:00', bis1: '02:15' }])]);
    expect(iso(shifts[0].start_ms)).toBe('2026-08-31T20:00:00.000Z');
    expect(iso(shifts[0].end_ms)).toBe('2026-09-01T00:15:00.000Z');
  });

  it('keeps the third pair', () => {
    const { shifts } = shiftsFromSavedStundennachweise([
      record([{ date_key: '2026-08-04', von1: '06:00', bis1: '07:00', von2: '08:00', bis2: '09:00', von3: '10:00', bis3: '11:00' }]),
    ]);
    expect(shifts.map(s => s.id)).toEqual(['sn1:2026-08-04:1', 'sn1:2026-08-04:2', 'sn1:2026-08-04:3']);
  });

  it("falls back to the day index in the record's month when a row has no date key", () => {
    const { shifts } = shiftsFromSavedStundennachweise([record([{ dayIndex: 7, von1: '09:00', bis1: '10:00' }])]);
    expect(shifts[0].id).toBe('sn1:2026-08-07:1');
    expect(iso(shifts[0].start_ms)).toBe('2026-08-07T07:00:00.000Z');
  });

  it('counts a half-filled or malformed pair as unreadable and skips it', () => {
    const { shifts, unreadable } = shiftsFromSavedStundennachweise([
      record([{ date_key: '2026-08-05', von1: '08:00', bis1: '', von2: 'acht', bis2: '09:00', von3: '10:00', bis3: '25:00' }]),
    ]);
    expect(shifts).toEqual([]);
    expect(unreadable).toBe(3);
  });

  it('skips a pair of zero minutes, as the Stundennachweis counts it', () => {
    const { shifts, unreadable } = shiftsFromSavedStundennachweise([record([{ date_key: '2026-08-05', von1: '08:00', bis1: '08:00' }])]);
    expect(shifts).toEqual([]);
    expect(unreadable).toBe(0);
  });

  it('counts the times that fell into a DST switch, and keeps the shift', () => {
    const { shifts, dstAdjusted } = shiftsFromSavedStundennachweise([
      record([{ date_key: '2026-10-25', von1: '01:00', bis1: '02:30' }], { month: 10 }),
    ]);
    expect(shifts).toHaveLength(1);
    expect(dstAdjusted).toBe(1);
    expect(iso(shifts[0].start_ms)).toBe('2026-10-24T23:00:00.000Z');
    expect(iso(shifts[0].end_ms)).toBe('2026-10-25T00:30:00.000Z');
  });

  it('reads nothing from a record without rows', () => {
    expect(shiftsFromSavedStundennachweise([record(null as unknown as unknown[])]).shifts).toEqual([]);
  });
});

describe('shiftsFromSavedStundennachweise: a placed Ausgleich is not duty (owner, 06.12.2026, D1)', () => {
  afterEach(() => vi.restoreAllMocks());
  const convert = (rows: unknown[], extra: Partial<SavedStundennachweisRecord> = {}) =>
    shiftsFromSavedStundennachweise([record(rows, extra)]);

  it('takes a before-pad off the first start, and the shift is the ride-based one again', () => {
    const plain = convert([{ date_key: '2026-08-03', von1: '08:00', bis1: '12:00', von2: '13:00', bis2: '16:30' }]);
    const padded = convert([{ date_key: '2026-08-03', von1: '07:00', bis1: '12:00', von2: '13:00', bis2: '16:30', ausgleich_min: 60, ausgleich_side: 'before' }]);
    expect(padded).toEqual(plain);
  });

  it('takes an after-pad off the end of the last pair with a bis, and leaves the earlier pairs alone', () => {
    const plain = convert([{ date_key: '2026-08-03', von1: '08:00', bis1: '12:00', von2: '13:00', bis2: '16:30', von3: '', bis3: '' }]);
    const padded = convert([{ date_key: '2026-08-03', von1: '08:00', bis1: '12:00', von2: '13:00', bis2: '17:15', von3: '', bis3: '', ausgleich_min: 45, ausgleich_side: 'after' }]);
    expect(padded).toEqual(plain);
    expect(iso(padded.shifts[1].end_ms)).toBe('2026-08-03T14:30:00.000Z');
  });

  it('trims a before-pad on a night shift on the absolute instants', () => {
    const plain = convert([{ date_key: '2026-08-31', von1: '22:00', bis1: '03:30' }]);
    const padded = convert([{ date_key: '2026-08-31', von1: '21:00', bis1: '03:30', ausgleich_min: 60, ausgleich_side: 'before' }]);
    expect(padded).toEqual(plain);
  });

  it('trims a before-pad across the spring switch by the minutes, not by the clock text', () => {
    // 03:00 summer time padded by an hour reads 01:00 winter time on the sheet.
    const plain = convert([{ date_key: '2026-03-29', von1: '03:00', bis1: '07:00' }], { month: 3 });
    const padded = convert([{ date_key: '2026-03-29', von1: '01:00', bis1: '07:00', ausgleich_min: 60, ausgleich_side: 'before' }], { month: 3 });
    expect(padded.shifts).toEqual(plain.shifts);
    expect(iso(padded.shifts[0].start_ms)).toBe('2026-03-29T01:00:00.000Z');
  });

  it('reads a sheet saved before the Ausgleich, or an unpadded day, exactly as before and warns about nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const rows = [
      { date_key: '2026-08-03', von1: '08:00', bis1: '12:00', von2: '13:00', bis2: '16:30', von3: '', bis3: '' },
      { date_key: '2026-08-31', von1: '22:00', bis1: '02:15' },
      { dayIndex: 7, von1: '09:00', bis1: '10:00' },
    ];
    const before = convert(rows);
    const unpadded = convert(rows.map(r => ({ ...r, ausgleich_min: 0, ausgleich_side: null })));
    expect(unpadded).toEqual(before);
    expect(before.shifts.map(s => [s.id, iso(s.start_ms), iso(s.end_ms)])).toEqual([
      ['sn1:2026-08-03:1', '2026-08-03T06:00:00.000Z', '2026-08-03T10:00:00.000Z'],
      ['sn1:2026-08-03:2', '2026-08-03T11:00:00.000Z', '2026-08-03T14:30:00.000Z'],
      ['sn1:2026-08-31:1', '2026-08-31T20:00:00.000Z', '2026-09-01T00:15:00.000Z'],
      ['sn1:2026-08-07:1', '2026-08-07T07:00:00.000Z', '2026-08-07T08:00:00.000Z'],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('never guesses a side: a pad without one, with an unknown one, or not in whole minutes is read untrimmed and warned once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const asSaved = { date_key: '2026-08-03', von1: '07:00', bis1: '12:00' };
    const untrimmed = convert([asSaved]).shifts;
    const { shifts } = convert([
      { ...asSaved, ausgleich_min: 60 },
      { ...asSaved, date_key: '2026-08-04', ausgleich_min: 60, ausgleich_side: 'middle' },
      { ...asSaved, date_key: '2026-08-05', ausgleich_min: '60', ausgleich_side: 'before' },
      { ...asSaved, date_key: '2026-08-06', ausgleich_min: 7.5, ausgleich_side: 'before' },
    ]);
    expect(shifts).toHaveLength(4);
    expect(shifts[0].start_ms).toBe(untrimmed[0].start_ms);
    expect(shifts.every(s => s.end_ms - s.start_ms === 5 * 3_600_000)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('4 Stundennachweis row(s)');
  });

  it('leaves a shift whole and warns when taking the pad off would leave nothing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { shifts } = convert([{ date_key: '2026-08-03', von1: '07:00', bis1: '08:00', ausgleich_min: 60, ausgleich_side: 'before' }]);
    expect(shifts).toHaveLength(1);
    expect(iso(shifts[0].start_ms)).toBe('2026-08-03T05:00:00.000Z');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
