import { describe, expect, it } from 'vitest';
import { routeSimWithCache, type CacheFlowDeps, type RpcCall } from './sim-route-cache-flow';
import { SIM_ROUTE_ENGINE_ID, simRouteCacheLabel } from './sim-route-cache-core';
import type { FallbackOutcome, RoutePair, RouteResult } from './travel-route-core';

const pair = (id: string, lat: number): RoutePair => ({ id, from: { lat, lon: 7.08 }, to: { lat: lat + 0.01, lon: 7.09 } });
const route = (id: string): RouteResult => ({ id, kind: 'route', durationSeconds: 10, distanceMeters: 20, snapMeters: [1, 2] });
const probeOk = (version: string | null) => (async () => ({ status: 200, json: async () => ({ code: 'Ok', ...(version ? { data_version: version } : {}) }) })) as unknown as typeof fetch;

const outcome = (over: Partial<FallbackOutcome> & { results: RouteResult[] }): FallbackOutcome => ({
  dataVersion: 'v1', fallbackAsked: 0, primaryDataVersion: 'v1', fallbackAnsweredIds: new Set(), ...over,
});

function harness(rpcImpl: RpcCall | null, version: string | null = 'v1') {
  const logs: Record<string, unknown>[] = [];
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const rpc: RpcCall | null = rpcImpl && (async (name, args, t) => { calls.push({ name, args }); return rpcImpl(name, args, t); });
  const deps: CacheFlowDeps = { fetchFn: probeOk(version), simOrigin: 'http://sim', rpc, log: (e) => logs.push(e) };
  return { deps, calls, logs };
}
const routed: string[][] = [];
const router = (over: Partial<FallbackOutcome> = {}) => async (pairs: readonly RoutePair[]) => {
  routed.push(pairs.map((p) => p.id));
  return outcome({ results: pairs.map((p) => route(p.id)), ...over });
};

describe('routeSimWithCache', () => {
  const pairs = [pair('0', 51.1), pair('1', 51.2), pair('2', 51.3)];

  it('is off without an rpc: today\'s call, cached 0', async () => {
    routed.length = 0;
    const { deps } = harness(null);
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(out.cached).toBe(0);
    expect(routed[0]).toEqual(['0', '1', '2']);
    expect(out.afterResponse).toBeNull();
  });

  it('is off without a probe data_version, and no rpc is called', async () => {
    routed.length = 0;
    const { deps, calls } = harness(async () => ({ data: null, error: null }), null);
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(calls).toHaveLength(0);
    expect(out.cached).toBe(0);
  });

  it('routes only the missing pairs and merges in input order', async () => {
    routed.length = 0;
    const { deps, calls } = harness(async () => ({ data: { ok: true, hits: [[1, 5, 6, 0, 0]] }, error: null }));
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(routed[0]).toEqual(['0', '2']);
    expect(out.results.map((r) => r.id)).toEqual(['0', '1', '2']);
    expect(out.cached).toBe(1);
    expect(calls[0].name).toBe('sim_route_legs_lookup');
    expect(calls[0].args.p_label).toBe(simRouteCacheLabel('v1'));
    expect(SIM_ROUTE_ENGINE_ID).toBeTruthy();
  });

  it('all hits: no routing, fallbackAsked 0, reports the probe version', async () => {
    routed.length = 0;
    const all = { ok: true, hits: [[0, 1, 1, 0, 0], [1, 1, 1, 0, 0], [2, 1, 1, 0, 0]] };
    const { deps } = harness(async () => ({ data: all, error: null }));
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(routed).toHaveLength(0);
    expect(out).toMatchObject({ cached: 3, fallbackAsked: 0, dataVersion: 'v1', afterResponse: null });
  });

  it.each([
    ['an rpc error', async () => ({ data: null, error: { message: 'x' } })],
    ['a malformed answer', async () => ({ data: { ok: true, hits: 'x' }, error: null })],
    ['a thrown error', async () => { throw new Error('boom'); }],
  ])('%s is no hits', async (_n, impl) => {
    routed.length = 0;
    const { deps } = harness(impl as RpcCall);
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(routed[0]).toEqual(['0', '1', '2']);
    expect(out.cached).toBe(0);
    expect(out.results).toHaveLength(3);
  });

  it('stores routed legs after the response, and a store error is only logged', async () => {
    routed.length = 0;
    let fail = false;
    const { deps, calls, logs } = harness(async (name) => (name === 'sim_route_legs_lookup'
      ? { data: { ok: true, hits: [] }, error: null }
      : fail ? { data: null, error: { message: 'x' } } : { data: { ok: true, stored: 3, differing: 2 }, error: null }));
    const out = await routeSimWithCache(pairs, router(), deps);
    expect(out.afterResponse).not.toBeNull();
    await out.afterResponse!();
    const store = calls.find((c) => c.name === 'sim_route_legs_store')!;
    expect((store.args.p_legs as unknown[]).length).toBe(3);
    expect(logs.some((l) => l.cache === 'store_differing')).toBe(true);
    fail = true;
    await out.afterResponse!();
    expect(logs.some((l) => l.cache === 'store_failed')).toBe(true);
    expect(JSON.stringify(logs)).not.toMatch(/51\./);
  });

  it('stores nothing from a fallback answer or a moved primary version', async () => {
    const lookupNone = async () => ({ data: { ok: true, hits: [] }, error: null });
    const a = harness(lookupNone);
    const viaFallback = await routeSimWithCache(pairs, router({ fallbackAnsweredIds: new Set(['0', '1', '2']), fallbackAsked: 3 }), a.deps);
    expect(viaFallback.afterResponse).toBeNull();
    const b = harness(lookupNone);
    const moved = await routeSimWithCache(pairs, router({ primaryDataVersion: 'v2' }), b.deps);
    expect(moved.afterResponse).toBeNull();
  });

  it('reports the call\'s own data_version over the probe\'s', async () => {
    const { deps } = harness(async () => ({ data: { ok: true, hits: [[1, 1, 1, 0, 0]] }, error: null }));
    const out = await routeSimWithCache(pairs, router({ dataVersion: 'other', primaryDataVersion: 'other' }), deps);
    expect(out.dataVersion).toBe('other');
    expect(out.afterResponse).toBeNull();
  });
});
