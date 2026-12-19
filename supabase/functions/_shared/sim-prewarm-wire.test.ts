import { describe, expect, it } from 'vitest';
import type { PrewarmAddress } from './sim-prewarm-core.ts';
import { parsePrewarmStep } from './sim-prewarm-request.ts';
import { PREWARM_GEOCODE_BATCH } from './sim-prewarm-steps.ts';
import { prewarmLogCounts, prewarmWire } from './sim-prewarm-wire.ts';

/*
 * What the job answers the host wrapper, and what it logs. The wrapper only slices and
 * concatenates what it is given, so an answer must read back through the request parser
 * as exactly the addresses and points the step produced: a label that changed on the way
 * would warm an entry no simulator run reads. The log line is counts and codes only.
 * Synthetic places only: the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - pool wire trimming the label                   -> "a pool answer reads back ..."
 *   - geocode wire sending the input points          -> "a geocode answer reads back ..."
 *   - log counts carrying the plan's cities          -> "logs counts and codes only"
 */

const pool: PrewarmAddress[] = Array.from({ length: 120 }, (_, i) => ({
  label: i === 7 ? ' Testweg 8,  10000 Teststadt, Deutschland ' : `Teststraße ${i + 1}, 10001 Teststadt, Deutschland`,
  lat: 51.1 + i / 10_000,
  lon: 7 + i / 7_000,
}));

describe('prewarmWire', () => {
  it('a pool answer reads back through the geocode step as the same addresses, batch by batch', () => {
    const wire = prewarmWire('pool', { ok: true, pool, found: 130 }) as { ok: true; found: number; pool: [string, number, number][] };
    expect(wire.found).toBe(130);
    const readBack: PrewarmAddress[] = [];
    for (let at = 0; at < wire.pool.length; at += PREWARM_GEOCODE_BATCH) {
      const step = parsePrewarmStep(JSON.parse(JSON.stringify({ step: 'geocode', addresses: wire.pool.slice(at, at + PREWARM_GEOCODE_BATCH) })));
      if (step?.step !== 'geocode') throw new Error('not read');
      readBack.push(...step.addresses);
    }
    expect(readBack).toEqual(pool);
  });

  it('a geocode answer reads back through the route step as the kept points at the geocoder\'s place', () => {
    const keptA = pool.slice(0, 3).map((a) => ({ ...a, lat: a.lat + 0.0001, lon: a.lon - 0.0002 }));
    const keptB = pool.slice(60, 62).map((a) => ({ ...a, lat: a.lat - 0.0003 }));
    const a = prewarmWire('geocode', { ok: true, kept: keptA, dropped: 47 }) as { ok: true; kept: number[]; dropped: number };
    const b = prewarmWire('geocode', { ok: true, kept: keptB, dropped: 48 }) as { ok: true; kept: number[]; dropped: number };
    expect([a.dropped, b.dropped]).toEqual([47, 48]);
    const step = parsePrewarmStep(JSON.parse(JSON.stringify({ step: 'route', chunks: [[...a.kept, ...b.kept]], want: 1200, fromSource: 0, sourceCount: 40 })));
    if (step?.step !== 'route') throw new Error('not read');
    expect(step.keptByChunk).toEqual([[...keptA, ...keptB].map(({ lat, lon }) => ({ lat, lon }))]);
  });

  it('passes a refusal and the route step\'s counts through unchanged', () => {
    expect(prewarmWire('route', { ok: false, reason: 'sim_unavailable' })).toEqual({ ok: false, reason: 'sim_unavailable' });
    expect(prewarmWire('pool', { ok: false, reason: 'too_few_addresses', found: 12 })).toEqual({ ok: false, reason: 'too_few_addresses', found: 12 });
    const route = { ok: true as const, pairs: 960, cached: 10, stored: 940, unavailable: 10, sourcesTotal: 1180, nextSource: 40, chosen: 1180, full: false };
    expect(prewarmWire('route', route)).toEqual(route);
    expect(prewarmWire('plan', { ok: true, cities: ['Teststadt'] })).toEqual({ ok: true, cities: ['Teststadt'] });
  });
});

describe('prewarmLogCounts', () => {
  it('logs counts and codes only: never a city, a label or a point', () => {
    const answers = [
      prewarmLogCounts('plan', { ok: true, cities: ['Teststadt', 'Testdorf'] }),
      prewarmLogCounts('pool', { ok: true, pool, found: 130 }),
      prewarmLogCounts('geocode', { ok: true, kept: pool.slice(0, 40), dropped: 10 }),
      prewarmLogCounts('route', { ok: true, pairs: 960, cached: 10, stored: 940, unavailable: 10, sourcesTotal: 1180, nextSource: null, chosen: 1180, full: true }),
      prewarmLogCounts('pool', { ok: false, reason: 'city_not_found' }),
    ];
    expect(answers).toEqual([
      { step: 'plan', ok: true, cities: 2 },
      { step: 'pool', ok: true, found: 130, pool: 120 },
      { step: 'geocode', ok: true, kept: 40, dropped: 10 },
      { step: 'route', ok: true, pairs: 960, cached: 10, stored: 940, unavailable: 10, sources_total: 1180, next_source: null, chosen: 1180, full: true },
      { step: 'pool', ok: false, reason: 'city_not_found' },
    ]);
    for (const line of answers) expect(JSON.stringify(line)).not.toMatch(/Test|51\.1|7\.0/);
  });
});
