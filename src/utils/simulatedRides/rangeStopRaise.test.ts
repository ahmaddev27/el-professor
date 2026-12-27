import { describe, expect, it } from 'vitest';
import { raiseStopDays, type RequiredDay } from './driverMonthPlan';
import { createRng } from './rng';

/**
 * Follow-up to #598, point 3: `raiseStopDays` on its own. Invented data throughout.
 *
 * Mutation controls, each run against driverMonthPlan.ts and seen to fail here:
 * - `x.noteId === r.noteId` dropped from the range branch's `own`: "another note's stop raises no range day" fails.
 * - the range branch's two guards dropped together (`if (isOneDay(r)) continue;` and the `noteId` match): "a month
 *   without a range note" fails. Each alone is equivalent there: with no range row the branch has nothing to read,
 *   and a one-day row reading only its own stop asks again for what the one-day raise already gave.
 */
const DATES = ['2026-09-02', '2026-09-04', '2026-09-09', '2026-09-11', '2026-09-16', '2026-09-18', '2026-09-22'];
const CAPS = DATES.map(() => 480);
const MIN = [70, 72, 64, 66, 61, 69, 75];
const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);
const range = (noteId: string, days: string[]): RequiredDay => ({ noteId, days, oneDay: false, fromMs: null, toMs: null, stop: false });
const oneDay = (noteId: string, day: string, from: string, to: string): RequiredDay =>
  ({ noteId, days: [day], oneDay: true, fromMs: at(day, from), toMs: at(day, to), stop: true });
const stop = (day: string, from: string, to: string, noteId: string) => ({ startMs: at(day, from), endMs: at(day, to), noteId });

describe('raiseStopDays: a range note (follow-up to #598, point 3)', () => {
  it('raises the first chosen day of the range that holds its own stop, from the same donors, keeping the total', () => {
    const stops = new Map([['2026-09-16', [stop('2026-09-16', '15:00', '15:30', 'n-r')]], ['2026-09-18', [stop('2026-09-18', '15:00', '15:30', 'n-r')]]]);
    const out = raiseStopDays(MIN, DATES, CAPS, [range('n-r', ['2026-09-14', '2026-09-16', '2026-09-18'])], stops);
    expect(out[DATES.indexOf('2026-09-16')]).toBe(90);
    expect(out[DATES.indexOf('2026-09-18')]).toBeLessThanOrEqual(69);
    expect(out.reduce((a, b) => a + b, 0)).toBe(MIN.reduce((a, b) => a + b, 0));
    expect(Math.min(...out)).toBeGreaterThanOrEqual(60);
  });

  it('another note\'s stop raises no range day', () => {
    const stops = new Map([['2026-09-16', [stop('2026-09-16', '15:00', '15:30', 'n-other')]]]);
    expect(raiseStopDays(MIN, DATES, CAPS, [range('n-r', ['2026-09-16'])], stops)).toEqual(MIN);
  });

  it('a month without a range note is unchanged by the stops it is given', () => {
    const rng = createRng(20261227);
    for (let k = 0; k < 200; k++) {
      const minutes = DATES.map(() => 60 + Math.floor(rng.next() * 40));
      const d1 = DATES[Math.floor(rng.next() * DATES.length)];
      const d2 = DATES[Math.floor(rng.next() * DATES.length)];
      const required = [oneDay('n-1', d1, '10:00', '10:20')];
      const stops = new Map<string, { startMs: number; endMs: number; noteId: string }[]>();
      stops.set(d1, [stop(d1, '10:00', '10:20', 'n-1')]);
      stops.set(d2, [...(stops.get(d2) ?? []), stop(d2, '13:00', '14:30', 'n-typed')]);
      expect(raiseStopDays(minutes, DATES, CAPS, required, stops)).toEqual(raiseStopDays(minutes, DATES, CAPS, required));
    }
  });
});
