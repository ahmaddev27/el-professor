import { describe, expect, it } from 'vitest';
import { addDaysIso, diffDaysIso, mondayOf, splitIntoDays } from '../../supabase/functions/_shared/uber-earnings-core';
import { runEarningsBackfill, type BackfillDeps, type PullResult } from './uberBackfill';
import { overallStatus, runFleetImport } from './partnerFleetImport';

// 15.10.2026 midday Berlin: the last completed operating day is 14.10.2026.
const NOW = new Date('2026-10-15T10:00:00Z');
const THROUGH = '2026-10-14';
const DATA_START = '2026-04-08'; // a Wednesday: its Monday is 2026-04-06

interface World {
  deps: BackfillDeps;
  income: Array<{ start: string; end: string }>;
  pulls: Array<{ from: string; to: string; gran: string }>;
  failWriteAt: { value: string | null };
  stop: { value: boolean };
  manual: { value: string[] };
  stateReadable: { value: boolean };
  unlinked: { value: boolean };
  /** Once the database has linked the earner, the next pull carries the link. */
  linkMade: { value: boolean };
  unmatched: { value: string[] };
  unmatchedTrips: { value: number | null };
  negativePromotion: { value: boolean };
  negativeCash: { value: boolean };
  resolveCalls: Array<Array<{ externalDriverId: string; name: string }>>;
  resolveAnswer: { value: 'created' | 'skipped' | 'refused' };
  /** Multi-day rows the database holds, with the partner's driver id. */
  weekly: Array<{ start: string; end: string; driverKey: string }>;
  splitCalls: Array<{ from: string; to: string; keys: string[]; days: string[] }>;
  splitAnswer: { value: 'ok' | 'refused' | 'corrected' };
}

