import { describe, expect, it } from 'vitest';
import {
  PREWARM_CHUNK,
  PREWARM_MAX_ROUTE_SOURCES,
  chosenForRung,
  distinctCities,
  poolPairs,
  routeRequestBody,
  rungsUpTo,
} from './sim-prewarm-core.ts';

const pt = (n: number) => ({ label: `Testweg ${n}, 10000 Teststadt, Deutschland`, lat: 51 + n / 1000, lon: 7 + n / 1000 });

describe('chosenForRung', () => {
  it('takes whole chunks until the rung is reached', () => {
    const six = (from: number) => Array.from({ length: 6 }, (_, i) => pt(from + i));
    const chunks = [six(0), six(6), six(12)];
    expect(chosenForRung(chunks, 10)).toEqual({ chosen: [...six(0), ...six(6)], chunksUsed: 2, full: false });
    expect(chosenForRung(chunks, 12)).toEqual({ chosen: [...six(0), ...six(6)], chunksUsed: 2, full: false });
    expect(chosenForRung(chunks, 13)).toEqual({ chosen: [...six(0), ...six(6), ...six(12)], chunksUsed: 3, full: true });
  });

  it('is full when every chunk was needed', () => {
    const chunks = [[pt(1)], [pt(2)]];
    expect(chosenForRung(chunks, 99)).toEqual({ chosen: [pt(1), pt(2)], chunksUsed: 2, full: true });
    expect(chosenForRung(chunks, 8)).toEqual({ chosen: [pt(1), pt(2)], chunksUsed: 2, full: true });
  });

  it('holds the browser floor of eight', () => {
    const chunks = [[pt(1), pt(2), pt(3)], [pt(4), pt(5), pt(6)], [pt(7), pt(8), pt(9)], [pt(10)]];
    expect(chosenForRung(chunks, 1).chosen).toHaveLength(9);
  });
});

describe('rungsUpTo', () => {
  it('lists the rungs the browser can land on, up to the first that holds the whole pool', () => {
    expect(rungsUpTo(900)).toEqual([1200]);
    expect(rungsUpTo(1200)).toEqual([1200]);
    expect(rungsUpTo(4000)).toEqual([1200, 2000, 3200, 5200]);
  });
});

describe('poolPairs', () => {
  it('returns nothing past the last source and never repeats a source', () => {
    const points = Array.from({ length: 10 }, (_, i) => pt(i));
    const all = poolPairs(points, 0, 100);
    expect(all.sourcesTotal).toBe(10);
    expect(all.pairs).toHaveLength(90);
    expect(poolPairs(points, 10, 5).pairs).toEqual([]);
    expect(poolPairs(points, 3, 2).pairs.every(p => p.from.lat === points[3].lat || p.from.lat === points[4].lat)).toBe(true);
  });

  it('never pairs a point with itself', () => {
    const points = Array.from({ length: 60 }, (_, i) => pt(i));
    for (const p of poolPairs(points, 0, 60).pairs) expect(p.from).not.toEqual(p.to);
  });

  it('keeps one slice under a route call: sources times fifty pairs stays at most 2000', () => {
    expect(PREWARM_MAX_ROUTE_SOURCES * 50).toBeLessThanOrEqual(2000);
    expect(PREWARM_CHUNK).toBe(100);
  });
});

describe('routeRequestBody', () => {
  it('writes the body the browser sends on the sim lane, points cut to six places', () => {
    const body = JSON.parse(routeRequestBody([{ from: { lat: 51.12345678, lon: 7.1 }, to: { lat: 51.2, lon: 7.98765432 } }]));
    expect(body).toEqual({
      pairs: [{ id: '0', from: { lat: 51.123457, lon: 7.1 }, to: { lat: 51.2, lon: 7.987654 } }],
      lane: 'sim',
    });
  });
});

describe('distinctCities', () => {
  it('trims, drops empty values and keeps the first spelling of a city', () => {
    expect(distinctCities([
      { city: ' Teststadt ' }, { city: 'teststadt' }, { city: null }, { city: '   ' }, { city: 'Testdorf' },
    ])).toEqual(['Testdorf', 'Teststadt']);
  });
});
