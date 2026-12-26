import { describe, expect, it } from 'vitest';
import {
  expandWithNeighbours,
  firstLabelsInOrder,
  MIN_MAPPED_ADDRESSES,
  orderForVerification,
  readOverpassPool,
} from './sim-address-order.ts';
import { nominatimSearchUrl, overpassUrl, PREWARM_LABELS } from './sim-prewarm-core.ts';
import { OVERPASS_MAX_BYTES, poolStep, PREWARM_USER_AGENT } from './sim-prewarm-steps.ts';

/*
 * The pool step asks what the page asks (one Nominatim search for the city's box, one
 * Overpass query for every addressed place in it, as CSV) and answers the first labels of
 * the page's own list (the neighbours, then the order), so the labels it checks are the
 * labels a simulator run asks about. Synthetic places only: the repository is public.
 *
 * Mutation controls (each was made by hand and must fail a test here):
 *   - poolStep answering the mapped addresses without neighbours -> "answers the page's list"
 *   - poolStep sending no User-Agent                              -> "names itself to the public services"
 *   - poolStep accepting a list under the minimum                 -> "refuses a city the page refuses"
 *   - poolStep using a cut answer                                 -> "defers a city when a public service does not answer"
 *   - poolStep reading an answer of any size                      -> "refuses an answer over the size limit"
 *   - poolStep answering a label the geocode step refuses         -> "leaves out a label the geocode step would refuse"
 */

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const BOX = { boundingbox: ['51.10', '51.20', '7.00', '7.10'], lat: '51.15', lon: '7.05' };
const box = { south: 51.1, north: 51.2, west: 7, east: 7.1 };
const enc = new TextEncoder();

/** An invented city: `n` addresses on two streets, house numbers `step` apart, so each has neighbours. */
function cityLines(n: number, step = 1): string[] {
  return Array.from({ length: n }, (_, i) => [
    i % 3 === 0 ? 'way' : 'node',
    (51.1 + (i % 89) / 1000).toFixed(7),
    (7 + (i % 83) / 1000).toFixed(7),
    i % 2 === 0 ? 'Testweg' : 'Teststraße',
    String(1 + i * step),
    i % 2 === 0 ? '10000' : '10001',
    i % 5 === 0 ? '' : 'Teststadt',
    '',
  ].join('\t'));
}

