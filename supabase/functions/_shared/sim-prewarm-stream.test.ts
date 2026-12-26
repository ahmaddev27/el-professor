/**
 * The streaming Overpass reader: every element as JSON.parse reads it, a body that is
 * never whole in memory, and a refusal past the size limit. Synthetic places only.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - the scanner keeping every chunk it saw          -> "the peak is the pool, never the body"
 *   - the size limit never applied                    -> "stops reading and says so when the body passes the limit"
 *   - backslash escapes in strings ignored            -> "is not fooled by braces, brackets and quotes inside strings"
 *   - an unclosed body reported complete              -> "reports a body that is not whole JSON as incomplete"
 */
import { runInNewContext } from 'node:vm';
import { setFlagsFromString } from 'node:v8';
import { describe, expect, it } from 'vitest';
import { addressOfElement } from './sim-prewarm-core.ts';
import { OVERPASS_MAX_BYTES, readElementStream } from './sim-prewarm-stream.ts';

const enc = new TextEncoder();

/** One invented address element: a node, or a way with a centre, with umlauts and a quote. */
function elementText(i: number): string {
  const tags = `{"addr:street":"Teststraße \\"Ä\\" ${i % 997}","addr:housenumber":"${i}","addr:postcode":"${10000 + (i % 80000)}","addr:city":"Musterstadt"}`;
  return i % 3 === 0
    ? `{"type":"way","id":${i},"center":{"lat":${(50 + i * 1e-5).toFixed(6)},"lon":${(7 + (i % 1000) * 1e-4).toFixed(6)}},"tags":${tags}}`
    : `{"type":"node","id":${i},"lat":${(50 + i * 1e-5).toFixed(6)},"lon":${(7 + (i % 1000) * 1e-4).toFixed(6)},"tags":${tags}}`;
}

/** The answer as a stream built on demand, so the generator never holds the body either. */
function overpassStream(count: number, head = '{"version":0.6,"osm3s":{"copyright":"x [1]"},"elements":[', tail = ']}', chunkBytes = 65536): ReadableStream<Uint8Array> {
  let i = 0;
  let sentHead = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      let text = sentHead ? '' : head;
      sentHead = true;
      while (text.length < chunkBytes && i < count) text += (i > 0 ? ',' : '') + elementText(i++);
      if (i >= count) text += tail;
      controller.enqueue(enc.encode(text));
      if (i >= count) controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>, max?: number) {
  const seen: unknown[] = [];
  const result = await readElementStream(body, (e) => seen.push(e), max);
  return { seen, result };
}

describe('readElementStream', () => {
  it('hands every element over exactly as JSON.parse reads it, whatever the chunking', async () => {
    const whole = `{"elements":[${[0, 1, 2, 3, 4].map(elementText).join(',')}],"remark":"runtime error"}`;
    const expected = (JSON.parse(whole) as { elements: unknown[] }).elements;
    for (const size of [1, 2, 3, 7, 64, 100000]) {
      const bytes = enc.encode(whole);
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          for (let o = 0; o < bytes.length; o += size) c.enqueue(bytes.slice(o, o + size));
          c.close();
        },
      });
      const { seen, result } = await collect(body);
      expect(seen).toEqual(expected);
      expect(result).toEqual({ remark: 'runtime error', tooLarge: false, complete: true });
    }
  });

  it('is not fooled by braces, brackets and quotes inside strings, or by elements outside the array', async () => {
    const tricky = '{"a":["x"],"note":"} ] \\" { [ \\\\","elements":[{"tags":{"addr:street":"S}t\\"r]{"}},{"id":2}],"other":[{"id":9}]}';
    const { seen, result } = await collect(new Response(tricky).body!);
    expect(seen).toEqual([{ tags: { 'addr:street': 'S}t"r]{' } }, { id: 2 }]);
    expect(result.complete).toBe(true);
  });

  it('reports a body that is not whole JSON as incomplete', async () => {
    expect((await collect(new Response('not json').body!)).result.complete).toBe(false);
    expect((await collect(new Response('{"elements":[{"id":1},').body!)).result.complete).toBe(false);
  });

  it('stops reading and says so when the body passes the limit', async () => {
    const { seen, result } = await collect(overpassStream(50_000), 1_000_000);
    expect(result.tooLarge).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThan(50_000);
  });
});

// A collection before each sample, so the peak is what the run keeps alive, not garbage
// that had not been swept yet (that would flatter neither side).
setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;

/** Highest live heap the run reached, sampled as the stream is read (MiB). */
async function peakHeapMiB(run: (sample: () => void) => Promise<number>): Promise<{ peak: number; count: number }> {
  let peak = 0;
  const sample = () => {
    collectGarbage();
    peak = Math.max(peak, process.memoryUsage().heapUsed);
  };
  const count = await run(sample);
  return { peak: peak / 1048576, count };
}

const BIG = 300_000;
const MIB = 1048576;
/** What the stream may add above the pool it builds: a chunk or two, not the body (54 MiB here). */
const STREAM_OVERHEAD_BOUND_MIB = 20;
/** Absolute ceiling for the whole run, pool included (149 MiB in vitest, stable over 3 runs; 190 MiB outside it). */
const STREAM_PEAK_BOUND_MIB = 200;

describe('memory of a 300,000-address Overpass answer', () => {
  it('streams it keeping only label and point: the peak is the pool, never the body', async () => {
    const pool = new Map<string, unknown>();
    const { peak, count } = await peakHeapMiB(async (sample) => {
      await readElementStream(overpassStream(BIG), (e) => {
        const a = addressOfElement(e, 'Musterstadt');
        if (a !== null) pool.set(a.label, a);
        if (pool.size % 20000 === 0) sample();
      });
      return pool.size;
    });
    collectGarbage();
    const finalMiB = process.memoryUsage().heapUsed / MIB;
    console.log(`stream: ${count} addresses, peak heap ${peak.toFixed(0)} MiB, live after ${finalMiB.toFixed(0)} MiB`);
    expect(count).toBe(BIG);
    expect(peak).toBeLessThan(finalMiB + STREAM_OVERHEAD_BOUND_MIB);
    expect(peak).toBeLessThan(STREAM_PEAK_BOUND_MIB);
  }, 120_000);

  it('knows the size limit it refuses at', () => {
    expect(OVERPASS_MAX_BYTES).toBe(64 * 1024 * 1024);
  });
});
