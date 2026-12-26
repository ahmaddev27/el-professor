import { describe, expect, it } from 'vitest';
import { completedDay, distinctRanges, exportRangeProblem, printedRange, runningDay } from './period';

describe('the last completed operating day (04:00 to 04:00, Berlin)', () => {
  it.each([
    ['just before 04:00 the night still belongs to yesterday', '2026-02-15T02:59:00Z', '2026-02-13'],
    ['at 04:00 the new operating day starts', '2026-02-15T03:00:00Z', '2026-02-14'],
    ['at noon', '2026-02-15T11:00:00Z', '2026-02-14'],
    ['summer time, 03:59 local', '2026-07-15T01:59:00Z', '2026-07-13'],
    ['summer time, 04:00 local', '2026-07-15T02:00:00Z', '2026-07-14'],
    ['across a month edge', '2026-03-01T05:00:00Z', '2026-02-28'],
  ])('%s', (_name, instant, expected) => {
    expect(completedDay(new Date(instant))).toBe(expected);
  });

  it('names the running day one after it', () => {
    expect(runningDay(new Date('2026-02-15T11:00:00Z'))).toBe('2026-02-15');
  });
});

describe('what makes a range unusable', () => {
  const completed = '2026-02-14';
  it.each([
    ['empty start', { start: '', end: '2026-02-02' }, 'incomplete'],
    ['reversed', { start: '2026-02-09', end: '2026-02-02' }, 'order'],
    ['367 days', { start: '2025-01-01', end: '2026-01-02' }, 'too_long'],
    ['not a single completed day', { start: '2026-02-15', end: '2026-02-21' }, 'future'],
  ])('%s', (_name, range, expected) => {
    expect(exportRangeProblem(range, completed)).toBe(expected);
  });

  it('accepts 366 days, a running week and one completed day', () => {
    expect(exportRangeProblem({ start: '2025-01-02', end: '2026-01-02' }, completed)).toBeNull();
    expect(exportRangeProblem({ start: '2026-02-09', end: '2026-02-15' }, completed)).toBeNull();
    expect(exportRangeProblem({ start: '2026-02-14', end: '2026-02-14' }, completed)).toBeNull();
  });
});

describe('the printed range', () => {
  it('returns a start after the last completed day as it is, not cut', () => {
    expect(printedRange({ start: '2026-02-16', end: '2026-02-22' }, '2026-02-14'))
      .toEqual({ range: { start: '2026-02-16', end: '2026-02-22' }, cut: false });
  });

  it('names a booked stretch once, however many drivers hold it', () => {
    const stretch = { start: '2026-01-30', end: '2026-02-03' };
    expect(distinctRanges([stretch, { ...stretch }, { start: '2026-02-20', end: '2026-02-24' }])).toHaveLength(2);
  });

  it('cuts a running end back to the completed day and says so', () => {
    expect(printedRange({ start: '2026-02-09', end: '2026-02-15' }, '2026-02-14'))
      .toEqual({ range: { start: '2026-02-09', end: '2026-02-14' }, cut: true });
  });

  it('leaves a finished range alone', () => {
    expect(printedRange({ start: '2026-02-02', end: '2026-02-14' }, '2026-02-14'))
      .toEqual({ range: { start: '2026-02-02', end: '2026-02-14' }, cut: false });
  });
});
