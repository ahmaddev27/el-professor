import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as core from '../../supabase/functions/_shared/sim-prewarm-core';
import { poolStep } from '../../supabase/functions/_shared/sim-prewarm-steps';
import { MIN_MAPPED_ADDRESSES } from '../../supabase/functions/_shared/sim-address-order';
import { poolWithNeighbours } from './simulatedRides/addressNeighbours';
import { NOMINATIM_URL } from './simulatedRides/addressPool';
import { MIN_OVERPASS_POOL, OVERPASS_URL, buildOverpassPool } from './simulatedRides/overpassPool';
import { orderForVerification } from './simulatedRides/travelModel';

/**
 * The pre-warmer (`supabase/functions/_shared/sim-prewarm-*.ts`) checks ahead of
 * time the addresses a simulator run asks the geocoder about, so a warmed answer
 * is the one that run would have written. Since 26.12.2026 both read the city's
 * list through one module (`sim-address-order.ts`); this file holds the two ends
 * that are still the page's own (the two public requests, the minimum) to the
 * page's code, on the same synthetic city (Teststraße / Testweg, invented
 * coordinates). `simulationRouting.test.ts` drives `prepareRouting` itself and
 * compares every text it asks with the job's list.
 *
 * If a row fails here the warmer checks the wrong addresses: they are then simply
 * cache misses, asked on demand, never a wrong ride. Fix the warmer, never the page.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - the job's Nominatim search without countrycodes        -> "sends the page's two requests"
 *   - the job's list cut at 9,999 labels                      -> "answers the first labels of the page's own list"
 *   - the job refusing a city at 301 addresses               -> "refuses the cities the page refuses"
 *   - the page routing rawPool instead of the grown pool     -> "checks the page's own expansion"
 *   - the page reading rawPool again after it is grown       -> "checks the page's own expansion"
 */

const BOX = { boundingbox: ['50.9000000', '51.1000000', '6.9000000', '7.2000000'], lat: '51.0', lon: '7.05' };

/** A small deterministic generator, so the city is the same on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** An invented city as Overpass answers it in CSV, with the oddities the page must survive. */
function cityCsv(n: number, step: number, seed = 11): string {
  const next = rng(seed);
  const lines = [['count', '', '', '', '', '', '', String(n)].join(',')];
  for (let i = 0; i < n; i++) {
    const street = i % 3 === 0 ? ' Teststraße ' : 'Testweg';
    const number = i % 17 === 0 ? `${1 + i * step}a` : String(1 + i * step);
    const city = i % 7 === 0 ? 'Testdorf' : '';
    lines.push([
      i % 2 === 0 ? 'node' : 'way',
      (50.9 + next() * 0.2).toFixed(7),
      (6.9 + next() * 0.3).toFixed(7),
      street, number, String(10000 + (i % 5)), city, '',
    ].join(','));
  }
  return `${lines.join('\n')}\n`;
}

/** One fake for both: Nominatim answers the box, Overpass the CSV, and every URL asked is kept. */
function publicServices(csv: string) {
  const urls: string[] = [];
  const fetchFn = async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    return url.startsWith(OVERPASS_URL) ? new Response(csv) : new Response(JSON.stringify([BOX]));
  };
  return { urls, fetchFn };
}

async function pageList(csv: string): Promise<string[]> {
  const page = await buildOverpassPool('Teststadt', { fetchFn: publicServices(csv).fetchFn });
  return orderForVerification(poolWithNeighbours(page).addresses).map((a) => a.label);
}

describe('the pre-warmer asks for what the page asks for', () => {
  it('checks the page\'s own expansion: the page builds its pool with poolWithNeighbours, once, routes that pool, and expands nothing itself', () => {
    const page = readFileSync(path.resolve(__dirname, '../pages/SimulatedRidesPage.tsx'), 'utf8');
    const built = 'const pool = poolWithNeighbours(rawPool);';
    expect(page.match(/poolWithNeighbours\(/g)).toHaveLength(1);
    expect(page).toContain(built);
    expect(page).not.toMatch(/expandWithNeighbours|orderForVerification/);
    // The routing call takes the grown pool, and the raw one is never read again after it is grown.
    const calls = page.match(/sourcePoints\([^,)]*/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).toEqual(calls.map(() => 'sourcePoints(pool'));
    expect(page.slice(page.indexOf(built) + built.length)).not.toMatch(/\brawPool\b/);
  });

  it('sends the page\'s two requests', async () => {
    expect(core.NOMINATIM_SEARCH_URL).toBe(NOMINATIM_URL);
    const csv = cityCsv(400, 3);
    const page = publicServices(csv);
    await buildOverpassPool('Teststadt', { fetchFn: page.fetchFn });
    const job = publicServices(csv);
    await poolStep('Teststadt', { fetchFn: job.fetchFn as typeof fetch });
    expect(page.urls).toHaveLength(2);
    expect(job.urls).toEqual(page.urls);
  });

  it('answers the first labels of the page\'s own list: neighbours included, in the page\'s order', async () => {
    for (const [n, step] of [[400, 3], [900, 70]] as const) {
      const csv = cityCsv(n, step);
      const page = await pageList(csv);
      const job = await poolStep('Teststadt', { fetchFn: publicServices(csv).fetchFn as typeof fetch });
      if (!job.ok) throw new Error(job.reason);
      expect(job.found).toBe(n);
      expect(job.labels).toEqual(page.slice(0, core.PREWARM_LABELS));
      expect(job.labels.length).toBe(Math.min(page.length, core.PREWARM_LABELS));
      if (n === 900) expect(page.length).toBeGreaterThan(core.PREWARM_LABELS);
    }
  }, 30_000);

  it('refuses the cities the page refuses, and takes the ones it takes', async () => {
    expect(MIN_OVERPASS_POOL).toBe(MIN_MAPPED_ADDRESSES);
    for (const n of [MIN_OVERPASS_POOL - 1, MIN_OVERPASS_POOL]) {
      const csv = cityCsv(n, 1);
      const page = await buildOverpassPool('Teststadt', { fetchFn: publicServices(csv).fetchFn }).then(() => 'ok', (err) => err.reason);
      const job = await poolStep('Teststadt', { fetchFn: publicServices(csv).fetchFn as typeof fetch });
      expect([n, job.ok ? 'ok' : job.reason]).toEqual([n, page === 'ok' ? 'ok' : page]);
    }
  });
});
