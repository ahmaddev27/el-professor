import { describe, expect, it } from 'vitest';
import { parsePrewarmStep, prewarmStepWrites } from './sim-prewarm-request.ts';

const label = 'Testweg 1, 10000 Teststadt, Deutschland';

describe('parsePrewarmStep', () => {
  it('reads the four steps', () => {
    expect(parsePrewarmStep({ step: 'plan' })).toEqual({ step: 'plan' });
    expect(parsePrewarmStep({ step: 'pool', city: ' Teststadt ' })).toEqual({ step: 'pool', city: 'Teststadt' });
    expect(parsePrewarmStep({ step: 'geocode', addresses: [[label, 51.1, 7.1]] }))
      .toEqual({ step: 'geocode', addresses: [{ label, lat: 51.1, lon: 7.1 }] });
    expect(parsePrewarmStep({ step: 'route', chunks: [[51.1, 7.1, 51.2, 7.2], []], want: 1200, fromSource: 0, sourceCount: 40 }))
      .toEqual({
        step: 'route',
        keptByChunk: [[{ lat: 51.1, lon: 7.1 }, { lat: 51.2, lon: 7.2 }], []],
        want: 1200, fromSource: 0, sourceCount: 40,
      });
  });

  it('keeps a label exactly as sent, because the cache key is its hash', () => {
    const spaced = ' Testweg 1,  10000 Teststadt, Deutschland ';
    const read = parsePrewarmStep({ step: 'geocode', addresses: [[spaced, 51, 7]] });
    expect(read).toEqual({ step: 'geocode', addresses: [{ label: spaced, lat: 51, lon: 7 }] });
  });

  it('refuses anything it cannot read', () => {
    const refused: unknown[] = [
      null, 'plan', {}, { step: 'warm' },
      { step: 'pool' }, { step: 'pool', city: '   ' }, { step: 'pool', city: 'Test\nstadt' }, { step: 'pool', city: 'x'.repeat(101) },
      { step: 'geocode', addresses: [] },
      { step: 'geocode', addresses: Array.from({ length: 51 }, () => [label, 51, 7]) },
      { step: 'geocode', addresses: [[label, 91, 7]] },
      { step: 'geocode', addresses: [[label, 51, 181]] },
      { step: 'geocode', addresses: [['', 51, 7]] },
      { step: 'geocode', addresses: [['x'.repeat(301), 51, 7]] },
      { step: 'geocode', addresses: [[label, '51', 7]] },
      { step: 'geocode', addresses: [[label, 51]] },
      { step: 'route', chunks: [], want: 1200, fromSource: 0, sourceCount: 40 },
      { step: 'route', chunks: [[51.1]], want: 1200, fromSource: 0, sourceCount: 40 },
      { step: 'route', chunks: [[51.1, 200]], want: 1200, fromSource: 0, sourceCount: 40 },
      { step: 'route', chunks: [Array.from({ length: 202 }, () => 51)], want: 1200, fromSource: 0, sourceCount: 40 },
      { step: 'route', chunks: [[51, 7]], want: 0, fromSource: 0, sourceCount: 40 },
      { step: 'route', chunks: [[51, 7]], want: 1200, fromSource: -1, sourceCount: 40 },
      { step: 'route', chunks: [[51, 7]], want: 1200, fromSource: 0.5, sourceCount: 40 },
      { step: 'route', chunks: [[51, 7]], want: 1200, fromSource: 0, sourceCount: 41 },
      { step: 'route', chunks: [[51, 7]], want: 1200, fromSource: 0, sourceCount: 0 },
    ];
    for (const body of refused) expect(parsePrewarmStep(body), JSON.stringify(body)?.slice(0, 80)).toBeNull();
  });
});

describe('prewarmStepWrites', () => {
  // The job's default mode is a dry run, like every job on that door: a cron line that
  // forgets "send" may read the plan and a pool, and must write nothing to the cache.
  it('names the two steps that write the shared cache, and only those', () => {
    expect(prewarmStepWrites({ step: 'plan' })).toBe(false);
    expect(prewarmStepWrites({ step: 'pool', city: 'Teststadt' })).toBe(false);
    expect(prewarmStepWrites({ step: 'geocode', addresses: [{ label, lat: 51.1, lon: 7.1 }] })).toBe(true);
    expect(prewarmStepWrites({ step: 'route', keptByChunk: [[]], want: 1200, fromSource: 0, sourceCount: 1 })).toBe(true);
  });
});