function world(dataStart: string | null = DATA_START): World {
  const income: World['income'] = [];
  const pulls: World['pulls'] = [];
  const w = {
    failWriteAt: { value: null as string | null },
    stop: { value: false },
    manual: { value: [] as string[] },
    stateReadable: { value: true },
    unlinked: { value: false },
    linkMade: { value: false },
    unmatched: { value: [] as string[] },
    unmatchedTrips: { value: null as number | null },
    negativePromotion: { value: false },
    negativeCash: { value: false },
    resolveCalls: [] as World['resolveCalls'],
    resolveAnswer: { value: 'created' as World['resolveAnswer']['value'] },
    weekly: [] as World['weekly'],
    splitCalls: [] as World['splitCalls'],
    splitAnswer: { value: 'ok' as World['splitAnswer']['value'] },
  };
  const driver = (fare: number) => ({
    externalDriverId: '7', uberDriverUuid: null, name: 'Anna', fareCents: fare,
    promotionCents: 0, tipsCents: 0, cashCents: 0, netOutstandingCents: 0, trips: 1, differenceCents: 0,
  });
  const deps: BackfillDeps = {
    now: () => NOW,
    readState: async () => w.stateReadable.value
      ? {
        uberPeriods: [...income, ...w.weekly].map(r => ({ start: r.start, end: r.end })),
        manualDates: [...w.manual.value],
        weeklyRows: w.weekly.map(r => ({ ...r })),
      }
      : null,
    pull: async (from, to, gran): Promise<PullResult> => {
      pulls.push({ from, to, gran });
      const segs = gran === 'day'
        ? (splitIntoDays(from, to) as { ok: true; value: Array<{ from: string; to: string; monday: string }> }).value
        : [{ from, to, monday: mondayOf(from) }];
      const weeks = segs.map(seg => {
        let fare = 0;
        for (let d = seg.from; diffDaysIso(d, seg.to) >= 0; d = addDaysIso(d, 1)) {
          if (dataStart !== null && d >= dataStart) fare += 1000;
        }
        const d = driver(fare);
        if (w.negativePromotion.value) d.promotionCents = -500;
        if (w.negativeCash.value) d.cashCents = -500;
        return { segment: seg, drivers: fare > 0 ? [d] : [] };
      });
      const noLink = w.unlinked.value && !w.linkMade.value;
      const links: Record<string, { driverId: string; driverName: string }> = noLink ? {} : { '7': { driverId: 'd1', driverName: 'Anna' } };
      const unmatched = w.unmatched.value.map(name => ({ name, uberDriverUuid: null, trips: w.unmatchedTrips.value }));
      return { ok: true, weeks, links, unmatched };
    },
    resolve: async earners => {
      w.resolveCalls.push(earners);
      if (w.resolveAnswer.value === 'refused') return { ok: false, reason: 'inc.uber.err.notAuthorized' };
      if (w.resolveAnswer.value === 'skipped') return { ok: true, created: [], linked: [], skipped: earners.map(e => e.name) };
      w.linkMade.value = true;
      return { ok: true, created: earners.map(e => e.name), linked: [], skipped: [] };
    },
    write: async rows => {
      const start = rows.map(r => r.period_start).sort().reverse()[0] as string;
      if (w.failWriteAt.value !== null && start >= w.failWriteAt.value) {
        return { ok: false, reason: 'inc.uber.err.partnerUnavailable' };
      }
      for (const r of rows) income.push({ start: r.period_start, end: r.period_end });
      return { ok: true, inserted: rows.length };
    },
    splitWeek: async (from, to, rows) => {
      w.splitCalls.push({
        from, to, keys: [...new Set(rows.map(r => r.external_driver_id))], days: rows.map(r => r.period_start),
      });
      if (w.splitAnswer.value === 'refused') return { ok: false, reason: 'inc.uber.err.notAuthorized' };
      const before = { umsatz: 5000, aktionen: 0, trinkgeld: 0, bargeld: 0 };
      const after = { ...before, umsatz: w.splitAnswer.value === 'corrected' ? 4500 : 5000 };
      w.weekly = w.weekly.filter(r => !(r.start === from && r.end === to));
      for (const r of rows) income.push({ start: r.period_start, end: r.period_end });
      return { ok: true, deleted: 1, inserted: rows.length, before, after };
    },
    sleep: async () => {},
    shouldStop: () => w.stop.value,
  };
  return { deps, income, pulls, ...w, get weekly() { return w.weekly; } } as World;
}

