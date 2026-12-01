import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_PROBES_KEPT, MEASURE_EMPTY_WEEKS, MEASURE_FLOOR_WEEKS, REASK_DELAY_MS, REFUSED_DAYS_IN_A_ROW_LIMIT,
  STAGE_BATCH_DAYS,
  applyProbeAnswer, canStartCall, classifyProbe, isMeasureDone, measureOutcome, measureStateFor, nextProbe, nextStep,
  parseHistoryState, parseMeasureState, planStageBatch, recordProbe, stageInOrder, startMeasure,
  type EarningsAnswer, type HistoryState, type MeasureState, type ProbeResult, type StagedDay,
} from './uber-history-core.ts';
import { addDaysIso } from './uber-earnings-core.ts';

// 2026-11-29 is a Sunday; its Monday is 2026-11-23.
const STAGE_END = '2026-11-29';
const NEWEST = '2026-11-23';
const weeksBack = (n: number) => addDaysIso(NEWEST, -7 * n);

/** Walk the state with `answers(weekIndex)` until done; returns the final state. */
function walk(state: MeasureState, answers: (i: number) => ProbeResult, stageEnd = STAGE_END): MeasureState {
  let s = state;
  for (let i = 0; i < 1000; i++) {
    const p = nextProbe(s, stageEnd);
    if (!p) return s;
    const r = answers(i);
    s = recordProbe(s, p.monday, r, r === 'data' ? 3 : 0);
  }
  throw new Error('walk did not end');
}

describe('startMeasure / nextProbe', () => {
  it('starts at the Monday of the stage end and floors 104 weeks back', () => {
    const s = startMeasure(STAGE_END, null);
    expect(s.cursor).toBe(NEWEST);
    expect(s.floor).toBe(weeksBack(MEASURE_FLOOR_WEEKS));
    expect(s).toMatchObject({ v: 1, emptyRun: 0, oldestData: null, probes: [] });
  });

  it('asks Monday to Sunday for a full week', () => {
    expect(nextProbe(startMeasure('2026-11-22', null), '2026-11-22')).toEqual({
      monday: '2026-11-16', from: '2026-11-16', to: '2026-11-22',
    });
  });

  it('clips the partial newest week to the stage end', () => {
    expect(nextProbe(startMeasure('2026-11-25', null), '2026-11-25')).toEqual({
      monday: NEWEST, from: NEWEST, to: '2026-11-25',
    });
  });

  it('walks one week back per probe', () => {
    let s = startMeasure(STAGE_END, null);
    s = recordProbe(s, NEWEST, 'data', 2);
    expect(nextProbe(s, STAGE_END)?.monday).toBe(weeksBack(1));
  });
});

