import { describe, expect, it } from 'vitest';
import {
  nominatimSearchUrl,
  orderCandidates,
  overpassUrl,
  parseOverpassElements,
  PREWARM_MIN_POOL,
} from './sim-prewarm-core.ts';
import { poolStep, PREWARM_USER_AGENT } from './sim-prewarm-steps.ts';
import { OVERPASS_MAX_BYTES, PREWARM_MAX_POOL_ADDRESSES } from './sim-prewarm-stream.ts';

/*
 * The pool step asks what the browser asks (one Nominatim search for the city's box,
 * one Overpass query for every addressed place in it) and orders the answer as the
 * browser does, so the labels it verifies are the labels a simulator run hashes.
 * Synthetic places only: the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - poolStep returning the pool unordered          -> "orders the pool as the browser does"
 *   - poolStep sending no User-Agent                 -> "names itself to the public services"
 *   - poolStep accepting a pool under the minimum    -> "refuses a city the browser refuses"
 *   - poolStep ignoring Overpass's remark            -> "defers a city when a public service does not answer"
 *   - the address-count cap never applied            -> "refuses cap+1 distinct addresses as pool_too_large, and takes cap"
 *   - poolStep reading an answer of any size         -> "refuses an answer over the size limit as pool_too_large"
 */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const BOX = { boundingbox: ['51.10', '51.20', '7.00', '7.10'], lat: '51.15', lon: '7.05' };
const box = { south: 51.1, north: 51.2, west: 7, east: 7.1 };

function elements(n: number) {
  return Array.from({ length: n }, (_, i) => (i % 3 === 0
    ? { type: 'way', center: { lat: 51.1 + (i % 89) / 1000, lon: 7 + (i % 83) / 1000 }, tags: { 'addr:street': 'Testweg', 'addr:housenumber': String(i + 1), 'addr:postcode': '10000' } }
    : { type: 'node', lat: 51.1 + (i % 79) / 1000, lon: 7 + (i % 73) / 1000, tags: { 'addr:street': 'Teststraße', 'addr:housenumber': String(i + 1), 'addr:postcode': '10001', 'addr:city': 'Teststadt' } }));
}

function services(answer: { search?: Response | Error; overpass?: Response | Error }) {
  const calls: { url: string; headers: Headers }[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    const reply = url.startsWith('https://nominatim.openstreetmap.org/') ? answer.search : answer.overpass;
    if (reply instanceof Error) throw reply;
    return reply ?? json(500, {});
  }) as typeof fetch;
  return { fetchFn, calls };
}

/** An Overpass-shaped body a little over the limit, made of a few repeated chunks, never whole in memory. */
function oversizedAnswer(): Response {
  const head = new TextEncoder().encode('{"elements":[');
  const filler = new TextEncoder().encode(`${JSON.stringify(elements(1)[0])},`.repeat(2000));
  let sent = -1;
  const total = Math.ceil(OVERPASS_MAX_BYTES / filler.byteLength) + 2;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent < 0) controller.enqueue(head);
      else if (sent < total) controller.enqueue(filler);
      else controller.close();
      sent += 1;
    },
  }), { status: 200 });
}

describe('poolStep', () => {
  it('refuses cap+1 distinct addresses as pool_too_large, and takes cap', async () => {
    const distinct = (n: number) => Array.from({ length: n }, (_, i) => ({
      type: 'node', lat: 50 + i * 1e-5, lon: 7 + i * 1e-5,
      tags: { 'addr:street': 'Testweg', 'addr:housenumber': String(i), 'addr:postcode': '10000' },
    }));
    const at = await poolStep('Teststadt', { fetchFn: services({ search: json(200, [BOX]), overpass: json(200, { elements: distinct(PREWARM_MAX_POOL_ADDRESSES) }) }).fetchFn });
    expect(at.ok).toBe(true);
    const over = await poolStep('Teststadt', { fetchFn: services({ search: json(200, [BOX]), overpass: json(200, { elements: distinct(PREWARM_MAX_POOL_ADDRESSES + 1) }) }).fetchFn });
    expect(over).toEqual({ ok: false, reason: 'pool_too_large' });
  }, 60_000);

  it('refuses an answer over the size limit as pool_too_large, with no found count', async () => {
    const { fetchFn } = services({ search: json(200, [BOX]), overpass: oversizedAnswer() });
    expect(await poolStep('Teststadt', { fetchFn })).toEqual({ ok: false, reason: 'pool_too_large' });
  }, 30_000);

  it('asks the browser\'s two questions and orders the pool as the browser does', async () => {
    const raw = elements(400);
    const { fetchFn, calls } = services({ search: json(200, [BOX]), overpass: json(200, { elements: raw }) });
    const answer = await poolStep('Teststadt', { fetchFn });
    expect(calls.map((c) => c.url)).toEqual([nominatimSearchUrl('Teststadt'), overpassUrl(box)]);
    const expected = orderCandidates(parseOverpassElements(raw, 'Teststadt'));
    expect(answer).toEqual({ ok: true, pool: expected, found: parseOverpassElements(raw, 'Teststadt').length });
    if (answer.ok) expect(answer.pool.map((a) => a.label)).not.toEqual(parseOverpassElements(raw, 'Teststadt').map((a) => a.label));
  });

  it('names itself to the public services, with no address of ours in the name', async () => {
    const { fetchFn, calls } = services({ search: json(200, [BOX]), overpass: json(200, { elements: elements(400) }) });
    await poolStep('Teststadt', { fetchFn });
    for (const call of calls) expect(call.headers.get('user-agent')).toBe(PREWARM_USER_AGENT);
    expect(PREWARM_USER_AGENT).not.toMatch(/@/);
  });

  it('refuses a city the browser refuses', async () => {
    const few = elements(PREWARM_MIN_POOL - 1);
    const small = services({ search: json(200, [BOX]), overpass: json(200, { elements: few }) });
    expect(await poolStep('Teststadt', { fetchFn: small.fetchFn })).toEqual({ ok: false, reason: 'too_few_addresses', found: few.length });

    const nowhere = services({ search: json(200, []) });
    expect(await poolStep('Teststadt', { fetchFn: nowhere.fetchFn })).toEqual({ ok: false, reason: 'city_not_found' });
    expect(nowhere.calls).toHaveLength(1);
  });

  it('defers a city when a public service does not answer, and never throws', async () => {
    const cases = [
      { search: new Error('network') },
      { search: json(429, {}) },
      { search: json(200, [BOX]), overpass: json(504, {}) },
      { search: json(200, [BOX]), overpass: new Error('aborted') },
      { search: json(200, [BOX]), overpass: new Response('not json', { status: 200 }) },
      // Overpass answers 200 with a remark and a cut-off list when its own budget runs out:
      // that is a busy service, not a small town.
      { search: json(200, [BOX]), overpass: json(200, { remark: 'runtime error: Query timed out', elements: elements(10) }) },
    ];
    for (const answer of cases) {
      expect(await poolStep('Teststadt', { fetchFn: services(answer).fetchFn })).toEqual({ ok: false, reason: 'pool_unavailable' });
    }
  });
});
