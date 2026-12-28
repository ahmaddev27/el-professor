import { describe, expect, it } from 'vitest';
import { parsePrewarmStep } from './sim-prewarm-request.ts';
import { PREWARM_GEOCODE_BATCH } from './sim-prewarm-steps.ts';
import { prewarmLogCounts, prewarmWire } from './sim-prewarm-wire.ts';

/*
 * What the job answers the host wrapper, and what it logs. The wrapper only slices what
 * it is given, so a city's list must read back through the request parser as exactly the
 * labels the step produced: a label that changed on the way would warm an entry no
 * simulator run reads. The log line is counts and codes only.
 * Synthetic places only: the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - pool wire trimming the label                   -> "a city's list reads back ..."
 *   - log counts carrying the plan's cities          -> "logs counts and codes only"
 *   - log counts carrying the labels                 -> "logs counts and codes only"
 */

const labels: string[] = Array.from({ length: 120 }, (_, i) => (i === 7
  ? ' Testweg 8,  10000 Teststadt, Deutschland '
  : `Teststraße ${i + 1}, 10001 Teststadt, Deutschland`));

describe('prewarmWire', () => {
  it('a city\'s list reads back through the geocode step as the same labels, batch by batch', () => {
    const wire = prewarmWire('pool', { ok: true, labels, found: 130 }) as { ok: true; found: number; labels: string[] };
    expect(wire.found).toBe(130);
    const readBack: string[] = [];
    for (let at = 0; at < wire.labels.length; at += PREWARM_GEOCODE_BATCH) {
      const step = parsePrewarmStep(JSON.parse(JSON.stringify({ step: 'geocode', labels: wire.labels.slice(at, at + PREWARM_GEOCODE_BATCH) })));
      if (step?.step !== 'geocode') throw new Error('not read');
      readBack.push(...step.labels);
    }
    expect(readBack).toEqual(labels);
  });

  it('passes a refusal, a batch\'s counts and the plan through unchanged', () => {
    expect(prewarmWire('geocode', { ok: false, reason: 'geocoder_failed' })).toEqual({ ok: false, reason: 'geocoder_failed' });
    expect(prewarmWire('pool', { ok: false, reason: 'too_few_addresses', found: 12 })).toEqual({ ok: false, reason: 'too_few_addresses', found: 12 });
    const batch = { ok: true as const, asked: 50, cached: 4, located: 41, unlocated: 9, stored: 46 };
    expect(prewarmWire('geocode', batch)).toEqual(batch);
    expect(prewarmWire('plan', { ok: true, cities: ['Teststadt'] })).toEqual({ ok: true, cities: ['Teststadt'] });
  });
});

describe('prewarmLogCounts', () => {
  it('logs counts and codes only: never a city or a label', () => {
    const answers = [
      prewarmLogCounts('plan', { ok: true, cities: ['Teststadt', 'Testdorf'] }),
      prewarmLogCounts('pool', { ok: true, labels, found: 130 }),
      prewarmLogCounts('geocode', { ok: true, asked: 50, cached: 4, located: 41, unlocated: 9, stored: 46 }),
      prewarmLogCounts('pool', { ok: false, reason: 'city_not_found' }),
      prewarmLogCounts('pool', { ok: false, reason: 'too_few_addresses', found: 12 }),
    ];
    expect(answers).toEqual([
      { step: 'plan', ok: true, cities: 2 },
      { step: 'pool', ok: true, found: 130, labels: 120 },
      { step: 'geocode', ok: true, asked: 50, cached: 4, located: 41, unlocated: 9, stored: 46 },
      { step: 'pool', ok: false, reason: 'city_not_found' },
      { step: 'pool', ok: false, reason: 'too_few_addresses', found: 12 },
    ]);
    for (const line of answers) expect(JSON.stringify(line)).not.toMatch(/Test/);
  });
});
