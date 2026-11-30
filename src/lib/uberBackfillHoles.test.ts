import { describe, expect, it } from 'vitest';
import { coveredDays, findHoles, oldestDay, splitByManual } from './uberBackfillHoles';

describe('the days the stored Uber rows cover', () => {
  it('counts every day of a weekly row and one day for a daily row', () => {
    const covered = coveredDays([{ start: '2026-06-01', end: '2026-06-07' }, { start: '2026-06-10', end: '2026-06-10' }]);
    expect(covered.size).toBe(8);
    expect(oldestDay(covered)).toBe('2026-06-01');
  });

  it('lets a malformed row cover nothing', () => {
    expect(coveredDays([{ start: '2026-06-07', end: '2026-06-01' }]).size).toBe(0);
    expect(oldestDay(new Set())).toBeNull();
  });

  it('finds the runs nothing covers, at either edge and in the middle', () => {
    const covered = coveredDays([{ start: '2026-06-03', end: '2026-06-04' }, { start: '2026-06-07', end: '2026-06-07' }]);
    expect(findHoles(covered, '2026-06-01', '2026-06-09')).toEqual([
      { from: '2026-06-01', to: '2026-06-02' },
      { from: '2026-06-05', to: '2026-06-06' },
      { from: '2026-06-08', to: '2026-06-09' },
    ]);
  });
});

describe('a hole beside hand-typed income', () => {
  it('leaves out only the business week that holds a typed row, never the whole hole', () => {
    // 2026-01-05 is a Monday; one typed row on the Wednesday of 2026-03-02's week.
    const out = splitByManual([{ from: '2026-01-05', to: '2026-06-28' }], ['2026-03-04']);
    expect(out.manualSkipped).toEqual([{ from: '2026-03-02', to: '2026-03-08' }]);
    expect(out.toImport).toEqual([
      { from: '2026-01-05', to: '2026-03-01' },
      { from: '2026-03-09', to: '2026-06-28' },
    ]);
  });

  it('cuts a week at the hole\'s own edges and merges neighbouring typed weeks into one range', () => {
    const out = splitByManual(
      [{ from: '2026-06-03', to: '2026-06-24' }],
      ['2026-06-01', '2026-06-14', '2026-06-15'],
    );
    // Typed rows in the weeks of 1, 8 and 15 June (the 14th is a Sunday, the 15th a Monday).
    expect(out.manualSkipped).toEqual([{ from: '2026-06-03', to: '2026-06-21' }]);
    expect(out.toImport).toEqual([{ from: '2026-06-22', to: '2026-06-24' }]);
  });

  it('imports every hole whole when nothing was typed', () => {
    const holes = [{ from: '2026-06-01', to: '2026-06-03' }, { from: '2026-08-10', to: '2026-09-30' }];
    expect(splitByManual(holes, [])).toEqual({ toImport: holes, manualSkipped: [] });
  });
});