function csv(lines: readonly string[], count: number | null = lines.length): string {
  const head = count === null ? [] : [['count', '', '', '', '', '', '', String(count)].join('\t')];
  return `${[...head, ...lines].join('\n')}\n`;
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

async function* once(text: string): AsyncGenerator<Uint8Array> {
  yield enc.encode(text);
}

/** The page's whole list for the same answer: every label, neighbours included, in its order. */
async function pageList(text: string): Promise<string[]> {
  const pool = await readOverpassPool(once(text), 'Teststadt');
  if (!pool.ok) throw new Error(pool.reason);
  return orderForVerification(expandWithNeighbours(pool.addresses)).map((a) => a.label);
}

describe('poolStep', () => {
  it('asks the page\'s two questions and answers the page\'s list: neighbours included, in its order', async () => {
    const text = csv(cityLines(400, 3));
    const { fetchFn, calls } = services({ search: json(200, [BOX]), overpass: new Response(text) });
    const answer = await poolStep('Teststadt', { fetchFn });
    expect(calls.map((c) => c.url)).toEqual([nominatimSearchUrl('Teststadt'), overpassUrl(box)]);
    const page = await pageList(text);
    expect(page.length).toBeGreaterThan(400);
    expect(page.length).toBeLessThan(PREWARM_LABELS);
    expect(answer).toEqual({ ok: true, found: 400, labels: page });
  });

  it('answers only the first ten thousand labels of a city whose list is longer', async () => {
    const text = csv(cityLines(1200, 70));
    const answer = await poolStep('Teststadt', { fetchFn: services({ search: json(200, [BOX]), overpass: new Response(text) }).fetchFn });
    const page = await pageList(text);
    expect(page.length).toBeGreaterThan(PREWARM_LABELS);
    if (!answer.ok) throw new Error(answer.reason);
    expect(answer.labels).toEqual(page.slice(0, PREWARM_LABELS));
    const direct = await firstLabelsInOrder(once(text), 'Teststadt', PREWARM_LABELS);
    expect(direct.ok && direct.labels).toEqual(answer.labels);
  }, 30_000);

  it('names itself to the public services, with no address of ours in the name', async () => {
    const { fetchFn, calls } = services({ search: json(200, [BOX]), overpass: new Response(csv(cityLines(400))) });
    await poolStep('Teststadt', { fetchFn });
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.headers.get('user-agent')).toBe(PREWARM_USER_AGENT);
    expect(PREWARM_USER_AGENT).not.toMatch(/@/);
  });

  it('refuses a city the page refuses', async () => {
    const few = cityLines(MIN_MAPPED_ADDRESSES - 1);
    const small = services({ search: json(200, [BOX]), overpass: new Response(csv(few)) });
    expect(await poolStep('Teststadt', { fetchFn: small.fetchFn })).toEqual({ ok: false, reason: 'too_few_addresses', found: few.length });

    const enough = services({ search: json(200, [BOX]), overpass: new Response(csv(cityLines(MIN_MAPPED_ADDRESSES))) });
    expect((await poolStep('Teststadt', { fetchFn: enough.fetchFn })).ok).toBe(true);

    const nowhere = services({ search: json(200, []) });
    expect(await poolStep('Teststadt', { fetchFn: nowhere.fetchFn })).toEqual({ ok: false, reason: 'city_not_found' });
    expect(nowhere.calls).toHaveLength(1);
  });

  it('defers a city when a public service does not answer, or answers part of a list, and never throws', async () => {
    const lines = cityLines(400);
    const cases = [
      { search: new Error('network') },
      { search: json(429, {}) },
      { search: json(200, [BOX]), overpass: json(504, {}) },
      { search: json(200, [BOX]), overpass: new Error('aborted') },
      { search: json(200, [BOX]), overpass: new Response('not csv', { status: 200 }) },
      // A cut answer: fewer lines than its count, or a last line cut short. A part of a list is another order.
      { search: json(200, [BOX]), overpass: new Response(csv(lines.slice(0, 350), 400)) },
      { search: json(200, [BOX]), overpass: new Response(csv(lines).slice(0, -12)) },
      // No count line at all: Overpass's remark when its own budget runs out.
      { search: json(200, [BOX]), overpass: new Response(csv(lines, null)) },
    ];
    for (const answer of cases) {
      expect(await poolStep('Teststadt', { fetchFn: services(answer).fetchFn })).toEqual({ ok: false, reason: 'pool_unavailable' });
    }
  });

  it('leaves out a label the geocode step would refuse, so one odd address cannot stop a city', async () => {
    const odd = cityLines(400).map((line, i) => {
      const fields = line.split('\t');
      if (i === 7) fields[3] = `Test${'x'.repeat(220)}straße`;
      if (i === 8) fields[3] = 'Test\u0007weg';
      return fields.join('\t');
    });
    const text = csv(odd);
    const page = await pageList(text);
    // The geocode step's own rule, written out here: at most 200 characters, no control character.
    // eslint-disable-next-line no-control-regex
    const takes = (label: string) => label.length <= 200 && !/[\u0000-\u001f\u007f]/.test(label);
    expect(page.filter((l) => !takes(l)).length).toBeGreaterThan(2);
    const answer = await poolStep('Teststadt', { fetchFn: services({ search: json(200, [BOX]), overpass: new Response(text) }).fetchFn });
    if (!answer.ok) throw new Error(answer.reason);
    expect(answer.labels).toEqual(page.filter(takes).slice(0, PREWARM_LABELS));
  });

  it('refuses an answer over the size limit, and the limit holds a large city many times over', async () => {
    const text = csv(cityLines(400));
    const size = enc.encode(text).byteLength;
    const over = services({ search: json(200, [BOX]), overpass: new Response(text) });
    expect(await poolStep('Teststadt', { fetchFn: over.fetchFn, maxBytes: size - 1 })).toEqual({ ok: false, reason: 'pool_too_large' });
    const at = services({ search: json(200, [BOX]), overpass: new Response(text) });
    expect((await poolStep('Teststadt', { fetchFn: at.fetchFn, maxBytes: size })).ok).toBe(true);
    // A large city's answer is about 10.5 MB as CSV.
    expect(OVERPASS_MAX_BYTES).toBeGreaterThanOrEqual(8 * 10.5 * 1024 * 1024);
  });
});
