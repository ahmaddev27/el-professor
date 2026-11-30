import { describe, expect, it } from 'vitest';
import {
  changedFiguresLabel, driversWithoutDays, planSpans, readSplitAnswer, rowsForSpan, weeklyRowsOf,
} from './uberBackfillSplit';
import type { IncomeImportRow } from '../utils/uberEarningsImport';

const day = (key: string, d: string): IncomeImportRow => ({
  external_driver_id: key, type: 'umsatz', amount: '1.00', date: d, week: 1, description: 'x',
  trip_count: null, period_start: d, period_end: d,
} as IncomeImportRow);
const cents = (umsatz: number) => ({ umsatz, aktionen: 0, trinkgeld: 0, bargeld: 0 });

describe('weeklyRowsOf', () => {
  it('keeps only multi-day rows that name a driver', () => {
    expect(weeklyRowsOf([
      { start: '2026-10-05', end: '2026-10-07', driverKey: '7' },
      { start: '2026-10-05', end: '2026-10-05', driverKey: '7' },
      { start: '2026-10-05', end: '2026-10-07', driverKey: null },
      { start: '2026-10-05', end: '2026-10-07', driverKey: '' },
    ])).toEqual([{ start: '2026-10-05', end: '2026-10-07', driverKey: '7' }]);
  });
});

describe('planSpans', () => {
  const through = '2026-10-14';
  it('groups drivers by stretch, oldest first', () => {
    const { spans, kept } = planSpans([
      { start: '2026-10-05', end: '2026-10-07', driverKey: '7' },
      { start: '2026-09-28', end: '2026-10-04', driverKey: '8' },
      { start: '2026-10-05', end: '2026-10-07', driverKey: '9' },
      { start: '2026-10-05', end: '2026-10-07', driverKey: '7' },
    ], through);
    expect(spans).toEqual([
      { from: '2026-09-28', to: '2026-10-04', keys: ['8'] },
      { from: '2026-10-05', to: '2026-10-07', keys: ['7', '9'] },
    ]);
    expect(kept).toEqual([]);
  });
  it('keeps a stretch across two weeks and one that is not finished', () => {
    const { spans, kept } = planSpans([
      { start: '2026-10-01', end: '2026-10-07', driverKey: '7' },
      { start: '2026-10-12', end: '2026-10-15', driverKey: '7' },
    ], through);
    expect(spans).toEqual([]);
    expect(kept.map(k => k.reason)).toEqual(['import.earnings.split.notOneWeek', 'import.earnings.split.notFinished']);
  });
});

describe('rowsForSpan', () => {
  const span = { from: '2026-10-05', to: '2026-10-07', keys: ['7'] };
  it('takes only the span\'s drivers and days', () => {
    const rows = [day('7', '2026-10-05'), day('8', '2026-10-05'), day('7', '2026-10-08'), day('7', '2026-10-04')];
    expect(rowsForSpan(rows, span).map(r => r.period_start)).toEqual(['2026-10-05']);
  });
  it('counts drivers with no day figure', () => {
    expect(driversWithoutDays([day('7', '2026-10-05')], { ...span, keys: ['7', '9'] })).toBe(1);
  });
});

describe('readSplitAnswer', () => {
  it('reads the exact shape', () => {
    expect(readSplitAnswer({ ok: true, deleted: 1, inserted: 3, before: cents(5), after: cents(6) }))
      .toEqual({ ok: true, deleted: 1, inserted: 3, before: cents(5), after: cents(6) });
  });
  it.each([
    null, {}, { ok: false }, { ok: true, deleted: 1, inserted: 3 },
    { ok: true, deleted: 1, inserted: 3, before: cents(5), after: { ...cents(5), umsatz: 1.5 } },
    { ok: true, deleted: '1', inserted: 3, before: cents(5), after: cents(5) },
  ])('refuses %j, since converted is a claim', answer => {
    expect(readSplitAnswer(answer)).toEqual({ ok: false, reason: 'inc.uber.err.generic' });
  });
});

describe('changedFiguresLabel', () => {
  it('names only the figures that moved', () => {
    const label = changedFiguresLabel(
      { from: 'a', to: 'b', before: cents(500), after: { ...cents(450), trinkgeld: 0 } }, c => `${c / 100}`);
    expect(label).toBe('Umsatz 5 → 4.5');
  });
});
