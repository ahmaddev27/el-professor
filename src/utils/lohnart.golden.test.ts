/**
 * Golden-master tests for computeLohnartSeconds — the live premium calculation
 * in the historical Arbeitsstunden pipeline.
 *
 * These record CURRENT behaviour. Several findings say this function is wrong
 * (FINDINGS.md H16/H17: night hours receive a surcharge but no base wage;
 * H19: Sunday and holiday premiums cumulate; H20: the night window boundary
 * disagrees with the monthly pipeline). None of that is asserted as correct
 * here. The point is that when Phase 3 corrects it against §3b EStG, every
 * changed number surfaces as a failing snapshot to be reviewed on purpose.
 *
 * The shift shapes below are the ones the findings say matter: crossing
 * midnight, running Sunday into Monday, falling on a holiday that is also a
 * Sunday, and sitting entirely inside the night window.
 */
import { describe, it, expect } from 'vitest';
import { computeLohnartSeconds, getGermanNationalHolidays } from './historicalWorkingHoursCleanEngine';

/** Local-time constructor, matching how the engine reads dates. */
const at = (y: number, m: number, d: number, hh: number, mm = 0) =>
  new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

const hours = (sec: number) => Math.round((sec / 3600) * 100) / 100;

/** Render a result in hours so a diff is readable by a human reviewer. */
const asHours = (r: ReturnType<typeof computeLohnartSeconds>) => ({
  base: hours(r.baseSec),
  night25: hours(r.night25Sec),
  night40: hours(r.night40Sec),
  sunday: hours(r.sundaySec),
  holiday: hours(r.holidaySec),
  holiday150: hours(r.holiday150Sec),
  total: hours(r.totalSec),
});

const NO_HOLIDAYS = new Set<string>();

describe('computeLohnartSeconds — degenerate input', () => {
  it('returns all zeros when the shift ends before it starts', () => {
    const r = computeLohnartSeconds(at(2026, 3, 10, 12), at(2026, 3, 10, 8), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 0, night25: 0, night40: 0, sunday: 0, holiday: 0, holiday150: 0, total: 0 });
  });

  it('returns all zeros for a zero-length shift', () => {
    const r = computeLohnartSeconds(at(2026, 3, 10, 8), at(2026, 3, 10, 8), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 0, night25: 0, night40: 0, sunday: 0, holiday: 0, holiday150: 0, total: 0 });
  });
});

describe('computeLohnartSeconds — a plain weekday shift', () => {
  it('classifies 08:00–16:00 on a Tuesday', () => {
    // 10 March 2026 is a Tuesday.
    const r = computeLohnartSeconds(at(2026, 3, 10, 8), at(2026, 3, 10, 16), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 8,
        "holiday": 0,
        "holiday150": 0,
        "night25": 0,
        "night40": 0,
        "sunday": 0,
        "total": 8,
      }
    `);
  });

  it('classifies an evening shift running into the night window', () => {
    const r = computeLohnartSeconds(at(2026, 3, 10, 18), at(2026, 3, 10, 23, 30), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 2,
        "holiday": 0,
        "holiday150": 0,
        "night25": 3.5,
        "night40": 0,
        "sunday": 0,
        "total": 5.5,
      }
    `);
  });
});

describe('computeLohnartSeconds — crossing midnight', () => {
  it('splits a Tuesday 22:00 -> Wednesday 06:00 shift', () => {
    const r = computeLohnartSeconds(at(2026, 3, 10, 22), at(2026, 3, 11, 6), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 0,
        "holiday": 0,
        "holiday150": 0,
        "night25": 4,
        "night40": 4,
        "sunday": 0,
        "total": 8,
      }
    `);
  });

  it('handles a pure night shift entirely inside 00:00–04:00', () => {
    // Moved 09.12.2026 (owner, § 3b Abs. 3 Nr. 1): the block begins at 00:00, not
    // before 0 Uhr, so its four hours are 25 %, not 40 % (night40 4 -> 0, night25 0 -> 4).
    const r = computeLohnartSeconds(at(2026, 3, 11, 0), at(2026, 3, 11, 4), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 0,
        "holiday": 0,
        "holiday150": 0,
        "night25": 4,
        "night40": 0,
        "sunday": 0,
        "total": 4,
      }
    `);
  });
});

