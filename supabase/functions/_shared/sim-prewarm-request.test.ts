import { describe, expect, it } from 'vitest';
import { MAX_ADDRESS_CHARS } from './geocode-core.ts';
import { parsePrewarmStep, prewarmStepWrites } from './sim-prewarm-request.ts';

/*
 * Mutation controls (each was made by hand and must fail a test here):
 *   - readLabel trimming the label        -> "keeps a label exactly as sent"
 *   - readLabels taking 51 labels         -> "refuses anything it cannot read"
 *   - a route step read again             -> "reads the three steps, and no route step"
 */

const label = 'Testweg 1, 10000 Teststadt, Deutschland';

describe('parsePrewarmStep', () => {
  it('reads the three steps, and no route step', () => {
    expect(parsePrewarmStep({ step: 'plan' })).toEqual({ step: 'plan' });
    expect(parsePrewarmStep({ step: 'pool', city: ' Teststadt ' })).toEqual({ step: 'pool', city: 'Teststadt' });
    expect(parsePrewarmStep({ step: 'geocode', labels: [label] })).toEqual({ step: 'geocode', labels: [label] });
    expect(parsePrewarmStep({ step: 'route', chunks: [[51.1, 7.1]], want: 1200, fromSource: 0, sourceCount: 40 })).toBeNull();
  });

  it('keeps a label exactly as sent, because the cache key is its hash', () => {
    const spaced = ' Testweg 1,  10000 Teststadt, Deutschland ';
    expect(parsePrewarmStep({ step: 'geocode', labels: [spaced] })).toEqual({ step: 'geocode', labels: [spaced] });
  });

  it('takes a whole browser batch and a label as long as the geocode function takes', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `Testweg ${i + 1}, 10000 Teststadt, Deutschland`);
    expect(parsePrewarmStep({ step: 'geocode', labels: fifty })).toEqual({ step: 'geocode', labels: fifty });
    const longest = 'x'.repeat(MAX_ADDRESS_CHARS);
    expect(parsePrewarmStep({ step: 'geocode', labels: [longest] })).toEqual({ step: 'geocode', labels: [longest] });
  });

  it('refuses anything it cannot read', () => {
    const refused: unknown[] = [
      null, 'plan', {}, { step: 'warm' },
      { step: 'pool' }, { step: 'pool', city: '   ' }, { step: 'pool', city: 'Test\nstadt' }, { step: 'pool', city: 'x'.repeat(101) },
      { step: 'geocode' },
      { step: 'geocode', labels: [] },
      { step: 'geocode', labels: label },
      { step: 'geocode', labels: Array.from({ length: 51 }, () => label) },
      { step: 'geocode', labels: [''] },
      { step: 'geocode', labels: ['   '] },
      { step: 'geocode', labels: ['x'.repeat(MAX_ADDRESS_CHARS + 1)] },
      { step: 'geocode', labels: ['Testweg 1\t, 10000 Teststadt'] },
      { step: 'geocode', labels: [label, 7] },
      { step: 'geocode', addresses: [[label, 51.1, 7.1]] },
    ];
    for (const body of refused) expect(parsePrewarmStep(body), JSON.stringify(body)?.slice(0, 80)).toBeNull();
  });
});

describe('prewarmStepWrites', () => {
  // The job's default mode is a dry run, like every job on that door: a cron line that
  // forgets "send" may read the plan and a city's list, and must write nothing to the cache.
  it('names the step that writes the shared cache, and only that one', () => {
    expect(prewarmStepWrites({ step: 'plan' })).toBe(false);
    expect(prewarmStepWrites({ step: 'pool', city: 'Teststadt' })).toBe(false);
    expect(prewarmStepWrites({ step: 'geocode', labels: [label] })).toBe(true);
  });
});
