import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dayPieces, mergePieces } from './uberDayPull';

describe('dayPieces', () => {
  it('cuts a range into requests of at most three days', () => {
    expect(dayPieces('2026-11-01', '2026-11-07')).toEqual([
      { from: '2026-11-01', to: '2026-11-03' },
      { from: '2026-11-04', to: '2026-11-06' },
      { from: '2026-11-07', to: '2026-11-07' },
    ]);
  });
  it('keeps one day as one piece', () => {
    expect(dayPieces('2026-11-01', '2026-11-01')).toEqual([{ from: '2026-11-01', to: '2026-11-01' }]);
  });
});

const NO_MONEY = { fareCents: null, promotionCents: null, tipsCents: null, cashCents: null };

describe('mergePieces', () => {
  it('joins days and links and lists an unmatched earner once with trips summed', () => {
    const day = (d: string) => ({ segment: { from: d, to: d, monday: '2026-11-02' }, drivers: [] });
    const merged = mergePieces([
      { weeks: [day('2026-11-02')], links: { a: { driverId: '1', driverName: 'A' } }, unmatched: [{ name: 'X', uberDriverUuid: 'u', trips: 2, ...NO_MONEY }] },
      { weeks: [day('2026-11-03')], links: { b: { driverId: '2', driverName: 'B' } }, unmatched: [{ name: 'X', uberDriverUuid: 'u', trips: 3, ...NO_MONEY }] },
    ]);
    expect(merged.weeks.map(w => w.segment.from)).toEqual(['2026-11-02', '2026-11-03']);
    expect(Object.keys(merged.links)).toEqual(['a', 'b']);
    expect(merged.unmatched).toEqual([{ name: 'X', uberDriverUuid: 'u', trips: 5, ...NO_MONEY }]);
  });
  it('each day keeps its own earners with their figures (02.12.2026)', () => {
    const earner = (trips: number, fareCents: number) => ({
      name: 'X', uberDriverUuid: 'u-1', trips, fareCents, promotionCents: 0, tipsCents: 0, cashCents: 0,
    });
    const day = (d: string, e: ReturnType<typeof earner>) => ({
      segment: { from: d, to: d, monday: '2026-11-02' }, drivers: [], unmatched: [e],
    });
    const merged = mergePieces([
      { weeks: [day('2026-11-02', earner(2, 1000))], links: {}, unmatched: [earner(2, 1000)] },
      { weeks: [day('2026-11-03', earner(3, 2500))], links: {}, unmatched: [earner(3, 2500)] },
    ]);
    expect(merged.weeks.map(w => w.unmatched?.[0].fareCents)).toEqual([1000, 2500]);
    expect(merged.weeks.map(w => w.unmatched?.[0].trips)).toEqual([2, 3]);
  });
});

describe('UberEarningsImportModal', () => {
  const source = readFileSync(new URL('../components/UberEarningsImportModal.tsx', import.meta.url), 'utf8');
  it('asks Uber for single days and offers no weekly or monthly period tab', () => {
    expect(source).toContain("granularity: 'day'");
    for (const gone of ['PeriodTab', 'weekPicker', 'monthPicker', 'splitIntoBusinessWeeks']) {
      expect(source).not.toContain(gone);
    }
  });
});