describe('computeLohnartSeconds — Sunday attribution', () => {
  it('classifies a full Sunday shift', () => {
    // 8 March 2026 is a Sunday.
    const r = computeLohnartSeconds(at(2026, 3, 8, 8), at(2026, 3, 8, 16), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 8,
        "holiday": 0,
        "holiday150": 0,
        "night25": 0,
        "night40": 0,
        "sunday": 8,
        "total": 8,
      }
    `);
  });

  it('splits a Sunday 20:00 -> Monday 04:00 shift across the day boundary', () => {
    // Moved 09.12.2026 (owner, § 3b Abs. 3 Nr. 2): the work began on Sunday before
    // 0 Uhr, so Monday 00:00–04:00 is Sunday work too (sunday 4 -> 8).
    const r = computeLohnartSeconds(at(2026, 3, 8, 20), at(2026, 3, 9, 4), NO_HOLIDAYS);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 0,
        "holiday": 0,
        "holiday150": 0,
        "night25": 4,
        "night40": 4,
        "sunday": 8,
        "total": 8,
      }
    `);
  });
});

describe('computeLohnartSeconds — holidays', () => {
  const holidays2026 = getGermanNationalHolidays(2026);

  it('classifies a shift on 1 May (a Friday in 2026)', () => {
    const r = computeLohnartSeconds(at(2026, 5, 1, 8), at(2026, 5, 1, 16), holidays2026);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 8,
        "holiday": 8,
        "holiday150": 8,
        "night25": 0,
        "night40": 0,
        "sunday": 0,
        "total": 8,
      }
    `);
  });

  it('classifies a holiday that also falls on a Sunday', () => {
    // H19 found Sunday and Feiertag cumulating here. Since the premium table of
    // 09.12.2026 a holiday replaces Sunday, so the Sunday seconds are 0.
    // 4 October 2026 is a Sunday; a synthetic holiday on it isolates the rule.
    const holidaySunday = new Set(['2026-10-04']);
    const r = computeLohnartSeconds(at(2026, 10, 4, 8), at(2026, 10, 4, 16), holidaySunday);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 8,
        "holiday": 8,
        "holiday150": 0,
        "night25": 0,
        "night40": 0,
        "sunday": 0,
        "total": 8,
      }
    `);
  });

  it('splits a shift running from a holiday into a normal day', () => {
    // Moved 09.12.2026 (owner, § 3b Abs. 3 Nr. 2): the work began on 26.12. before
    // 0 Uhr, so 27.12. 00:00–04:00 is holiday time of a 150 day (holiday 4 -> 8,
    // holiday150 4 -> 8). 27.12.2026 is a Sunday, and holiday replaces Sunday, so
    // those four hours leave Sunday (sunday 4 -> 0). That last step is a reading:
    // the addendum's "a day that is itself Sunday is unchanged" read literally
    // would keep them Sunday. It is named for the owner in the PR.
    const r = computeLohnartSeconds(at(2026, 12, 26, 20), at(2026, 12, 27, 4), holidays2026);
    expect(asHours(r)).toMatchInlineSnapshot(`
      {
        "base": 0,
        "holiday": 8,
        "holiday150": 8,
        "night25": 4,
        "night40": 4,
        "sunday": 0,
        "total": 8,
      }
    `);
  });
});