describe('recordProbe', () => {
  it('counts empty weeks only strictly older than the oldest stored Monday', () => {
    const stored = weeksBack(2);
    let s = startMeasure(STAGE_END, stored);
    for (let i = 0; i <= 2; i++) s = recordProbe(s, weeksBack(i), 'empty', 0); // 0,1 newer; 2 equal
    expect(s.emptyRun).toBe(0);
    s = recordProbe(s, weeksBack(3), 'empty', 0);
    expect(s.emptyRun).toBe(1);
  });

  it('counts every week when nothing is stored', () => {
    let s = startMeasure(STAGE_END, null);
    s = recordProbe(s, weeksBack(0), 'empty', 0);
    s = recordProbe(s, weeksBack(1), 'refused', 0);
    expect(s.emptyRun).toBe(2);
  });

  it('a data week resets the run and moves oldestData', () => {
    let s = startMeasure(STAGE_END, null);
    s = recordProbe(s, weeksBack(0), 'empty', 0);
    s = recordProbe(s, weeksBack(1), 'empty', 0);
    s = recordProbe(s, weeksBack(2), 'data', 4);
    expect(s.emptyRun).toBe(0);
    expect(measureOutcome(s)).toBe(weeksBack(2));
    s = recordProbe(s, weeksBack(3), 'data', 4);
    expect(measureOutcome(s)).toBe(weeksBack(3));
  });

  it('a refused probe counts as non-data', () => {
    const s = recordProbe(startMeasure(STAGE_END, null), NEWEST, 'refused', 0);
    expect(s.emptyRun).toBe(1);
    expect(s.oldestData).toBeNull();
  });

  it('ignores a Monday that is not the cursor', () => {
    const s = startMeasure(STAGE_END, null);
    expect(recordProbe(s, weeksBack(5), 'data', 1)).toBe(s);
  });

  it('keeps only the newest MAX_PROBES_KEPT probes', () => {
    // A walk is at most 105 probes, so the cap is reached from a longer stored list.
    const old = { monday: weeksBack(500), result: 'empty' as const, drivers: 0 };
    const full = { ...startMeasure(STAGE_END, null), probes: Array.from({ length: MAX_PROBES_KEPT }, () => old) };
    const s = recordProbe(full, NEWEST, 'data', 7);
    expect(s.probes.length).toBe(MAX_PROBES_KEPT);
    expect(s.probes[MAX_PROBES_KEPT - 1]).toEqual({ monday: NEWEST, result: 'data', drivers: 7 });
  });
});

describe('when the walk is done', () => {
  it('stops after 8 empty weeks in a row', () => {
    let s = walk(startMeasure(STAGE_END, null), (i) => (i === 0 ? 'data' : 'empty'));
    expect(isMeasureDone(s)).toBe(true);
    expect(s.probes.length).toBe(1 + MEASURE_EMPTY_WEEKS);
    expect(measureOutcome(s)).toBe(NEWEST);
    s = startMeasure(STAGE_END, null);
    for (let i = 0; i < MEASURE_EMPTY_WEEKS - 1; i++) s = recordProbe(s, weeksBack(i), 'empty', 0);
    expect(isMeasureDone(s)).toBe(false);
  });

  it('a data week inside the empty stretch restarts the count', () => {
    const s = walk(startMeasure(STAGE_END, null), (i) => (i === 5 || i === 11 ? 'data' : i > 11 ? 'empty' : 'empty'));
    expect(measureOutcome(s)).toBe(weeksBack(11));
    expect(s.probes.length).toBe(12 + MEASURE_EMPTY_WEEKS);
  });

  it('stops at the 104-week floor', () => {
    const s = walk(startMeasure(STAGE_END, null), () => 'data');
    expect(s.probes.length).toBe(MEASURE_FLOOR_WEEKS + 1);
    expect(measureOutcome(s)).toBe(weeksBack(MEASURE_FLOOR_WEEKS));
    expect(nextProbe(s, STAGE_END)).toBeNull();
  });

  it('reports no history as null', () => {
    expect(measureOutcome(walk(startMeasure(STAGE_END, null), () => 'empty'))).toBeNull();
  });

  it('walks through weeks we hold before it starts to count', () => {
    const stored = weeksBack(20);
    const s = walk(startMeasure(STAGE_END, stored), () => 'empty');
    // 20 newer weeks + the stored week itself do not count, then 8 older ones do.
    expect(s.probes.length).toBe(21 + MEASURE_EMPTY_WEEKS);
  });
});