describe('runEarningsBackfill', () => {
  it('finds the start from the data and imports every day through the last completed one', async () => {
    const x = world();
    const out = await runEarningsBackfill(x.deps);
    const days = diffDaysIso(DATA_START, THROUGH) + 1;
    // Probing starts at the Monday of the oldest week holding earnings.
    expect(out).toMatchObject({ status: 'done', from: '2026-04-06', to: THROUGH, resumed: false });
    expect(x.income.length).toBe(days);
    expect(x.income.every(r => r.start === r.end)).toBe(true);
    expect(x.income.map(r => r.start).sort()[0]).toBe(DATA_START);
    // No request covers more than three days, and weekly probes only ask one week.
    expect(x.pulls.filter(p => p.gran === 'day').every(p => diffDaysIso(p.from, p.to) < 3)).toBe(true);
    expect(x.pulls.filter(p => p.gran === 'week').every(p => diffDaysIso(p.from, p.to) <= 6)).toBe(true);
  });

  it('resumes after a failure from the last day that is in the table, not from the start', async () => {
    const x = world();
    x.failWriteAt.value = '2026-07-01';
    const first = await runEarningsBackfill(x.deps);
    expect(first.status).toBe('failed');
    const written = x.income.length;
    expect(written).toBeGreaterThan(0);
    const lastDone = x.income.map(r => r.end).sort().reverse()[0] as string;
    expect(first).toMatchObject({ status: 'failed', reason: 'inc.uber.err.partnerUnavailable' });
    expect(lastDone < '2026-07-01').toBe(true);

    x.failWriteAt.value = null;
    x.pulls.length = 0;
    const second = await runEarningsBackfill(x.deps);
    expect(second).toMatchObject({ status: 'done', resumed: true });
    const dayPulls = x.pulls.filter(p => p.gran === 'day');
    expect(dayPulls[0].from).toBe(addDaysIso(lastDone, 1)); // nothing already imported is asked again
    const keys = x.income.map(r => r.start);
    expect(new Set(keys).size).toBe(keys.length); // no day twice
    expect(keys.length).toBe(diffDaysIso(DATA_START, THROUGH) + 1);
  });

  it('says it is up to date when a second click finds nothing new', async () => {
    const x = world();
    await runEarningsBackfill(x.deps);
    x.pulls.length = 0;
    const again = await runEarningsBackfill(x.deps);
    expect(again).toMatchObject({ status: 'done', days: 0, resumed: true, manualSkipped: [] });
    // Only the backward probe for older data runs; no day piece is asked.
    expect(x.pulls.filter(p => p.gran === 'day')).toHaveLength(0);
  });

  it('does not start on a company that already has hand-typed income', async () => {
    const x = world();
    x.manual.value = ['2026-05-04', '2026-05-05', '2026-05-06'];
    const out = await runEarningsBackfill(x.deps);
    expect(out).toEqual({ status: 'unavailable', reason: 'import.earnings.manualExists' });
    expect(x.pulls).toHaveLength(0);
  });

  it('treats an unreadable income table as a failure, never as an empty one', async () => {
    const x = world();
    x.stateReadable.value = false;
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'failed', reason: 'import.earnings.stateUnreadable' });
    expect(x.pulls).toHaveLength(0);
  });

  it('reports nothing when Uber holds no earnings at all', async () => {
    const x = world(null);
    expect(await runEarningsBackfill(x.deps)).toEqual({ status: 'nothing' });
    expect(x.income).toHaveLength(0);
  });

  it('gives an unlinked earner a named home and carries on, reporting the driver it made', async () => {
    const x = world();
    x.unlinked.value = true;
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'done', created: ['Anna'], linked: [] });
    // One call: the link it made is in every later pull, so Anna is created once.
    expect(x.resolveCalls).toEqual([[{ externalDriverId: '7', name: 'Anna' }]]);
    expect(x.income).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
  });

  it('stops, names the earner and writes nothing when no driver can be made for them', async () => {
    const x = world();
    x.unlinked.value = true;
    x.resolveAnswer.value = 'skipped';
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'failed', reason: 'import.earnings.unresolved', detail: 'Anna', through: null });
    expect(x.income).toHaveLength(0);
  });

  it('stops on a refused resolve with that reason, writing nothing', async () => {
    const x = world();
    x.unlinked.value = true;
    x.resolveAnswer.value = 'refused';
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'failed', reason: 'inc.uber.err.notAuthorized', through: null });
    expect(x.income).toHaveLength(0);
  });

  it('writes every matched earner\'s rows although an unmatched earner exists', async () => {
    const x = world();
    x.unmatched.value = ['Nobody Known'];
    await runEarningsBackfill(x.deps);
    // Only the income table is read here: whether the rows arrived, not what was reported.
    expect(x.income).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
  });

  it('names the unmatched earner on the result, and a gap is not a clean success', async () => {
    const x = world();
    x.unmatched.value = ['Nobody Known'];
    const out = await runEarningsBackfill(x.deps);
    expect(out.status).toBe('gap');
    expect(out).toMatchObject({ unmatched: [{ name: 'Nobody Known', uberDriverUuid: null }] });
    // Resolving unlinked earners is a different path and is not touched by a gap.
    expect(x.resolveCalls).toHaveLength(0);
    expect(overallStatus([{ scope: 'earnings', earnings: out }])).toBe('partial');
  });

  it('sums an unmatched earner\'s trips over the pieces and keeps them when a later piece fails', async () => {
    const x = world();
    x.unmatched.value = ['Nobody Known'];
    x.unmatchedTrips.value = 2;
    x.failWriteAt.value = '2026-07-01';
    const out = await runEarningsBackfill(x.deps);
    expect(out.status).toBe('failed');
    const gap = (out as { unmatched: Array<{ trips: number | null }> }).unmatched;
    expect(gap).toHaveLength(1);
    expect(gap[0].trips).toBeGreaterThan(2); // more than one piece named them
  });

  it('stores a negative promotion as a row, so the day is complete and nothing is listed', async () => {
    const x = world();
    x.negativePromotion.value = true;
    const out = await runEarningsBackfill(x.deps);
    const days = diffDaysIso(DATA_START, THROUGH) + 1;
    expect(x.income).toHaveLength(days * 2); // the fare and the clawed-back promotion
    expect(out.status).toBe('done');
    expect((out as { skipped: unknown[] }).skipped).toHaveLength(0);
  });

  it('imports the day despite a negative CASH figure and lists it, so it is never dropped quietly', async () => {
    const x = world();
    x.negativeCash.value = true;
    const out = await runEarningsBackfill(x.deps);
    // The other figures of the day are written: the sign no longer loses the day.
    expect(x.income).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
    expect(out.status).toBe('gap');
    const skipped = (out as { skipped: Array<{ type: string; cents: number; day: string }> }).skipped;
    expect(skipped).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
    expect(skipped[0]).toMatchObject({ type: 'bargeld', cents: -500, day: DATA_START });
  });

  it('keeps the drivers it created in the report when a later piece fails', async () => {
    const x = world();
    x.unlinked.value = true;
    x.failWriteAt.value = '2026-07-01';
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'failed', created: ['Anna'] });
  });

  it('can be stopped between pieces and then resumed', async () => {
    const x = world();
    let pieces = 0;
    const inner = x.deps.write;
    x.deps.write = async rows => { pieces++; if (pieces === 3) x.stop.value = true; return inner(rows); };
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'stopped' });
    x.stop.value = false;
    expect(await runEarningsBackfill(x.deps)).toMatchObject({ status: 'done', resumed: true });
  });
});