describe('computeLohnartSeconds — the premium table of 09.12.2026 (holiday150, the two afternoons)', () => {
  const holidays2026 = getGermanNationalHolidays(2026);

  it('24.12. 12:00-18:00: the afternoon from 14:00 is holiday time and 150 (Thursday)', () => {
    const r = computeLohnartSeconds(at(2026, 12, 24, 12), at(2026, 12, 24, 18), holidays2026);
    expect(asHours(r)).toEqual({ base: 6, night25: 0, night40: 0, sunday: 0, holiday: 4, holiday150: 4, total: 6 });
  });

  it('31.12. 12:00-18:00: the afternoon from 14:00 is holiday time and not 150 (Thursday)', () => {
    const r = computeLohnartSeconds(at(2026, 12, 31, 12), at(2026, 12, 31, 18), holidays2026);
    expect(asHours(r)).toEqual({ base: 6, night25: 0, night40: 0, sunday: 0, holiday: 4, holiday150: 0, total: 6 });
  });

  it('24.12. and 31.12. are holiday time from 14:00 whether or not the set lists them', () => {
    const r24 = computeLohnartSeconds(at(2026, 12, 24, 12), at(2026, 12, 24, 18), NO_HOLIDAYS);
    const r31 = computeLohnartSeconds(at(2026, 12, 31, 12), at(2026, 12, 31, 18), NO_HOLIDAYS);
    expect([hours(r24.holidaySec), hours(r24.holiday150Sec)]).toEqual([4, 4]);
    expect([hours(r31.holidaySec), hours(r31.holiday150Sec)]).toEqual([4, 0]);
  });

  it('25.12. (Friday) is holiday and 150 for the whole shift', () => {
    const r = computeLohnartSeconds(at(2026, 12, 25, 8), at(2026, 12, 25, 16), holidays2026);
    expect(asHours(r)).toEqual({ base: 8, night25: 0, night40: 0, sunday: 0, holiday: 8, holiday150: 8, total: 8 });
  });

  it('25.12. is not a premium day for a set that does not list it', () => {
    const r = computeLohnartSeconds(at(2026, 12, 25, 8), at(2026, 12, 25, 16), NO_HOLIDAYS);
    expect(r.holidaySec).toBe(0);
    expect(r.holiday150Sec).toBe(0);
  });

  it('24.12.2023 was a Sunday: 12:00-18:00 is Sunday until 14:00, then holiday 150 only', () => {
    const r = computeLohnartSeconds(at(2023, 12, 24, 12), at(2023, 12, 24, 18), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 6, night25: 0, night40: 0, sunday: 2, holiday: 4, holiday150: 4, total: 6 });
  });
});