describe('resumability', () => {
  it('survives a JSON round trip at every step', () => {
    let s = startMeasure(STAGE_END, weeksBack(3));
    const answers: ProbeResult[] = ['data', 'empty', 'refused', 'data', 'empty'];
    for (const [i, r] of answers.entries()) {
      s = recordProbe(s, weeksBack(i), r, r === 'data' ? 2 : 0);
      const back = parseMeasureState(JSON.parse(JSON.stringify(s)));
      expect(back).toEqual(s);
      s = back!;
    }
    expect(nextProbe(s, STAGE_END)?.monday).toBe(weeksBack(5));
  });

  it('rejects states this build did not write', () => {
    const good = startMeasure(STAGE_END, null);
    expect(parseMeasureState({ ...good, v: 2 })).toBeNull();
    expect(parseMeasureState({ ...good, cursor: '2026-11-24' })).toBeNull();
    expect(parseMeasureState({ ...good, emptyRun: -1 })).toBeNull();
    expect(parseMeasureState({ ...good, probes: [{ monday: NEWEST, result: 'x', drivers: 0 }] })).toBeNull();
    expect(parseMeasureState(null)).toBeNull();
  });

  it('starts afresh from an unreadable stored state', () => {
    const answer = parseHistoryState({ ok: true, phase: 'measure', stage_end_now: STAGE_END, measure_state: { v: 9 } });
    expect(measureStateFor(answer!)).toEqual(startMeasure(STAGE_END, null));
  });
});

describe('classifyProbe', () => {
  const ok = (drivers: number, unmatched = 0): EarningsAnswer => ({
    ok: true,
    drivers: Array.from({ length: drivers }, () => ({}) as never),
    unmatched: Array.from({ length: unmatched }, () => ({}) as never),
  });
  const refusal = (reason: string): EarningsAnswer => ({ ok: false, outcome: 'partner_refused', reason, detail: 'sentence' });

  it('data, empty and unmatched-only', () => {
    expect(classifyProbe(ok(2))).toEqual({ kind: 'data', drivers: 2 });
    expect(classifyProbe(ok(0))).toEqual({ kind: 'empty' });
    expect(classifyProbe(ok(0, 1))).toEqual({ kind: 'data', drivers: 0 });
  });

  it('exactly the three reasons about the stretch\'s content are refused', () => {
    for (const r of ['uber_error', 'unreadable_amount', 'too_many_pages']) {
      expect(classifyProbe(refusal(r))).toEqual({ kind: 'refused' });
    }
  });

  it('a reason that could be systematic aborts: it would come back the same for every day', () => {
    for (const r of ['uber_graphql_error', 'unexpected_response', 'bad_request']) {
      expect(classifyProbe(refusal(r))).toEqual({ kind: 'abort' });
    }
  });

  it('an unknown reason, a missing reason and no_uber_session abort', () => {
    expect(classifyProbe(refusal('some_new_reason'))).toEqual({ kind: 'abort' });
    expect(classifyProbe(refusal('no_uber_session'))).toEqual({ kind: 'abort' });
    expect(classifyProbe({ ok: false, outcome: 'partner_refused' })).toEqual({ kind: 'abort' });
    expect(classifyProbe({ ok: false, outcome: 'partner_refused', reason: '' })).toEqual({ kind: 'abort' });
  });

  it('connection refusals abort', () => {
    for (const r of ['uber_session_rejected', 'no_proxy', 'not_connected', 'token_rejected', 'seal_unreadable']) {
      expect(classifyProbe(refusal(r))).toEqual({ kind: 'abort' });
    }
  });

  it('unavailable, timeout, rejected token, malformed and anything else abort', () => {
    for (const outcome of ['partner_unavailable', 'token_rejected', 'not_connected', 'seal_unreadable', 'failed']) {
      expect(classifyProbe({ ok: false, outcome })).toEqual({ kind: 'abort' });
    }
    expect(classifyProbe({ ok: false, outcome: 'partner_malformed', detail: 'malformed' })).toEqual({ kind: 'abort' });
    expect(classifyProbe({ ok: false, outcome: 'partner_malformed', detail: 'range_mismatch' })).toEqual({ kind: 'abort' });
  });

  it('an unreadable figure is Uber\'s, so refused', () => {
    expect(classifyProbe({ ok: false, outcome: 'partner_malformed', detail: 'amount_invalid' })).toEqual({ kind: 'refused' });
  });
});

describe('the run clock', () => {
  it('starts no call at or after the deadline', () => {
    expect(canStartCall(999, 1000)).toBe(true);
    expect(canStartCall(1000, 1000)).toBe(false);
    expect(canStartCall(1001, 1000)).toBe(false);
  });
});

