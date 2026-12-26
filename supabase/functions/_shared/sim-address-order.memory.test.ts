import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/*
 * Test 5 of the brief of 26.12.2026: the job reads a large city's answer in a worker
 * of 256 MB, so `firstLabelsInOrder` must read it as a stream and hold only what the
 * order needs. A child process with a 100 MB heap reads an invented answer of 800,000
 * addresses (about 50 MB of CSV, almost five times the large city's) and must finish.
 *
 * 800,000, not the brief's 400,000: at 400,000 the whole answer is one string of 24 MB
 * (Latin-1, one byte a letter), and that fits in 100 MB beside the work, so the first
 * control below could not fail. Measured on Node 22 at 800,000: the streaming reader
 * finishes in 64 MB (not in 56), the one-string variant needs more than 100.
 *
 * Mutation controls (each applied to `firstLabelsInOrder`, the child ran out of heap
 * and this test failed, each restored):
 *   - the stream collected into one string first, then read
 *   - the stream collected into an array of address objects first, then ranked
 */

const MODULE_URL = pathToFileURL(fileURLToPath(new URL('./sim-address-order.ts', import.meta.url))).href;
const ADDRESSES = 800_000;
const LIMIT = 10_000;

/** Runs in the child: an invented city streamed in chunks of 64 KiB, the heap sampled at every chunk. */
const CHILD = `
const { firstLabelsInOrder } = await import(process.env.MODULE_URL);
const n = Number(process.env.ADDRESSES);
const encoder = new TextEncoder();
let peak = 0;
const sample = () => { peak = Math.max(peak, process.memoryUsage().heapUsed); };
async function* answer() {
  yield encoder.encode('count\\t\\t\\t\\t\\t\\t\\t' + n + '\\n');
  let text = '';
  for (let i = 0; i < n; i++) {
    const street = 'Musterstraße ' + (i % 4000);
    const number = 1 + 3 * Math.floor(i / 4000);
    const postcode = String(99000 + (i % 7));
    const lat = (50 + (i % 4000) * 0.0001).toFixed(7);
    const lon = (8 + Math.floor(i / 4000) * 0.0001).toFixed(7);
    text += (i % 2 ? 'node' : 'way') + '\\t' + lat + '\\t' + lon + '\\t' + street + '\\t' + number + '\\t' + postcode + '\\tMusterstadt\\t\\n';
    if (text.length > 65536) { yield encoder.encode(text); text = ''; sample(); }
  }
  if (text) yield encoder.encode(text);
}
const started = performance.now();
const result = await firstLabelsInOrder(answer(), 'Musterstadt', Number(process.env.LIMIT));
sample();
process.stdout.write(JSON.stringify({
  ok: result.ok,
  labels: result.ok ? result.labels.length : 0,
  distinct: result.ok ? new Set(result.labels).size : 0,
  addresses: result.ok ? result.addresses : 0,
  ms: Math.round(performance.now() - started),
  peakHeapMb: Math.round(peak / 1048576),
}));
`;

describe('firstLabelsInOrder reads a large answer in a small heap', () => {
  it('reads 800,000 addresses with a heap of 100 MB', () => {
    const child = spawnSync(process.execPath, ['--max-old-space-size=100', '--input-type=module', '-e', CHILD], {
      env: { ...process.env, MODULE_URL, ADDRESSES: String(ADDRESSES), LIMIT: String(LIMIT), NODE_NO_WARNINGS: '1' },
      encoding: 'utf8',
      timeout: 120_000,
    });
    const failure = `exit ${child.status} ${child.signal ?? ''}\n${child.stderr.slice(-2000)}`;
    expect(child.status, failure).toBe(0);
    const out = JSON.parse(child.stdout) as { ok: boolean; labels: number; distinct: number; addresses: number; ms: number; peakHeapMb: number };
    console.info(`${ADDRESSES} addresses: ${out.ms} ms, heap peak ${out.peakHeapMb} MB`);
    expect(out).toMatchObject({ ok: true, labels: LIMIT, distinct: LIMIT, addresses: ADDRESSES });
  }, 150_000);
});