describe('computeLohnartSeconds — § 3b Abs. 3 EStG, work begun before 0 Uhr (owner, 09.12.2026)', () => {
  const holidays2026 = getGermanNationalHolidays(2026);

  it('a block starting at 00:00:00 sharp has not begun before 0 Uhr: 25 %', () => {
    // 11 March 2026 is a Wednesday.
    const r = computeLohnartSeconds(at(2026, 3, 11, 0), at(2026, 3, 11, 3), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 0, night25: 3, night40: 0, sunday: 0, holiday: 0, holiday150: 0, total: 3 });
  });

  it('a block starting at 23:59 has begun before 0 Uhr: 00:00–03:00 is 40 %', () => {
    const r = computeLohnartSeconds(at(2026, 3, 10, 23, 59), at(2026, 3, 11, 3), NO_HOLIDAYS);
    expect([r.night25Sec, r.night40Sec, r.totalSec]).toEqual([60, 3 * 3600, 3 * 3600 + 60]);
  });

  it('Sunday 22:00 -> Monday 03:00: Monday 00:00–03:00 is Sunday work (sunday 5 h)', () => {
    const r = computeLohnartSeconds(at(2026, 3, 8, 22), at(2026, 3, 9, 3), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 0, night25: 2, night40: 3, sunday: 5, holiday: 0, holiday150: 0, total: 5 });
  });

  it('Saturday 22:00 -> Sunday 03:00 is unchanged: Sunday is Sunday itself, Saturday gains nothing', () => {
    const r = computeLohnartSeconds(at(2026, 3, 7, 22), at(2026, 3, 8, 3), NO_HOLIDAYS);
    expect(asHours(r)).toEqual({ base: 0, night25: 2, night40: 3, sunday: 3, holiday: 0, holiday150: 0, total: 5 });
  });

  it('holiday 22:00 -> next day 05:00: holiday 6 h, 04:00–05:00 is not (Christi Himmelfahrt, 14.05.2026)', () => {
    const r = computeLohnartSeconds(at(2026, 5, 14, 22), at(2026, 5, 15, 5), holidays2026);
    expect(asHours(r)).toEqual({ base: 0, night25: 3, night40: 4, sunday: 0, holiday: 6, holiday150: 0, total: 7 });
  });

  it('1. Mai 20:00 -> 2. Mai 02:00: holiday150 6 h (Friday into Saturday)', () => {
    const r = computeLohnartSeconds(at(2026, 5, 1, 20), at(2026, 5, 2, 2), holidays2026);
    expect(asHours(r)).toEqual({ base: 0, night25: 4, night40: 2, sunday: 0, holiday: 6, holiday150: 6, total: 6 });
  });

  it('1. Mai 2027 is a Saturday: into Sunday 02:00, the carried hours are holiday 150 and leave Sunday', () => {
    // The same reading as the 26.12. -> 27.12. snapshot above: holiday replaces
    // Sunday also for the hours § 3b Abs. 3 Nr. 2 carries into a Sunday.
    const r = computeLohnartSeconds(at(2027, 5, 1, 20), at(2027, 5, 2, 2), getGermanNationalHolidays(2027));
    expect(asHours(r)).toEqual({ base: 0, night25: 4, night40: 2, sunday: 0, holiday: 6, holiday150: 6, total: 6 });
  });

  it('a piece cut at midnight is classified by when its work began (begunAtMs)', () => {
    const piece = [at(2026, 3, 11, 0), at(2026, 3, 11, 2)] as const;
    const alone = computeLohnartSeconds(piece[0], piece[1], NO_HOLIDAYS);
    const ofEarlierWork = computeLohnartSeconds(piece[0], piece[1], NO_HOLIDAYS, at(2026, 3, 10, 22));
    const laterThanItsStart = computeLohnartSeconds(piece[0], piece[1], NO_HOLIDAYS, at(2026, 3, 11, 1));
    expect([hours(alone.night25Sec), hours(alone.night40Sec)]).toEqual([2, 0]);
    expect([hours(ofEarlierWork.night25Sec), hours(ofEarlierWork.night40Sec)]).toEqual([0, 2]);
    expect(laterThanItsStart).toEqual(alone);
  });

  it('a piece after a Sunday midnight carries Sunday only when its work began on the Sunday', () => {
    const r = computeLohnartSeconds(at(2026, 3, 9, 0), at(2026, 3, 9, 3), NO_HOLIDAYS, at(2026, 3, 8, 22));
    expect([hours(r.sundaySec), hours(r.night40Sec)]).toEqual([3, 3]);
  });
});

describe('computeLohnartSeconds — invariants that must survive any Phase 3 change', () => {
  const cases: Array<[string, number, number, Set<string>]> = [
    ['weekday day',        at(2026, 3, 10, 8),  at(2026, 3, 10, 16), NO_HOLIDAYS],
    ['weekday night',      at(2026, 3, 10, 22), at(2026, 3, 11, 6),  NO_HOLIDAYS],
    ['pure night',         at(2026, 3, 11, 0),  at(2026, 3, 11, 4),  NO_HOLIDAYS],
    ['sunday into monday', at(2026, 3, 8, 20),  at(2026, 3, 9, 4),   NO_HOLIDAYS],
    ['long shift',         at(2026, 3, 10, 6),  at(2026, 3, 11, 2),  NO_HOLIDAYS],
  ];

  it.each(cases)('totalSec equals the elapsed wall-clock time (%s)', (_label, start, end, holidaySet) => {
    const r = computeLohnartSeconds(start, end, holidaySet);
    expect(r.totalSec).toBe((end - start) / 1000);
  });

  it.each(cases)('the 25%% and 40%% night buckets never overlap (%s)', (_label, start, end, holidaySet) => {
    const r = computeLohnartSeconds(start, end, holidaySet);
    // CLAUDE.md: 1500 and 1501 are mutually exclusive. Their sum can never
    // exceed the shift, whatever the split between them turns out to be.
    expect(r.night25Sec + r.night40Sec).toBeLessThanOrEqual(r.totalSec);
  });

  it.each(cases)('no bucket is negative (%s)', (_label, start, end, holidaySet) => {
    const r = computeLohnartSeconds(start, end, holidaySet);
    for (const [name, value] of Object.entries(r)) {
      expect(value, name).toBeGreaterThanOrEqual(0);
    }
  });
});
