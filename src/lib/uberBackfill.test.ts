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
  income: Array<{ start: string; end: string; key?: string }>;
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
  /** Reidey's newer answer: an earner it cannot place, with figures and an Uber uuid. */
  pricedEarner: { value: boolean };
  negativePromotion: { value: boolean };
  negativeCash: { value: boolean };
  resolveCalls: Array<Array<{ externalDriverId: string; name: string }>>;
  resolveAnswer: { value: 'created' | 'skipped' | 'refused' };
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
    pricedEarner: { value: false },
    negativePromotion: { value: false },
    negativeCash: { value: false },
    resolveCalls: [] as World['resolveCalls'],
    resolveAnswer: { value: 'created' as World['resolveAnswer']['value'] },
  };
  const driver = (fare: number) => ({
    externalDriverId: '7', uberDriverUuid: null, name: 'Anna', fareCents: fare,
    promotionCents: 0, tipsCents: 0, cashCents: 0, netOutstandingCents: 0, trips: 1, differenceCents: 0,
  });
  const deps: BackfillDeps = {
    now: () => NOW,
    readState: async () => w.stateReadable.value
      ? { uberPeriods: income.map(r => ({ start: r.start, end: r.end })), manualDates: [...w.manual.value] }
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
        const priced = w.pricedEarner.value && fare > 0 ? [{
          name: ' Former Driver ', uberDriverUuid: 'U-9', trips: 1,
          fareCents: 700, promotionCents: 0, tipsCents: 0, cashCents: 0,
        }] : [];
        return { segment: seg, drivers: fare > 0 ? [d] : [], unmatched: priced };
      });
      const noLink = w.unlinked.value && !w.linkMade.value;
      const links: Record<string, { driverId: string; driverName: string }> = noLink ? {} : { '7': { driverId: 'd1', driverName: 'Anna' } };
      const unmatched = [
        ...w.unmatched.value.map(name => ({
          name, uberDriverUuid: null, trips: w.unmatchedTrips.value,
          fareCents: null, promotionCents: null, tipsCents: null, cashCents: null,
        })),
        ...weeks.flatMap(wk => wk.unmatched).slice(0, 1),
      ];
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
      for (const r of rows) income.push({ start: r.period_start, end: r.period_end, key: r.external_driver_id });
      return { ok: true, inserted: rows.length };
    },
    sleep: async () => {},
    shouldStop: () => w.stop.value,
  };
  return { deps, income, pulls, ...w };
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

  it('books a priced earner without a driver, day by day, and reports no gap (02.12.2026)', async () => {
    const x = world();
    x.pricedEarner.value = true;
    const out = await runEarningsBackfill(x.deps);
    const days = diffDaysIso(DATA_START, THROUGH) + 1;
    const earner = x.income.filter(r => r.key === 'uber:u-9');
    expect(earner).toHaveLength(days);
    expect(earner.every(r => r.start === r.end)).toBe(true);
    expect(x.income.filter(r => r.key === '7')).toHaveLength(days);
    expect(out.status).toBe('done');
    expect((out as { unmatched: unknown[] }).unmatched).toHaveLength(0);
    // Nothing is created or linked for them.
    expect(x.resolveCalls).toHaveLength(0);
  });

  it('an earner Reidey sends without figures stays the gap, beside a priced one', async () => {
    const x = world();
    x.pricedEarner.value = true;
    x.unmatched.value = ['Nobody Known'];
    const out = await runEarningsBackfill(x.deps);
    expect(out.status).toBe('gap');
    expect((out as { unmatched: Array<{ name: string }> }).unmatched.map(u => u.name)).toEqual(['Nobody Known']);
    expect(x.income.some(r => r.key === 'uber:u-9')).toBe(true);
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