const seedDays = (x: World, from: string, to: string) => {
  for (let d = from; d <= to; d = addDaysIso(d, 1)) x.income.push({ start: d, end: d });
};
const dayPulls = (x: World) => x.pulls.filter(p => p.gran === 'day');
const storedDays = (x: World) => x.income.map(r => r.start).sort();

describe('runEarningsBackfill with rows from the daily job', () => {
  it('imports the whole older history when only the last seven days are stored', async () => {
    const x = world();
    seedDays(x, '2026-10-08', THROUGH);
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'done', resumed: true, from: '2026-04-06', to: THROUGH });
    expect(out.status === 'done' && out.days).toBeGreaterThan(0);
    // Nothing after the oldest stored day is asked, and nothing is stored twice.
    expect(dayPulls(x).every(p => p.to <= '2026-10-07')).toBe(true);
    const days = storedDays(x);
    expect(new Set(days).size).toBe(days.length);
    expect(days).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
  });

  it('fills a hole in the middle and asks about nothing else', async () => {
    const x = world();
    await runEarningsBackfill(x.deps);
    const kept = x.income.filter(r => r.start < '2026-06-01' || r.start > '2026-06-10');
    x.income.splice(0, x.income.length, ...kept);
    x.pulls.length = 0;
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'done', days: 10, rows: 10 });
    expect(dayPulls(x).every(p => p.from >= '2026-06-01' && p.to <= '2026-06-10')).toBe(true);
    expect(storedDays(x)).toHaveLength(diffDaysIso(DATA_START, THROUGH) + 1);
  });

  it('does not import again what a weekly row already covers', async () => {
    const x = world();
    x.income.push({ start: '2026-10-05', end: '2026-10-11' });
    seedDays(x, '2026-10-12', THROUGH);
    await runEarningsBackfill(x.deps);
    expect(dayPulls(x).every(p => p.to < '2026-10-05')).toBe(true);
    expect(x.income.filter(r => r.start >= '2026-10-05' && r.start !== r.end)).toHaveLength(1);
  });

  it('leaves a hole alone when a hand-typed row sits in its week, and imports the others', async () => {
    const x = world();
    await runEarningsBackfill(x.deps);
    const gone = (r: { start: string }) =>
      (r.start >= '2026-06-01' && r.start <= '2026-06-03') || (r.start >= '2026-08-10' && r.start <= '2026-08-12');
    x.income.splice(0, x.income.length, ...x.income.filter(r => !gone(r)));
    x.manual.value = ['2026-06-05']; // the Friday of the first hole's business week
    x.pulls.length = 0;
    const out = await runEarningsBackfill(x.deps);
    expect(out).toMatchObject({ status: 'gap', manualSkipped: [{ from: '2026-06-01', to: '2026-06-03' }], days: 3, rows: 3 });
    expect(storedDays(x).filter(d => d >= '2026-06-01' && d <= '2026-06-03')).toHaveLength(0);
    expect(storedDays(x).filter(d => d >= '2026-08-10' && d <= '2026-08-12')).toHaveLength(3);
    expect(dayPulls(x).every(p => p.from >= '2026-08-10')).toBe(true);
    expect(overallStatus([{ scope: 'earnings', earnings: out }])).toBe('partial');
  });

  it('fails the run when the coverage cannot be read', async () => {
    const x = world();
    seedDays(x, '2026-10-08', THROUGH);
    x.stateReadable.value = false;
    expect(await runEarningsBackfill(x.deps)).toMatchObject({ status: 'failed', reason: 'import.earnings.stateUnreadable' });
    expect(x.pulls).toHaveLength(0);
  });
});

