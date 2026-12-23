import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FakeAnswer, FakeCall } from '../test-utils/fakeSupabase';

/**
 * The trips read behind "View" on an imported month. The screen mounts in "all
 * imports" mode, which reads every trip of the company page by page and can take
 * far longer than the one import a person then opens. The older answer must not
 * replace the newer one: the screen would show another month's rides under the
 * opened import's name, with the Fahrtenbuch download beside them.
 */

const world = vi.hoisted(() => ({
  /** The date bounds the reads asked for, with their values. */
  bounds: [] as string[],
  trips: (() => ({ data: [], error: null })) as (call: FakeCall) => unknown,
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  const fake = createFakeSupabase((call: FakeCall) => (
    call.table === 'fahrtenbuch_trips' ? world.trips(call) as FakeAnswer : { data: [], error: null }
  ));
  // The shared fake records a filter's column only; the month needs its values.
  type Method = (...args: unknown[]) => unknown;
  const recording = (builder: unknown): unknown => new Proxy(() => undefined, {
    get(_target, prop: string) {
      const own = (builder as Record<string, Method>)[prop];
      if (prop === 'then') return own;
      return (...args: unknown[]) => {
        if (prop === 'gte' || prop === 'lt') world.bounds.push(`${prop}:${args.join('=')}`);
        return recording(own(...args));
      };
    },
  });
  return { supabase: { ...fake.client, from: (table: string) => recording(fake.client.from(table)) } };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ effectiveCompanyId: 'company-1', companyScope: { isPlatformSession: false, readOnly: false } }),
}));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { useFahrtenbuch } = await import('./useFahrtenbuch');

type Api = ReturnType<typeof useFahrtenbuch>;

const trip = (id: string, trip_date: string) => ({ id, trip_date });
const isImportRead = (call: FakeCall) => call.filters.includes('eq:import_id');

/** An answer the test releases by hand. */
function held() {
  let release!: (answer: FakeAnswer) => void;
  const answer = new Promise<FakeAnswer>(resolve => { release = resolve; });
  return { answer, release };
}

async function mountHook() {
  const probe: { api: Api } = { api: undefined as unknown as Api };
  const Probe = () => { probe.api = useFahrtenbuch(); return null; };
  await act(async () => { create(createElement(Probe)); });
  return probe;
}

/** The screen's first read (all imports, December) is still running when the
 *  November import is opened and answered. */
async function openImportWhileAllIsLoading() {
  const slow = held();
  const fast = held();
  world.trips = call => (isImportRead(call) ? fast.answer : slow.answer);
  const probe = await mountHook();
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => { first = probe.api.fetchTrips(undefined, 12, 2026); });
  await act(async () => { second = probe.api.fetchTrips('imp-nov'); });
  return { probe, slow, fast, first, second };
}

const NOVEMBER = { data: [trip('n1', '2026-11-30')], error: null };
const DECEMBER = { data: [trip('d1', '2026-12-22')], error: null };

describe('fetchTrips: only the newest read is shown', () => {
  beforeEach(() => { world.trips = () => ({ data: [], error: null }); });

  it('keeps the opened import when the older read answers last', async () => {
    const run = await openImportWhileAllIsLoading();
    await act(async () => { run.fast.release(NOVEMBER); await run.second; });
    await act(async () => { run.slow.release(DECEMBER); await run.first; });
    expect(run.probe.api.trips.map(t => t.id)).toEqual(['n1']);
  });

  it('stays loading when the older read answers while the newer one runs', async () => {
    const run = await openImportWhileAllIsLoading();
    await act(async () => { run.slow.release(DECEMBER); await run.first; });
    expect(run.probe.api.loadingTrips).toBe(true);
    expect(run.probe.api.trips).toEqual([]);
    await act(async () => { run.fast.release(NOVEMBER); await run.second; });
    expect(run.probe.api.loadingTrips).toBe(false);
  });

  it('does not report the failure of a read nobody waits for', async () => {
    const run = await openImportWhileAllIsLoading();
    await act(async () => { run.fast.release(NOVEMBER); await run.second; });
    await act(async () => {
      run.slow.release({ data: null, error: { message: 'timeout' } });
      await expect(run.first).resolves.toBeUndefined();
    });
    expect(run.probe.api.trips.map(t => t.id)).toEqual(['n1']);
  });

  it('still throws the failure of the newest read', async () => {
    world.trips = () => ({ data: null, error: { message: 'timeout' } });
    const probe = await mountHook();
    await act(async () => {
      await expect(probe.api.fetchTrips('imp-nov')).rejects.toEqual({ message: 'timeout' });
    });
    expect(probe.api.loadingTrips).toBe(false);
  });

  it('loads an import of more than 1000 trips page by page', async () => {
    const all = Array.from({ length: 2300 }, (_, i) => trip(`t${i}`, '2026-11-30'));
    const pages: string[] = [];
    world.trips = call => {
      const from = Number(call.filters.find(f => f.startsWith('range:'))?.slice('range:'.length));
      pages.push(`range:${from}`);
      return { data: all.slice(from, from + 1000), error: null };
    };
    const probe = await mountHook();
    await act(async () => { await probe.api.fetchTrips('imp-nov'); });
    expect(pages).toEqual(['range:0', 'range:1000', 'range:2000']);
    expect(probe.api.trips).toHaveLength(2300);
  });
});

describe('fetchTrips: a month without an import is read as that month only', () => {
  beforeEach(() => {
    world.bounds.length = 0;
    world.trips = () => ({ data: [], error: null });
  });

  it.each([
    [11, 2026, '2026-11-01', '2026-12-01'],
    [12, 2026, '2026-12-01', '2027-01-01'],
    [2, 2028, '2028-02-01', '2028-03-01'],
  ])('bounds month %i/%i on the server', async (month, year, first, next) => {
    const probe = await mountHook();
    await act(async () => { await probe.api.fetchTrips(undefined, month, year); });
    expect(world.bounds).toEqual([`gte:trip_date=${first}`, `lt:trip_date=${next}`]);
  });

  it('puts no date bound on an import read', async () => {
    const probe = await mountHook();
    await act(async () => { await probe.api.fetchTrips('imp-nov'); });
    expect(world.bounds).toEqual([]);
  });
});
