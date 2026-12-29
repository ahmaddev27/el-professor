import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Task 01 (03.12.2026), the loader half: what `loadDriverNotes` asks the
 * database for. An ANALYSIS file that pins today's query; it changes no product
 * code. The client is replaced by a recorder, so this proves the query's shape,
 * not what RLS answers.
 */

type Call = [string, ...unknown[]];
const state = vi.hoisted(() => ({
  calls: [] as Call[][],
  pages: [] as { data: unknown[] | null; error: { message: string } | null }[],
}));

vi.mock('./supabase', () => {
  const from = (table: string) => {
    const chain: Call[] = [['from', table]];
    state.calls.push(chain);
    const builder: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'or', 'order']) {
      builder[m] = (...args: unknown[]) => { chain.push([m, ...args]); return builder; };
    }
    builder.range = (...args: unknown[]) => {
      chain.push(['range', ...args]);
      return Promise.resolve(state.pages.shift() ?? { data: [], error: null });
    };
    return builder;
  };
  return { supabase: { from } };
});

const { loadDriverNotes } = await import('./simulationInputsClient');

const COMPANY = '00000000-0000-4000-8000-0000000000c1';
const row = (id: string, driver: string, extra: Record<string, unknown> = {}) => ({
  id, driver_id: driver, note_type: 'sick', note_text: 'Testnotiz', note_planning_behavior: 'exclude_from_plan',
  is_full_day: true, start_date: '2026-09-07', end_date: '2026-09-11', note_date: '2026-09-01T08:00:00+00:00',
  start_time: null, end_time: null, car_id: null, ...extra,
});

beforeEach(() => {
  state.calls = [];
  state.pages = [];
});

describe('loadDriverNotes: the query', () => {
  it('reads driver_notes of one company, drops neutral notes in the query, and bounds the end date from below only', async () => {
    state.pages = [{ data: [], error: null }];
    await loadDriverNotes(COMPANY, '2026-08-25');
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual([
      ['from', 'driver_notes'],
      ['select', 'id, driver_id, note_type, note_text, note_planning_behavior, is_full_day, start_date, end_date, note_date, start_time, end_time, car_id, ride_start_at, verification_status, latitude, longitude'],
      ['eq', 'company_id', COMPANY],
      ['neq', 'note_planning_behavior', 'neutral'],
      ['or', 'end_date.is.null,end_date.gte.2026-08-25'],
      ['order', 'id', { ascending: true }],
      ['range', 0, 999],
    ]);
  });

  it('selects verification_status for the simulator (a rejected note no longer blocks), and still not occurred_at or reported_at', async () => {
    state.pages = [{ data: [], error: null }];
    await loadDriverNotes(COMPANY, '2026-08-25');
    const select = String(state.calls[0].find(c => c[0] === 'select')![1]);
    expect(select).toContain('verification_status');
    for (const col of ['occurred_at', 'reported_at']) expect(select).not.toContain(col);
    expect(select).toContain('car_id');
  });

  it('there is no upper date bound: a note that starts after the month is fetched too', async () => {
    state.pages = [{ data: [row('n-oct', 'd1', { start_date: '2026-10-05', end_date: '2026-10-09' })], error: null }];
    const map = await loadDriverNotes(COMPANY, '2026-08-25');
    expect(map.get('d1')!.map(n => n.id)).toEqual(['n-oct']);
    expect(state.calls[0].some(c => c[0] === 'lte' || c[0] === 'lt')).toBe(false);
  });

  it('keys the rows by driver_id and carries car_id on the object untouched', async () => {
    state.pages = [{ data: [row('n1', 'd1', { car_id: 'car-1' }), row('n2', 'd2'), row('n3', 'd1')], error: null }];
    const map = await loadDriverNotes(COMPANY, '2026-08-25');
    expect([...map.keys()]).toEqual(['d1', 'd2']);
    expect(map.get('d1')!.map(n => n.id)).toEqual(['n1', 'n3']);
    expect((map.get('d1')![0] as unknown as { car_id: string }).car_id).toBe('car-1');
  });

  it('pages past 1000 rows and throws on an error instead of returning "no notes"', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => row(`n${i}`, 'd1'));
    state.pages = [{ data: full, error: null }, { data: [row('n-last', 'd2')], error: null }];
    const map = await loadDriverNotes(COMPANY, '2026-08-25');
    expect(state.calls.map(c => c.find(x => x[0] === 'range'))).toEqual([['range', 0, 999], ['range', 1000, 1999]]);
    expect(map.get('d1')).toHaveLength(1000);
    expect(map.get('d2')).toHaveLength(1);

    state.calls = [];
    state.pages = [{ data: null, error: { message: 'permission denied' } }];
    await expect(loadDriverNotes(COMPANY, '2026-08-25')).rejects.toThrow('permission denied');
  });
});
