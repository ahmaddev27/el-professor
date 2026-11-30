import { describe, expect, it, vi } from 'vitest';

const reads = vi.hoisted(() => ({ fail: false, uber: 1500, manual: 2, ranges: [] as Array<[number, number]> }));

vi.mock('./supabase', () => {
  const chain = () => {
    let source: 'uber' | 'manual' = 'manual';
    const b: Record<string, unknown> = {
      select: () => b,
      not: () => b,
      eq: () => { source = 'uber'; return b; },
      is: () => b,
      order: () => b,
      range: (from: number, to: number) => {
        reads.ranges.push([from, to]);
        const total = source === 'uber' ? reads.uber : reads.manual;
        const n = Math.max(0, Math.min(to + 1, total) - from);
        const row = source === 'uber'
          ? { source_period_start: '2026-10-01', source_period_end: '2026-10-01' } : { date: '2026-10-02' };
        return Promise.resolve(reads.fail
          ? { data: null, error: { message: 'boom' } }
          : { data: Array.from({ length: n }, () => row), error: null });
      },
    };
    return b;
  };
  return { supabase: { from: () => chain() } };
});

import { refusal, supabaseBackfillDeps } from './uberBackfillDeps';

describe('the stored state is read in pages', () => {
  it('reads past 1000 rows, so a long history is never cut short', async () => {
    reads.fail = false;
    reads.ranges.length = 0;
    const state = await supabaseBackfillDeps(() => false).readState();
    expect(state?.uberPeriods).toHaveLength(1500);
    expect(state?.manualDates).toHaveLength(2);
    expect(reads.ranges).toContainEqual([1000, 1999]);
  });

  it('answers null when a read fails, never an empty state', async () => {
    reads.fail = true;
    expect(await supabaseBackfillDeps(() => false).readState()).toBeNull();
  });
});

describe('a refusal keeps the reason the edge function named', () => {
  it('carries the fixed problem code beside the sentence', () => {
    expect(refusal({ ok: false, reason: 'partner_malformed', problem: 'amount_invalid' }))
      .toEqual({ ok: false, reason: 'inc.uber.err.partnerMalformed', detail: 'amount_invalid' });
    expect(refusal({ ok: false, reason: 'partner_malformed', problem: 'driver_duplicated' }))
      .toMatchObject({ detail: 'driver_duplicated' });
  });

  it('shows a different code for a different cause, so the two can be told apart', () => {
    const a = refusal({ reason: 'partner_malformed', problem: 'amount_invalid' });
    const b = refusal({ reason: 'partner_malformed', problem: 'range_mismatch' });
    expect(a).not.toEqual(b);
  });

  it('drops a problem that is not a fixed code, and a refusal without one stays as it was', () => {
    expect(refusal({ reason: 'partner_malformed', problem: 'Bearer abc <script>' }))
      .toEqual({ ok: false, reason: 'inc.uber.err.partnerMalformed' });
    expect(refusal({ reason: 'partner_unavailable' }))
      .toEqual({ ok: false, reason: 'inc.uber.err.partnerUnavailable' });
  });
});
