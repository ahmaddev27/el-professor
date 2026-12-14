import { describe, expect, it } from 'vitest';
import type { StructuredNote } from '../monatsplanungPhase3';
import { blocksInSimulation, clipNotesToPeriod, collapseDecisions, noteTouchesPeriod, noteVerdict, vehicleVerdict, type ShiftDecision } from './simulationConstraints';
import { effectOfNote } from '../constraintDecisionLog';
import { findBlockingNote } from '../driverNoteValidation';

const DRIVER = '22222222-2222-4222-8222-222222222201';
const at = (iso: string) => new Date(iso).getTime();

const note = (over: Partial<StructuredNote>): StructuredNote => ({
  id: 'n1', driver_id: DRIVER, note_type: 'sick', note_text: '', note_planning_behavior: 'exclude_from_plan', is_full_day: true,
  start_date: '2026-10-05', end_date: '2026-10-06', note_date: '2026-10-01T09:00:00.000Z', start_time: null, end_time: null, ...over,
});

const notes = (...list: StructuredNote[]) => new Map([[DRIVER, list]]);
const shift = (day: string) => [at(`${day}T08:00:00+02:00`), at(`${day}T14:00:00+02:00`)] as const;

describe('a note on a simulated shift', () => {
  it('blocks only when its window is the event\'s own', () => {
    const [s, e] = shift('2026-10-05');
    expect(noteVerdict(DRIVER, s, e, notes(note({}))).blocking?.id).toBe('n1');
  });

  it('does not block when the window is only the notice date, and lists it for review', () => {
    const assumed = note({ id: 'n2', start_date: null, end_date: null, note_date: '2026-10-05T07:00:00.000Z' });
    const [s, e] = shift('2026-10-05');
    const verdict = noteVerdict(DRIVER, s, e, notes(assumed));
    expect(verdict.blocking).toBeNull();
    expect(verdict.review.map(n => n.id)).toEqual(['n2']);
  });

  it('ignores a past event and a neutral note, and a window that does not touch the shift', () => {
    const [s, e] = shift('2026-10-05');
    expect(noteVerdict(DRIVER, s, e, notes(note({ note_type: 'blitzer', note_planning_behavior: 'must_include_in_plan' })))).toEqual({ blocking: null, review: [] });
    expect(noteVerdict(DRIVER, s, e, notes(note({ note_type: 'general', note_planning_behavior: 'neutral' })))).toEqual({ blocking: null, review: [] });
    const [s2, e2] = shift('2026-10-09');
    expect(noteVerdict(DRIVER, s2, e2, notes(note({})))).toEqual({ blocking: null, review: [] });
  });

  it('matches on the driver id only: no id, no note', () => {
    const [s, e] = shift('2026-10-05');
    expect(noteVerdict(undefined, s, e, notes(note({})))).toEqual({ blocking: null, review: [] });
  });
});

describe('a vehicle on an operating day', () => {
  it('is usable through the last valid day of its TÜV and blocked from the day after', () => {
    expect(vehicleVerdict({ tuev_gueltig_bis: '2026-10-15' }, '2026-10-15')).toEqual({ kind: 'usable' });
    expect(vehicleVerdict({ tuev_gueltig_bis: '2026-10-15' }, '2026-10-16').kind).toBe('blocked');
  });

  it('is a review, never a block and never a pass, when no TÜV date is recorded', () => {
    expect(vehicleVerdict({ tuev_gueltig_bis: null }, '2026-10-16').kind).toBe('review');
    expect(vehicleVerdict({}, '2026-10-16').kind).toBe('review');
  });
});

describe('the decision rows', () => {
  const row = (over: Partial<ShiftDecision>): ShiftDecision => ({
    day: '2026-10-05', plate: 'XX-TEST-1', vehicleId: null, driverId: DRIVER, outcome: 'excluded', code: 'driver_resting',
    reason: 'x', eventRef: null, certainty: null, startMs: null, endMs: null, count: 1, ...over,
  });

  it('collapses identical refusals into one row with a count and keeps every accepted shift', () => {
    const rows = collapseDecisions([row({}), row({}), row({ code: 'driver_blocked_by_note', eventRef: 'n1' }), row({ outcome: 'accepted' }), row({ outcome: 'accepted' })]);
    expect(rows.filter(r => r.outcome === 'excluded').map(r => [r.code, r.count])).toEqual([['driver_resting', 2], ['driver_blocked_by_note', 1]]);
    expect(rows.filter(r => r.outcome === 'accepted')).toHaveLength(2);
  });
});

describe('blocksInSimulation (03.12.2026, m10)', () => {
  const rej = (over: Partial<StructuredNote> = {}) => ({ ...note(over), verification_status: 'rejected' }) as StructuredNote;
  it('blocks a confirmed exclude_from_plan note, also verified, unverified or of an unknown status', () => {
    expect(blocksInSimulation(note({}))).toBe(true);
    expect(blocksInSimulation({ ...note({}), verification_status: 'verified' } as StructuredNote)).toBe(true);
    expect(blocksInSimulation({ ...note({}), verification_status: 'something_new' } as StructuredNote)).toBe(true);
  });
  it('does not block a rejected note, a notice-dated one or a must_include one', () => {
    expect(blocksInSimulation(rej())).toBe(false);
    expect(blocksInSimulation(note({ start_date: null, end_date: null }))).toBe(false);
    expect(blocksInSimulation(note({ note_planning_behavior: 'must_include_in_plan' }))).toBe(false);
  });
});