describe('phase to step', () => {
  const none = { days: [], reasks: 0 };
  const some = { days: ['2026-11-02'], reasks: 1 };

  it('measures and stages as the phase says, and never moves a finished plan', () => {
    expect(nextStep('measure', some, true)).toBe('measure');
    expect(nextStep('stage', none, true)).toBe('stage');
    expect(nextStep('stage', some, false)).toBe('stage');
    expect(nextStep('done', some, true)).toBe('done');
  });

  it('stages due re-asks while the plan waits for the yes, and otherwise waits', () => {
    expect(nextStep('wait_approval', some, true)).toBe('stage');
    expect(nextStep('wait_approval', none, true)).toBe('wait');
    expect(nextStep('wait_approval', some, false)).toBe('wait');
  });

  it('stages due re-asks before the apply, and a closed staging never blocks the apply', () => {
    expect(nextStep('apply', some, true)).toBe('stage');
    expect(nextStep('apply', none, true)).toBe('apply');
    expect(nextStep('apply', some, false)).toBe('apply');
  });

  it('reads the state answer, and refuses what it cannot read', () => {
    const s = parseHistoryState({
      ok: true, phase: 'stage', stage_end_now: STAGE_END, oldest_stored_monday: '2026-01-05',
      measure_state: null, next_stage_days: ['2026-11-01', 'garbage', '2026-11-02'],
    });
    expect(s).toMatchObject({
      phase: 'stage', oldestStoredMonday: '2026-01-05', nextStageDays: ['2026-11-01', '2026-11-02'], reaskDays: [],
    });
    expect(parseHistoryState({ ok: false, reason: 'company_not_eligible' })).toBeNull();
    expect(parseHistoryState({ ok: true, phase: 'bogus', stage_end_now: STAGE_END })).toBeNull();
    expect(parseHistoryState({ ok: true, phase: 'done' })).toBeNull();
  });

  it('reads the re-ask days and drops a malformed one', () => {
    const s = parseHistoryState({
      ok: true, phase: 'wait_approval', stage_end_now: STAGE_END,
      next_stage_days: ['2026-11-03'],
      reask_days: [{ day: '2026-11-03', pulled_at: '2026-11-30T05:00:00+00:00' }, { day: 'x', pulled_at: 'y' },
        { day: '2026-11-04' }, null],
    })!;
    expect(s.reaskDays).toEqual([{ day: '2026-11-03', pulledAt: '2026-11-30T05:00:00+00:00' }]);
  });
});

