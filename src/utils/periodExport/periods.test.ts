import { describe, expect, it } from 'vitest';
import { latestIssuableDay, latestPreset, monthRange, rangeProblem, stepPreset, weekRange, weekSegments } from './periods';

describe('the latest issuable day', () => {
  it('turns over at 06:00 Berlin, eight days back', () => {
    expect(latestIssuableDay(new Date('2026-12-24T04:59:00Z'))).toBe('2026-12-15');
    expect(latestIssuableDay(new Date('2026-12-24T05:00:00Z'))).toBe('2026-12-16');
  });

  it('holds on the clock-change nights', () => {
    expect(latestIssuableDay(new Date('2026-03-29T03:59:00Z'))).toBe('2026-03-20');
    expect(latestIssuableDay(new Date('2026-10-25T05:00:00Z'))).toBe('2026-10-17');
  });
});

describe('presets', () => {
  it('uses Monday to Sunday weeks and calendar months', () => {
    expect(weekRange('2026-12-24')).toEqual({ start: '2026-12-21', end: '2026-12-27' });
    expect(monthRange('2026-12-24')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(monthRange('2028-02-10').end).toBe('2028-02-29');
  });

  it('offers the newest whole week or month that is final', () => {
    expect(latestPreset('week', '2026-12-16')).toEqual({ start: '2026-12-07', end: '2026-12-13' });
    expect(latestPreset('week', '2026-12-13')).toEqual({ start: '2026-12-07', end: '2026-12-13' });
    expect(latestPreset('month', '2026-12-16')).toEqual({ start: '2026-11-01', end: '2026-11-30' });
  });

  it('steps across a year boundary', () => {
    expect(stepPreset('month', monthRange('2027-01-05'), -1)).toEqual({ start: '2026-12-01', end: '2026-12-31' });
    expect(stepPreset('week', weekRange('2026-12-30'), 1)).toEqual({ start: '2027-01-04', end: '2027-01-10' });
  });
});

describe('a free range', () => {
  const latest = '2026-12-16';

  it('names what is wrong with it', () => {
    expect(rangeProblem({ start: '', end: '2026-12-01' }, latest)).toBe('incomplete');
    expect(rangeProblem({ start: '2026-12-02', end: '2026-12-01' }, latest)).toBe('order');
    expect(rangeProblem({ start: '2025-12-01', end: '2026-12-02' }, latest)).toBe('too_long');
    expect(rangeProblem({ start: '2026-12-01', end: '2026-12-17' }, latest)).toBe('not_final');
    expect(rangeProblem({ start: '2025-12-16', end: '2026-12-16' }, latest)).toBeNull();
  });
});

describe('the weeks of a range', () => {
  const ends = (start: string, end: string) => weekSegments({ start, end }).map(w => `${w.start}..${w.end}`);

  it('is one segment for one whole week', () => {
    expect(ends('2026-12-21', '2026-12-27')).toEqual(['2026-12-21..2026-12-27']);
  });

  it('cuts a month that starts mid-week at both ends', () => {
    expect(ends('2026-12-01', '2026-12-31')).toEqual([
      '2026-12-01..2026-12-06', '2026-12-07..2026-12-13', '2026-12-14..2026-12-20',
      '2026-12-21..2026-12-27', '2026-12-28..2026-12-31',
    ]);
  });

  it('is one segment for a range inside one week', () => {
    expect(ends('2026-12-22', '2026-12-24')).toEqual(['2026-12-22..2026-12-24']);
  });

  it('keeps a week that runs over New Year whole', () => {
    expect(ends('2026-12-24', '2027-01-06')).toEqual([
      '2026-12-24..2026-12-27', '2026-12-28..2027-01-03', '2027-01-04..2027-01-06',
    ]);
  });

  it('is one segment for one single day', () => {
    expect(ends('2026-12-27', '2026-12-27')).toEqual(['2026-12-27..2026-12-27']);
  });

  it('refuses a reversed or incomplete range', () => {
    expect(() => weekSegments({ start: '2026-12-02', end: '2026-12-01' })).toThrow(RangeError);
    expect(() => weekSegments({ start: '', end: '2026-12-01' })).toThrow(RangeError);
  });
});
