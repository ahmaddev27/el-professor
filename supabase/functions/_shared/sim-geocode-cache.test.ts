import { describe, expect, it } from 'vitest';
import { createSimGeocodeCache, parseGeocodeLookup } from './sim-geocode-cache';
import type { RpcCall } from './sim-route-cache-flow';

const H = ['a'.repeat(64), 'b'.repeat(64)];

describe('parseGeocodeLookup', () => {
  it('reads located and unlocated hits by index', () => {
    const got = parseGeocodeLookup({ ok: true, hits: [{ i: 0, kind: 'located', lat: 51.16, lon: 7.08, osm: 'way/1' }, { i: 1, kind: 'unlocated', reason: 'not_found' }] }, H);
    expect(got.get(H[0])).toEqual({ kind: 'located', lat: 51.16, lon: 7.08, osm: 'way/1' });
    expect(got.get(H[1])).toEqual({ kind: 'unlocated', reason: 'not_found' });
  });
  it.each([
    ['an infrastructure reason', { ok: true, hits: [{ i: 0, kind: 'unlocated', reason: 'timeout' }] }],
    ['an index out of range', { ok: true, hits: [{ i: 5, kind: 'unlocated', reason: 'not_found' }] }],
    ['a duplicate index', { ok: true, hits: [{ i: 0, kind: 'unlocated', reason: 'not_found' }, { i: 0, kind: 'unlocated', reason: 'not_found' }] }],
    ['not ok', { ok: false, hits: [] }],
    ['a point outside Germany', { ok: true, hits: [{ i: 0, kind: 'located', lat: 0, lon: 0, osm: null }] }],
  ])('%s voids the answer', (_n, data) => {
    expect(parseGeocodeLookup(data, H).size).toBe(0);
  });
});

describe('createSimGeocodeCache', () => {
  it('sends exactly the contract\'s shape and runs the store through the after hook', async () => {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const rpc: RpcCall = async (name, args) => { calls.push({ name, args }); return { data: { ok: true, stored: 2, differing: 0 }, error: null }; };
    let task: Promise<unknown> | null = null;
    const cache = createSimGeocodeCache(rpc, () => {}, (t) => { task = t; return true; });
    cache.store('label', [
      { hash: H[0], answer: { kind: 'located', lat: 51.16, lon: 7.08, osm: null } },
      { hash: H[1], answer: { kind: 'unlocated', reason: 'ambiguous' } },
    ]);
    await task;
    expect(calls[0].name).toBe('sim_geocode_store');
    expect(JSON.stringify(calls[0].args.p_answers)).toBe(JSON.stringify([
      { h: H[0], kind: 'located', lat: 51.16, lon: 7.08, osm: null },
      { h: H[1], kind: 'unlocated', reason: 'ambiguous' },
    ]));
  });

  it('a throwing lookup is no hits', async () => {
    const cache = createSimGeocodeCache(async () => { throw new Error('x'); }, () => {}, () => true);
    expect((await cache.lookup('l', H)).size).toBe(0);
  });
});