describe('planStageBatch: what is asked, in which order', () => {
  const NOW = Date.parse('2026-12-01T12:00:00Z');
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const state = (next: string[], reask: Array<[string, string]>): HistoryState => ({
    phase: 'stage', stageEndNow: STAGE_END, oldestStoredMonday: null, measureState: null,
    nextStageDays: next, reaskDays: reask.map(([day, pulledAt]) => ({ day, pulledAt })),
  });

  it('the delay is one hour and the batch thirty days, as the database holds them', () => {
    expect(REASK_DELAY_MS).toBe(60 * 60 * 1000);
    expect(STAGE_BATCH_DAYS).toBe(30);
    const sql = readFileSync(path.resolve(__dirname, '../../migrations/20261201120000_uber_history_reask.sql'), 'utf8');
    expect(sql).toMatch(/uber_history_reask_delay\(\)[\s\S]*?RETURN interval '1 hour';/);
    expect(sql).toMatch(/uber_history_stage_batch\(\)[\s\S]*?RETURN 30;/);
  });

  it('days never staged come first, then the incomplete days staged longest ago', () => {
    const b = planStageBatch(state(
      ['2026-11-20', '2026-11-03', '2026-11-12', '2026-11-05'],
      [['2026-11-12', ago(2 * REASK_DELAY_MS)], ['2026-11-05', ago(3 * REASK_DELAY_MS)]],
    ), NOW, new Set());
    expect(b.days).toEqual(['2026-11-03', '2026-11-20', '2026-11-05', '2026-11-12']);
    expect(b.reasks).toBe(2);
  });

  it('an incomplete day is asked again after the hour, and not a moment before', () => {
    const at = (age: number) => planStageBatch(state([], [['2026-11-05', ago(age)]]), NOW, new Set()).days;
    expect(at(REASK_DELAY_MS - 1000)).toEqual([]);
    expect(at(REASK_DELAY_MS - 1)).toEqual([]);
    expect(at(REASK_DELAY_MS)).toEqual(['2026-11-05']);
    expect(at(REASK_DELAY_MS + 60_000)).toEqual(['2026-11-05']);
  });

  it('a day refused in this run is not asked again in it, whatever the clock says', () => {
    const b = planStageBatch(state([], [['2026-11-05', ago(5 * REASK_DELAY_MS)], ['2026-11-06', ago(5 * REASK_DELAY_MS)]]),
      NOW, new Set(['2026-11-05']));
    expect(b.days).toEqual(['2026-11-06']);
  });

  it('a time that does not read is not due', () => {
    expect(planStageBatch(state([], [['2026-11-05', 'not a time']]), NOW, new Set()).days).toEqual([]);
  });

  it('new and re-asked days share one batch of thirty', () => {
    const fresh = Array.from({ length: 25 }, (_, i) => addDaysIso('2026-10-01', i));
    const reask = Array.from({ length: 10 }, (_, i): [string, string] => [addDaysIso('2026-09-01', i), ago(2 * REASK_DELAY_MS)]);
    const b = planStageBatch(state(fresh, reask), NOW, new Set());
    expect(b.days).toHaveLength(STAGE_BATCH_DAYS);
    expect(b.days.slice(0, 25)).toEqual(fresh);
    expect(b.days.slice(25)).toEqual(reask.slice(0, 5).map(([d]) => d));
    expect(b.reasks).toBe(5);
  });

  it('the re-asks take turns: a day refused again goes to the back of the next batch', () => {
    // 31 days due, all staged at the same moment: the first batch is the 30 oldest days.
    const days = Array.from({ length: 31 }, (_, i) => addDaysIso('2026-09-01', i));
    const first = planStageBatch(state([], days.map((d): [string, string] => [d, ago(3 * REASK_DELAY_MS)])), NOW, new Set());
    expect(first.days).toEqual(days.slice(0, 30));
    // Those 30 are refused again, so staged later: the 31st now comes first.
    const second = planStageBatch(state([], days.map((d, i): [string, string] =>
      [d, ago(i < 30 ? 2 * REASK_DELAY_MS : 3 * REASK_DELAY_MS)])), NOW, new Set());
    expect(second.days[0]).toBe(days[30]);
    expect(second.days.slice(1)).toEqual(days.slice(0, 29));
    expect(second.reasks).toBe(30);
  });

  it('the order does not follow the order the database lists them in', () => {
    const b = planStageBatch(state([], [
      ['2026-11-07', ago(2 * REASK_DELAY_MS)], ['2026-11-09', ago(4 * REASK_DELAY_MS)],
      ['2026-11-05', ago(2 * REASK_DELAY_MS)], ['2026-11-08', ago(3 * REASK_DELAY_MS)],
    ]), NOW, new Set());
    expect(b.days).toEqual(['2026-11-09', '2026-11-08', '2026-11-05', '2026-11-07']);
  });

  it('the database orders its re-asks the same way (20261201140000)', () => {
    const sql = readFileSync(path.resolve(__dirname, '../../migrations/20261201140000_uber_history_reask_order.sql'), 'utf8');
    expect(sql).toContain('     ORDER BY d.pulled_at, d.day;');
    expect(sql).toContain('       ORDER BY b.k, b.at, b.d\n       LIMIT app_private.uber_history_stage_batch())');
    expect(sql).toMatch(/uber_history_reask_limit\(\)[\s\S]*?RETURN 24;/);
  });

  it('a day the database lists both as new and as a re-ask is a re-ask, asked once', () => {
    const b = planStageBatch(state(['2026-11-05', '2026-11-05'], [['2026-11-05', ago(2 * REASK_DELAY_MS)]]), NOW, new Set());
    expect(b.days).toEqual(['2026-11-05']);
    expect(b.reasks).toBe(1);
  });
});