describe('clipNotesToPeriod (03.12.2026, m6)', () => {
  const long = note({ id: 'long', start_date: '2025-06-01', end_date: '2026-12-31' });
  it('clamps a long dated note to the period, keeps the certainty and mutates nothing', () => {
    const input = notes(long);
    const out = clipNotesToPeriod(input, '2026-10-01', '2026-10-31').get(DRIVER)![0];
    expect([out.start_date, out.end_date]).toEqual(['2026-09-30', '2026-11-01']);
    expect(effectOfNote(out).certainty).toBe('confirmed');
    expect([long.start_date, long.end_date]).toEqual(['2025-06-01', '2026-12-31']);
    expect(input.get(DRIVER)![0]).toBe(long);
  });
  it('passes through notes without both dates, with an inverted range, or outside the period', () => {
    const noDates = note({ id: 'a', start_date: null, end_date: null });
    const noEnd = note({ id: 'b', end_date: null });
    const inverted = note({ id: 'c', start_date: '2026-10-09', end_date: '2026-10-02' });
    const outside = note({ id: 'd', start_date: '2026-03-01', end_date: '2026-03-05' });
    const out = clipNotesToPeriod(notes(noDates, noEnd, inverted, outside), '2026-10-01', '2026-10-31').get(DRIVER)!;
    expect(out[0]).toBe(noDates); expect(out[1]).toBe(noEnd); expect(out[2]).toBe(inverted); expect(out[3]).toBe(outside);
  });
  it('cuts across a year boundary to the day before and after the period', () => {
    const out = clipNotesToPeriod(notes(note({ id: 'y', start_date: '2025-01-01', end_date: '2027-12-31' })), '2026-01-01', '2026-12-31').get(DRIVER)![0];
    expect([out.start_date, out.end_date]).toEqual(['2025-12-31', '2027-01-01']);
  });
  it('keeps a timed note\'s clock times, so each day inside the period still means the same', () => {
    const timed = note({ id: 't', is_full_day: false, start_date: '2025-01-01', end_date: '2027-01-01', start_time: '22:00', end_time: '02:00' });
    const out = clipNotesToPeriod(notes(timed), '2026-10-01', '2026-10-31').get(DRIVER)![0];
    expect([out.start_date, out.end_date, out.start_time, out.end_time, out.is_full_day]).toEqual(['2026-09-30', '2026-11-01', '22:00', '02:00', false]);
  });
});

describe('noteTouchesPeriod (03.12.2026, m3)', () => {
  const touches = (over: Partial<StructuredNote>) => noteTouchesPeriod(note(over), '2026-10-01', '2026-10-31');
  it('counts a note that ends the day before the period or starts the day after it, and no further', () => {
    expect(touches({ start_date: '2026-09-25', end_date: '2026-09-30' })).toBe(true);
    expect(touches({ start_date: '2026-09-25', end_date: '2026-09-29' })).toBe(false);
    expect(touches({ start_date: '2026-11-01', end_date: '2026-11-05' })).toBe(true);
    expect(touches({ start_date: '2026-11-02', end_date: '2026-11-05' })).toBe(false);
  });
  it('reads a note with no end date as the one day it starts on', () => {
    expect(touches({ start_date: '2026-10-15', end_date: null })).toBe(true);
    expect(touches({ start_date: '2026-11-02', end_date: null })).toBe(false);
  });
});

describe('a timed stopping event blocks its driver (owner, 14.12.2026, simulator only)', () => {
  const timed = (over: Partial<StructuredNote> = {}) => note({
    id: 't1', note_type: 'breakdown', note_planning_behavior: 'neutral', is_full_day: false,
    start_date: '2026-10-05', end_date: '2026-10-05', start_time: '09:00', end_time: '11:00', ...over,
  });
  const verdict = (n: StructuredNote, from: string, to: string) =>
    noteVerdict(DRIVER, at(`2026-10-05T${from}:00+02:00`), at(`2026-10-05T${to}:00+02:00`), notes(n));

  it('blocks breakdown, kontrolle and accident inside the window only', () => {
    for (const type of ['breakdown', 'kontrolle', 'accident']) {
      const n = timed({ note_type: type });
      expect(blocksInSimulation(n)).toBe(true);
      expect(verdict(n, '10:00', '12:00').blocking?.id).toBe('t1');
      expect(verdict(n, '11:00', '13:00').blocking).toBeNull();
      expect(verdict(n, '06:00', '09:00').blocking).toBeNull();
    }
  });
  it('does not block blitzer or wait', () => {
    for (const type of ['blitzer', 'wait']) {
      expect(blocksInSimulation(timed({ note_type: type }))).toBe(false);
      expect(verdict(timed({ note_type: type }), '10:00', '12:00')).toEqual({ blocking: null, review: [] });
    }
  });
  it('stays review only without a full set of conditions', () => {
    const cases: Partial<StructuredNote>[] = [
      { is_full_day: true }, { start_time: null }, { end_time: null }, { start_time: 'abc' },
      { start_date: null, end_date: null, note_date: '2026-10-05T07:00:00.000Z' },
    ];
    for (const over of cases) {
      expect(blocksInSimulation(timed(over))).toBe(false);
      expect(verdict(timed(over), '10:00', '12:00').blocking).toBeNull();
    }
    expect(blocksInSimulation({ ...timed(), verification_status: 'rejected' } as StructuredNote)).toBe(false);
  });
  it('is the driver\'s: another driver is not blocked', () => {
    expect(noteVerdict('other', at('2026-10-05T10:00:00+02:00'), at('2026-10-05T12:00:00+02:00'), notes(timed())).blocking).toBeNull();
  });
  it('leaves the real planner alone: findBlockingNote still ignores the type', () => {
    const map = new Map([[DRIVER, [timed()]]]);
    expect(findBlockingNote(DRIVER, at('2026-10-05T10:00:00+02:00'), at('2026-10-05T12:00:00+02:00'), map)).toBeNull();
  });
});