describe('the fleet import with the earnings leg', () => {
  const ok = { data: { ok: true, seen: 1 }, error: null };
  const rpc = { data: { ok: true, created: 1, linked: 0, skipped: [] }, error: null };

  it('is not a success when earnings stopped halfway, and keeps the other legs', async () => {
    const x = world();
    x.failWriteAt.value = '2026-07-01';
    const out = await runFleetImport(
      { pull: async () => ok, importRpc: async () => rpc },
      report => runEarningsBackfill(x.deps, report),
    );
    expect(out.map(o => o.scope)).toEqual(['drivers', 'vehicles', 'earnings']);
    expect(overallStatus(out)).toBe('partial');
  });

  it('is a success when all three legs finish', async () => {
    const x = world();
    const out = await runFleetImport(
      { pull: async () => ok, importRpc: async () => rpc },
      report => runEarningsBackfill(x.deps, report),
    );
    expect(overallStatus(out)).toBe('success');
  });
});

describe('runEarningsBackfill: weekly rows become day rows', () => {
  function withWeek() {
    const x = world();
    x.weekly.push({ start: '2026-10-05', end: '2026-10-07', driverKey: '7' });
    for (let d = '2026-10-08'; d <= THROUGH; d = addDaysIso(d, 1)) x.income.push({ start: d, end: d });
    return x;
  }
  const splitOf = (o: unknown) => (o as { split: { converted: number; kept: Array<{ reason: string }>; changed: unknown[] } }).split;

  it('pulls the stretch by day in pieces of at most three days and splits it in one call', async () => {
    const x = withWeek();
    const out = await runEarningsBackfill(x.deps);
    expect(x.splitCalls).toEqual([{ from: '2026-10-05', to: '2026-10-07', keys: ['7'], days: ['2026-10-05', '2026-10-06', '2026-10-07'] }]);
    expect(x.pulls.filter(p => p.gran === 'day' && p.from === '2026-10-05')).toEqual([{ from: '2026-10-05', to: '2026-10-07', gran: 'day' }]);
    expect(splitOf(out)).toMatchObject({ converted: 1, kept: [], changed: [] });
  });

  it('reports a figure Uber corrected, with before and after', async () => {
    const x = withWeek();
    x.splitAnswer.value = 'corrected';
    const out = await runEarningsBackfill(x.deps);
    expect(splitOf(out).changed).toHaveLength(1);
  });

  it('keeps a refused stretch, reports it and goes on with the holes', async () => {
    const x = withWeek();
    x.splitAnswer.value = 'refused';
    const out = await runEarningsBackfill(x.deps);
    expect(splitOf(out)).toMatchObject({ converted: 0, kept: [{ reason: 'inc.uber.err.notAuthorized' }] });
    expect(x.weekly).toHaveLength(1);
    expect(x.income.some(r => r.start < '2026-10-05')).toBe(true);
    expect(out).not.toMatchObject({ status: 'done', split: { kept: [] } });
  });

  it('keeps the weekly row of a driver Uber sent no days for', async () => {
    const x = withWeek();
    x.weekly.push({ start: '2026-10-05', end: '2026-10-07', driverKey: '99' });
    const out = await runEarningsBackfill(x.deps);
    expect(x.splitCalls[0]!.keys).toEqual(['7']);
    expect(splitOf(out).kept.map(k => k.reason)).toEqual(['import.earnings.split.someDrivers']);
  });

  it('keeps a stretch whose drivers Uber sent nothing for, and makes no call', async () => {
    const x = world();
    x.weekly.push({ start: '2026-10-05', end: '2026-10-07', driverKey: '99' });
    for (let d = '2026-10-08'; d <= THROUGH; d = addDaysIso(d, 1)) x.income.push({ start: d, end: d });
    const out = await runEarningsBackfill(x.deps);
    expect(x.splitCalls).toEqual([]);
    expect(splitOf(out).kept.map(k => k.reason)).toEqual(['import.earnings.split.noDays']);
  });

  it('leaves a stretch that is not finished or not one week untouched, without a call', async () => {
    const x = world();
    x.weekly.push({ start: '2026-10-12', end: '2026-10-15', driverKey: '7' }, { start: '2026-10-01', end: '2026-10-07', driverKey: '7' });
    for (let d = '2026-10-08'; d <= '2026-10-11'; d = addDaysIso(d, 1)) x.income.push({ start: d, end: d });
    const out = await runEarningsBackfill(x.deps);
    expect(x.splitCalls).toEqual([]);
    expect(splitOf(out).kept.map(k => k.reason).sort()).toEqual(['import.earnings.split.notFinished', 'import.earnings.split.notOneWeek']);
  });

  it('stops between stretches and leaves the newer ones as they were', async () => {
    const x = withWeek();
    x.weekly.push({ start: '2026-09-28', end: '2026-09-30', driverKey: '7' });
    const sleep = x.deps.sleep;
    x.deps.sleep = async ms => { x.stop.value = true; await sleep(ms); };
    await runEarningsBackfill(x.deps);
    expect(x.splitCalls.map(c => c.from)).toEqual(['2026-09-28']);
    expect(x.weekly.map(r => r.start)).toEqual(['2026-10-05']);
  });
});

describe('splitIntoDays', () => {
  it('cuts into single days and refuses more than three', () => {
    expect(splitIntoDays('2026-10-11', '2026-10-13')).toEqual({
      ok: true,
      value: [
        { from: '2026-10-11', to: '2026-10-11', monday: '2026-10-05' },
        { from: '2026-10-12', to: '2026-10-12', monday: '2026-10-12' },
        { from: '2026-10-13', to: '2026-10-13', monday: '2026-10-12' },
      ],
    });
    expect(splitIntoDays('2026-10-01', '2026-10-04')).toEqual({ ok: false, problem: 'range_too_long' });
    expect(splitIntoDays('2026-10-04', '2026-10-01')).toEqual({ ok: false, problem: 'invalid_range' });
  });
});