describe('applyProbeAnswer', () => {
  const s0 = startMeasure(STAGE_END, null);
  it('an abort records nothing', () => {
    expect(applyProbeAnswer(s0, NEWEST, { ok: false, outcome: 'partner_unavailable' })).toBeNull();
    expect(s0.probes).toEqual([]);
  });
  it('a refused answer is recorded and counts as non-data', () => {
    const s = applyProbeAnswer(s0, NEWEST, { ok: false, outcome: 'partner_refused', reason: 'uber_error' })!;
    expect(s.probes).toEqual([{ monday: NEWEST, result: 'refused', drivers: 0 }]);
    expect(s.emptyRun).toBe(1);
  });
  it('an unmatched-only week is data', () => {
    const s = applyProbeAnswer(s0, NEWEST, { ok: true, drivers: [], unmatched: [{} as never] })!;
    expect(s.oldestData).toBe(NEWEST);
    expect(s.emptyRun).toBe(0);
  });
});

describe('stageInOrder: the breaker', () => {
  const days = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06'];

  /** Stage `days` with one answer per day; returns the days handed to the stager and the end. */
  async function run(answers: StagedDay[], breaker = { refusedInARow: 0 }) {
    const staged: string[] = [];
    const end = await stageInOrder(days.slice(0, answers.length), breaker, async (day) => {
      staged.push(day);
      return answers[staged.length - 1];
    });
    return { staged, end, breaker };
  }

  it('the limit is three', () => {
    expect(REFUSED_DAYS_IN_A_ROW_LIMIT).toBe(3);
  });

  it('four refused days in a row stage three, then the run stops for the company', async () => {
    const r = await run(['incomplete', 'incomplete', 'incomplete', 'incomplete']);
    expect(r.staged).toEqual(days.slice(0, 3));
    expect(r.end).toBe('tripped');
  });

  it('a day with data or an empty day resets the count', async () => {
    const r = await run(['incomplete', 'incomplete', 'complete', 'incomplete', 'incomplete']);
    expect(r.staged).toEqual(days);
    expect(r.end).toBe('continue');
    expect(r.breaker.refusedInARow).toBe(2);
  });

  it('the count carries over between batches of one run', async () => {
    const breaker = { refusedInARow: 2 };
    const r = await run(['incomplete', 'complete'], breaker);
    expect(r.staged).toEqual(days.slice(0, 1));
    expect(r.end).toBe('tripped');
  });

  it('re-asks count like any other day: three refused re-asks open the breaker', async () => {
    // planStageBatch puts re-asks after the new days; the breaker does not tell them apart.
    const r = await run(['complete', 'incomplete', 'incomplete', 'incomplete', 'complete']);
    expect(r.staged).toEqual(days.slice(0, 4));
    expect(r.end).toBe('tripped');
  });

  it('a day the database would not stage (an applied week) neither counts nor resets', async () => {
    const r = await run(['incomplete', 'incomplete', 'skipped', 'incomplete', 'complete']);
    expect(r.staged).toEqual(days.slice(0, 4));
    expect(r.end).toBe('tripped');
  });

  it('a stop ends the batch at once and is not counted', async () => {
    const r = await run(['incomplete', 'stop', 'incomplete']);
    expect(r.staged).toEqual(days.slice(0, 2));
    expect(r.end).toBe('stop');
    expect(r.breaker.refusedInARow).toBe(1);
  });
});
