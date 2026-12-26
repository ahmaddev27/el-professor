/**
 * The simulator's address order (`sim-address-order.ts`): the same pool and the same order
 * as the implementations it replaced, an Overpass CSV read the same whatever its chunking,
 * and a streamed top-k that is exactly the first labels of the full order.
 * Every pool here is invented: "Teststraße", "Musterstadt", postcodes 99xxx.
 *
 * Mutation controls (each applied to the module, the named tests failed, each restored):
 *   - expansion: every real label seeds its number, not only one written `street number, rest`
 *       -> "expands exactly as the old code", "treats each odd label as the old code did"
 *   - expansion: the safe-integer gate removed -> the run never ends on the 20-digit number (killed)
 *   - order: equal-hash runs left in position order -> "orders equal hashes by label, then by first appearance"
 *   - order: the packed key without its position -> both order tests and both top-k order tests
 *   - reader: quotes not undone -> "undoes Overpass' quoting", "reads the same whatever the chunking"
 *   - reader: the decoder without `stream: true` -> "reads the same whatever the chunking", "is the slice ..."
 *   - reader: the count compared with `<` instead of `!==` -> "refuses a cut answer, ..."
 *   - reader: the count compared with `>` instead of `!==` -> "refuses a complete answer with one element line fewer ..."
 *   - reader: a line break inside a quoted field read as the end of the record (no join)
 *       -> "reads a tab or a line break inside a quoted field ...", for both readers
 *   - reader: every line split on the separator, quotes ignored (the old order: split, then unquote)
 *       -> "reads a tab or a line break inside a quoted field ..."
 *   - reader: an answer ending inside a quoted field accepted -> "refuses an answer ending inside a quoted field"
 *   - reader: an element record of the wrong width read as an element -> "refuses a terminated element line ..."
 *   - reader: the safe-integer test of the count removed -> "refuses a count line whose number is not a number"
 *   - top-k: a label of the ceiling's own hash refused (`<` instead of `<=`) -> "keeps a label of the ceiling's own hash ..."
 *   - reader: a missing count line accepted -> "refuses an answer with no count line, ...", "refuses what the full reader refuses"
 *   - reader: a last line cut short not checked -> "refuses a cut answer, ...", "refuses what the full reader refuses"
 *   - top-k: the ceiling taken from the first kept label -> "is the slice of the full order, ..."
 *   - top-k: a neighbour's hash built without the space after the street -> both top-k order tests
 *   - top-k: the distinct count replaced by the address count -> "counts distinct labels exactly below ..."
 *   - reader: a line still waiting for its line break never measured -> "stops reading at a line past the limit ..."
 *   - reader: a terminated line never measured in forEachLine -> "hands every line up to the limit to the visitor ..."
 *   - reader: a record's lines inside a quoted field not added up -> "takes a line of MAX_LINE_LENGTH ...", "stops reading ..."
 *   - reader: the limit 32 Ki, or a line of exactly the limit refused (`>=`) -> "takes a line of MAX_LINE_LENGTH ..."
 *   - reader: the body left running when the reader stops early (no cancel) -> "stops reading at a line past the limit ..."
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_LINE_LENGTH, MIN_MAPPED_ADDRESSES, NEIGHBOUR_REACH, expandWithNeighbours, firstLabelsInOrder, labelHash, orderForVerification,
  forEachLine, overpassCsvQuery, readOverpassCsv, readOverpassLine, readOverpassPool, streamChunks,
  type AddressPoint,
} from './sim-address-order.ts';

// ── The implementations this module replaced, kept verbatim as the reference ──

function oldLabelHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function oldParseAddressLabel(label: string): { street: string; number: number; rest: string } | null {
  const comma = label.indexOf(',');
  if (comma < 0) return null;
  const head = label.slice(0, comma).trim();
  const rest = label.slice(comma + 1).trim();
  if (!rest) return null;
  const match = /^(.+?)\s+(\d+)[a-zA-Z]?$/.exec(head);
  if (!match) return null;
  const street = match[1].trim();
  const number = Number(match[2]);
  if (!street || !Number.isInteger(number) || number < 1) return null;
  return { street, number, rest };
}

/** `addressNeighbours.ts` as it was on 3a3ce1f9. */
function oldExpandWithNeighbours(real: readonly AddressPoint[], reach: number = NEIGHBOUR_REACH): AddressPoint[] {
  const seen = new Set(real.map(a => a.label));
  const out: AddressPoint[] = [...real];
  const span = Math.max(0, Math.trunc(reach));
  if (span === 0) return out;
  for (const source of real) {
    const parsed = oldParseAddressLabel(source.label);
    if (!parsed) continue;
    for (let n = Math.max(1, parsed.number - span); n <= parsed.number + span; n++) {
      if (n === parsed.number) continue;
      const label = `${parsed.street} ${n}, ${parsed.rest}`;
      if (seen.has(label)) continue;
      seen.add(label);
      const maxMoveMeters = Math.min(400, 100 + Math.abs(n - parsed.number) * 18);
      out.push({ label, lat: source.lat, lon: source.lon, maxMoveMeters });
    }
  }
  return out;
}

/** `travelModel.ts`' `orderForVerification` as it was on 3a3ce1f9. */
function oldOrderForVerification<T extends { label: string }>(pool: readonly T[]): T[] {
  const unique = new Map<string, T>();
  for (const a of pool) if (!unique.has(a.label)) unique.set(a.label, a);
  return [...unique.values()]
    .map(a => ({ a, h: oldLabelHash(a.label) }))
    .sort((x, y) => x.h - y.h || x.a.label.localeCompare(y.a.label))
    .map(x => x.a);
}

/** The JSON reader `overpassPool.ts` had on 3a3ce1f9, the reference for a label read out of the CSV. */
interface OverpassElement {
  type?: string;
  lat?: unknown;
  lon?: unknown;
  center?: { lat?: unknown; lon?: unknown };
  tags?: Record<string, string | undefined>;
}
const text = (v: string | undefined): string => (v ?? '').trim();

function position(e: OverpassElement): { lat: number; lon: number } | null {
  const lat = Number(e.type === 'way' ? e.center?.lat : e.lat);
  const lon = Number(e.type === 'way' ? e.center?.lon : e.lon);
  const present = e.type === 'way' ? e.center?.lat !== undefined && e.center?.lon !== undefined : e.lat !== undefined && e.lon !== undefined;
  return present && Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

function oldParseOverpassElements(elements: readonly OverpassElement[], fallbackPlace: string): AddressPoint[] {
  const seen = new Map<string, AddressPoint>();
  for (const e of elements) {
    const street = text(e.tags?.['addr:street']);
    const number = text(e.tags?.['addr:housenumber']);
    const postcode = text(e.tags?.['addr:postcode']);
    const place = text(e.tags?.['addr:city']) || fallbackPlace.trim();
    const at = position(e);
    if (!street || !number || !postcode || !place || !at) continue;
    const label = `${street} ${number}, ${postcode} ${place}, Deutschland`;
    if (!seen.has(label)) seen.set(label, { label, ...at });
  }
  return [...seen.values()];
}

// ── Invented pools ──

/** A small deterministic generator, so a failing pool can be rebuilt from its seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const ODD_HEADS = [
  'Teststraße  25', 'Teststraße 25a', 'Teststraße 07', 'Teststraße 25-27', 'Teststraße 73,75,77',
  'Teststraße', 'Am Testplatz 3 b', 'Teststraße 0', 'Teststraße 25', 'Teststraße 26',
];

function randomPool(seed: number, size: number): AddressPoint[] {
  const random = rng(seed);
  const pool: AddressPoint[] = [];
  for (let i = 0; i < size; i++) {
    const street = `Teststraße ${Math.floor(random() * 12)}`;
    const number = 1 + Math.floor(random() * 90);
    const postcode = 99000 + Math.floor(random() * 3);
    pool.push({ label: `${street} ${number}, ${postcode} Musterstadt, Deutschland`, lat: 50 + random(), lon: 7 + random() });
    if (random() < 0.08) pool.push({ ...pool[pool.length - 1] }); // the same label twice
    if (random() < 0.05) {
      const head = ODD_HEADS[Math.floor(random() * ODD_HEADS.length)];
      pool.push({ label: `${head}, ${postcode} Musterstadt, Deutschland`, lat: 50, lon: 7 });
    }
  }
  return pool;
}

describe('expandWithNeighbours', () => {
  it('expands exactly as the old code: same entries, same order, same fields', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const pool = randomPool(seed, 40 + seed * 7);
      for (const reach of [NEIGHBOUR_REACH, 1, 5, 0, -3, 2.7]) {
        expect(JSON.stringify(expandWithNeighbours(pool, reach))).toBe(JSON.stringify(oldExpandWithNeighbours(pool, reach)));
      }
    }
  });

  it('treats each odd label as the old code did', () => {
    const pool = ODD_HEADS.map((head, i) => ({ label: `${head}, 99001 Musterstadt, Deutschland`, lat: 50 + i, lon: 7 }));
    expect(expandWithNeighbours(pool)).toEqual(oldExpandWithNeighbours(pool));
    // "Teststraße 07" is not written the way its own number is, so 7 is still offered.
    expect(expandWithNeighbours(pool).map(a => a.label)).toContain('Teststraße 7, 99001 Musterstadt, Deutschland');
  });

  it('gives a 20-digit house number no neighbours (the old code never ended on it)', () => {
    const huge = { label: 'Teststraße 12345678901234567890, 99001 Musterstadt, Deutschland', lat: 50, lon: 7 };
    const near = { label: 'Teststraße 5, 99001 Musterstadt, Deutschland', lat: 50, lon: 7 };
    const out = expandWithNeighbours([huge, near]);
    expect(out.slice(0, 2)).toEqual([huge, near]);
    expect(out).toHaveLength(2 + 4 + NEIGHBOUR_REACH); // 5's neighbours 1..37 less 5 itself
  });
});

describe('orderForVerification', () => {
  it('orders exactly as the old code, on expanded pools', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const pool = expandWithNeighbours(randomPool(seed, 60 + seed * 11));
      expect(orderForVerification(pool)).toEqual(oldOrderForVerification(pool));
    }
  });

  it('orders equal hashes by label, then by first appearance', () => {
    // Two texts FNV-1a puts on one hash ("costarring"/"liquid" is the classic pair).
    expect(labelHash('costarring')).toBe(labelHash('liquid'));
    const pool = [
      { label: 'liquid', lat: 1, lon: 1 }, { label: 'costarring', lat: 2, lon: 2 },
      { label: 'liquid', lat: 3, lon: 3 }, { label: 'Teststraße 1, 99001 Musterstadt, Deutschland', lat: 4, lon: 4 },
    ];
    expect(orderForVerification(pool)).toEqual(oldOrderForVerification(pool));
    expect(orderForVerification(pool).filter(a => a.lat < 4).map(a => a.lat)).toEqual([2, 1]);
  });

  it('keeps the first of two entries with one label', () => {
    const pool = [{ label: 'a', lat: 1, lon: 1 }, { label: 'a', lat: 2, lon: 2 }];
    expect(orderForVerification(pool)).toEqual([{ label: 'a', lat: 1, lon: 1 }]);
  });
});

// ── The Overpass CSV ──

const enc = new TextEncoder();
const SEP = ',';

function csvLine(type: string, lat: string, lon: string, street: string, number: string, postcode: string, city: string, count = ''): string {
  return [type, lat, lon, street, number, postcode, city, count].join(SEP);
}

/** One element of an Overpass answer, as its tags hold it. */
interface Row {
  lat: number;
  lon: number;
  street: string;
  number: string;
  postcode: string;
  city: string;
}

/**
 * Overpass' quoting (`escape_csv` in its `output_csv.cc`): a field holding a comma, a quote or a
 * line break goes in quotes, inner quotes doubled, the line break written as it is. A tab is not quoted.
 */
function quoted(field: string): string {
  return /[",\n]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
}

const ODD_NUMBERS = ['25a', '07', '25-27', '73,75,77', '3 b', '0', '12345678901234567890'];
const ODD_STREETS = ['Am  Testplatz', 'Am "Alten" Tor', ' Teststraße ', 'Teststraße, Hof', 'Test\tgasse', 'Am Test-\nplatz'];

/** Invented elements with every oddity the reader and the expansion must survive. */
function randomRows(seed: number, size: number): Row[] {
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
  const rows: Row[] = [];
  for (let i = 0; i < size; i++) {
    const row: Row = {
      lat: 50 + random(), lon: 7 + random(),
      street: random() < 0.1 ? pick(ODD_STREETS) : `Teststraße ${Math.floor(random() * 12)}`,
      number: random() < 0.1 ? pick(ODD_NUMBERS) : String(1 + Math.floor(random() * 90)),
      postcode: String(99000 + Math.floor(random() * 3)),
      city: random() < 0.1 ? '' : 'Musterstadt',
    };
    rows.push(row);
    if (random() < 0.08) rows.push({ ...row, lat: row.lat + 0.001 }); // the same label twice, another point
  }
  return rows;
}

function csvOf(rows: readonly Row[], options: { count?: number | null } = {}): string {
  const lines = rows.map((r, i) => csvLine(
    i % 2 ? 'way' : 'node', String(r.lat), String(r.lon), quoted(r.street), quoted(r.number), quoted(r.postcode), quoted(r.city),
  ));
  const count = options.count === undefined ? rows.length : options.count;
  const head = count === null ? [] : [csvLine('count', '', '', '', '', '', '', String(count))];
  return [...head, ...lines].join('\n') + '\n';
}

const ONE_ROW: Row[] = [{ lat: 50, lon: 7, street: 'Teststraße', number: '1', postcode: '99001', city: 'Musterstadt' }];

async function* chunked(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield bytes.slice(at, at + size);
}

describe('overpassCsvQuery', () => {
  it('asks for addressed nodes and ways in the box, counted, then at their centres, as comma-separated lines', () => {
    const query = overpassCsvQuery({ south: 50, west: 7, north: 51, east: 8 });
    expect(query).toBe(
      '[out:csv(::type,::lat,::lon,"addr:street","addr:housenumber","addr:postcode","addr:city",::count;false;",")][timeout:120];'
      + '(node["addr:housenumber"]["addr:street"]["addr:postcode"](50,7,51,8);'
      + 'way["addr:housenumber"]["addr:street"]["addr:postcode"](50,7,51,8););'
      + 'out count;out center tags;',
    );
  });
});

describe('the CSV reader', () => {
  it('undoes Overpass\' quoting', () => {
    const line = readOverpassLine(csvLine('node', '50.1', '7.2', '"Am ""Alten"" Tor"', '"25,27"', '99001', 'Musterstadt'), 'X');
    expect(line).toEqual({ kind: 'element', address: { label: 'Am "Alten" Tor 25,27, 99001 Musterstadt, Deutschland', lat: 50.1, lon: 7.2 } });
    expect(readOverpassLine(csvLine('way', '50', '7', '"Teststraße, Hof"', '1', '99001', '"Muster,stadt"'), 'X')).toEqual({
      kind: 'element', address: { label: 'Teststraße, Hof 1, 99001 Muster,stadt, Deutschland', lat: 50, lon: 7 },
    });
    // A tab is plain data in a comma-separated answer: Overpass writes it bare.
    expect(readOverpassLine(csvLine('node', '50', '7', 'Test\tgasse', '1', '99001', 'M'), 'X')).toEqual({
      kind: 'element', address: { label: 'Test\tgasse 1, 99001 M, Deutschland', lat: 50, lon: 7 },
    });
  });

  it('trims every field and falls back to the searched place', () => {
    expect(readOverpassLine(csvLine('way', ' 50.5 ', '7.5', '  Teststraße ', ' 3 ', '99001 ', ''), '  Musterstadt ')).toEqual({
      kind: 'element', address: { label: 'Teststraße 3, 99001 Musterstadt, Deutschland', lat: 50.5, lon: 7.5 },
    });
  });

  it('keeps an element line without a field or a point as an element, with no address', () => {
    for (const line of [
      csvLine('node', '50', '7', '', '3', '99001', 'M'), csvLine('node', '50', '7', 'S', '', '99001', 'M'),
      csvLine('node', '50', '7', 'S', '3', '', 'M'), csvLine('node', '', '7', 'S', '3', '99001', 'M'),
      csvLine('way', '50', 'x', 'S', '3', '99001', 'M'),
    ]) expect(readOverpassLine(line, 'M')).toEqual({ kind: 'element', address: null });
    expect(readOverpassLine(csvLine('node', '50', '7', 'S', '3', '99001', ''), ' ')).toEqual({ kind: 'element', address: null });
    expect(readOverpassLine('', 'M')).toEqual({ kind: 'blank' });
    expect(readOverpassLine('relation,1', 'M')).toEqual({ kind: 'other' });
    // A node or a way without exactly one field per column is a broken answer, not an element.
    for (const line of ['node', 'way,50,7,S,3,99001,M', 'node,50,7,S,3,99001,M,,', 'node,50,7,"S,3,99001,M,']) {
      expect(readOverpassLine(line, 'M')).toEqual({ kind: 'broken' });
    }
    expect(readOverpassLine(csvLine('count', '', '', '', '', '', '', '42'), 'M')).toEqual({ kind: 'count', total: 42 });
  });

  it('reads the same whatever the chunking: inside a line, inside a quoted field, inside a two-byte letter', async () => {
    const text = [
      csvLine('count', '', '', '', '', '', '', '3'),
      csvLine('node', '50.1', '7.1', '"Teststraße, Ü"', '1', '99001', 'Müsterstadt'),
      csvLine('way', '50.2', '7.2', 'Ößweg', '2', '99001', ''),
      csvLine('node', '50.3', '7.3', 'Teststraße', '3', '99001', 'Musterstadt'),
    ].join('\n');
    const bytes = enc.encode(text);
    const whole = await readOverpassPool(chunked(bytes, bytes.length), 'Fallstadt');
    expect(whole).toEqual({
      ok: true,
      addresses: [
        { label: 'Teststraße, Ü 1, 99001 Müsterstadt, Deutschland', lat: 50.1, lon: 7.1 },
        { label: 'Ößweg 2, 99001 Fallstadt, Deutschland', lat: 50.2, lon: 7.2 },
        { label: 'Teststraße 3, 99001 Musterstadt, Deutschland', lat: 50.3, lon: 7.3 },
      ],
    });
    // Every border position, so each lands once inside a line, a quoted field and the two bytes of a letter.
    for (let size = 1; size <= 9; size++) {
      expect(await readOverpassPool(chunked(bytes, size), 'Fallstadt')).toEqual(whole);
      const lines: string[] = [];
      await forEachLine(chunked(bytes, size), line => { lines.push(line); });
      expect(lines.join('\n')).toBe(text);
    }
  });

  it('reads a tab or a line break inside a quoted field as part of it, with the label the JSON reader gave', async () => {
    const tags = (street: string, number: string, city?: string) => ({
      'addr:street': street, 'addr:housenumber': number, 'addr:postcode': '99001', ...(city === undefined ? {} : { 'addr:city': city }),
    });
    const elements: OverpassElement[] = [
      { type: 'node', lat: 50.1, lon: 7.1, tags: tags('Am Test-\nplatz', '1', 'Musterstadt') },
      { type: 'way', center: { lat: 50.2, lon: 7.2 }, tags: tags('Test\tweg, Hof', '2', 'Musterstadt') },
      { type: 'node', lat: 50.3, lon: 7.3, tags: tags('Am "Neuen"\nTor', '3\n5') },
      { type: 'node', lat: 50.4, lon: 7.4, tags: tags('Test\tgasse', '4', 'Musterstadt') },
      { type: 'way', center: { lat: 50.5, lon: 7.5 }, tags: tags('Teststraße', '5', 'Muster\n\nstadt') },
    ];
    const rows: Row[] = elements.map(e => ({
      lat: Number(e.lat ?? e.center?.lat), lon: Number(e.lon ?? e.center?.lon),
      street: e.tags!['addr:street']!, number: e.tags!['addr:housenumber']!, postcode: e.tags!['addr:postcode']!, city: e.tags!['addr:city'] ?? '',
    }));
    const csv = csvOf(rows);
    const expected = oldParseOverpassElements(elements, 'Fallstadt');
    expect(expected.map(a => a.label)).toEqual([
      'Am Test-\nplatz 1, 99001 Musterstadt, Deutschland',
      'Test\tweg, Hof 2, 99001 Musterstadt, Deutschland',
      'Am "Neuen"\nTor 3\n5, 99001 Fallstadt, Deutschland',
      'Test\tgasse 4, 99001 Musterstadt, Deutschland',
      'Teststraße 5, 99001 Muster\n\nstadt, Deutschland',
    ]);
    const bytes = enc.encode(csv);
    // Every border position, the ones inside the quoted fields and right after a line break inside one included.
    for (let size = 1; size <= bytes.length; size++) {
      expect(await readOverpassPool(chunked(bytes, size), 'Fallstadt')).toEqual({ ok: true, addresses: expected });
    }
    const order = orderForVerification(expandWithNeighbours(expected)).map(a => a.label);
    for (const size of [1, 3, 7, 64, bytes.length]) {
      const first = await firstLabelsInOrder(chunked(bytes, size), 'Fallstadt', 10_000);
      expect(first).toMatchObject({ ok: true, elements: elements.length, addresses: elements.length });
      expect(first.ok && first.labels).toEqual(order);
    }
  });

  it('refuses an answer ending inside a quoted field, wherever it ends there', async () => {
    const head = csvLine('count', '', '', '', '', '', '', '1');
    const whole = `${head}\n${csvLine('node', '50', '7', 'Teststraße', '1', '99001', 'M')}\n`;
    expect(await readOverpassPool(chunked(enc.encode(whole), 64), 'M')).toMatchObject({ ok: true });
    // One element as counted, then a line opening a quoted field that never closes.
    for (const tail of ['node,50,7,"Am Test-', 'node,50,7,"Am Test-\n', 'node,50,7,"Am Test-\nplatz",1,99001,M,\n"', '"']) {
      const bytes = enc.encode(whole + tail);
      for (const size of [1, 5, 64]) {
        expect(await readOverpassPool(chunked(bytes, size), 'M')).toMatchObject({ ok: false, reason: 'cut_answer' });
        expect(await firstLabelsInOrder(chunked(bytes, size), 'M', 10)).toMatchObject({ ok: false, reason: 'cut_answer' });
      }
    }
  });

  it('refuses a terminated element line with a column missing or one too many, rather than count it as an element', async () => {
    const head = csvLine('count', '', '', '', '', '', '', '2');
    const good = csvLine('node', '50', '7', 'Teststraße', '1', '99001', 'M');
    for (const odd of ['way,50,7,Teststraße,2,99001,M', 'way,50,7,Teststraße,2,99001,M,,', 'node']) {
      const bytes = enc.encode(`${head}\n${good}\n${odd}\n`);
      expect(await readOverpassPool(chunked(bytes, 64), 'M')).toMatchObject({ ok: false, reason: 'cut_answer' });
      expect(await firstLabelsInOrder(chunked(bytes, 64), 'M', 10)).toMatchObject({ ok: false, reason: 'cut_answer' });
    }
  });

  it('takes a line of MAX_LINE_LENGTH characters and refuses a longer one, a quoted field over several lines counted whole', async () => {
    expect(MAX_LINE_LENGTH).toBe(64 * 1024);
    const head = csvLine('count', '', '', '', '', '', '', '1');
    const bare = (pad: number) => csvLine('node', '50', '7', `Teststraße ${'a'.repeat(pad)}`, '1', '99001', 'M');
    const multi = (pad: number) => csvLine('node', '50', '7', quoted(`Am Test-\n${'b'.repeat(pad)}`), '1', '99001', 'M');
    for (const record of [bare, multi]) {
      const exact = MAX_LINE_LENGTH - record(0).length;
      expect(record(exact)).toHaveLength(MAX_LINE_LENGTH);
      for (const end of ['\n', '']) {
        const fits = enc.encode(`${head}\n${record(exact)}${end}`);
        const over = enc.encode(`${head}\n${record(exact + 1)}${end}`);
        for (const size of [4096, fits.length]) {
          expect(await readOverpassPool(chunked(fits, size), 'M')).toMatchObject({ ok: true, addresses: [{ lat: 50 }] });
          expect(await firstLabelsInOrder(chunked(fits, size), 'M', 1)).toMatchObject({ ok: true, addresses: 1 });
          expect(await readOverpassPool(chunked(over, size), 'M')).toMatchObject({ ok: false, reason: 'cut_answer' });
          expect(await firstLabelsInOrder(chunked(over, size), 'M', 1)).toMatchObject({ ok: false, reason: 'cut_answer' });
        }
      }
    }
  });

  it('stops reading at a line past the limit, and ends the download: no line break, or a quoted field that never closes', async () => {
    const head = `${csvLine('count', '', '', '', '', '', '', '1')}\n`;
    // 2000 pieces of 1 KiB each: a reader without the limit would ask for every one.
    const answers: Array<[string, (i: number) => string]> = [
      ['no line break', (i) => (i === 0 ? `${head}node,50,7,` : 'x'.repeat(1024))],
      ['an open quoted field', (i) => (i === 0 ? `${head}node,50,7,"Am Test-` : `${'y'.repeat(1023)}\n`)],
    ];
    for (const [name, piece] of answers) {
      for (const read of [
        (body: ReadableStream<Uint8Array>) => readOverpassPool(streamChunks(body), 'M'),
        (body: ReadableStream<Uint8Array>) => firstLabelsInOrder(streamChunks(body), 'M', 10),
      ]) {
        let pulls = 0;
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls === 2000) controller.enqueue(enc.encode(',1,99001,M\n'));
            else if (pulls > 2000) controller.close();
            else controller.enqueue(enc.encode(piece(pulls)));
            pulls += 1;
          },
          cancel() { cancelled = true; },
        });
        expect(await read(body), name).toMatchObject({ ok: false, reason: 'cut_answer' });
        await new Promise((done) => setTimeout(done, 0));
        expect(pulls, name).toBeLessThan(80);
        expect(cancelled, name).toBe(true);
      }
    }
  });

  it('hands every line up to the limit to the visitor, and says why it stopped', async () => {
    const lines = (text: string, maxLine: number, stopAt?: string) => {
      const seen: string[] = [];
      const bytes = enc.encode(text);
      return forEachLine(chunked(bytes, bytes.length), (line) => {
        seen.push(line);
        return line !== stopAt;
      }, maxLine).then((end) => ({ end, seen }));
    };
    expect(await lines('abc\n0123456789\nxy', 10)).toEqual({ end: 'end', seen: ['abc', '0123456789', 'xy'] });
    expect(await lines('abc\n0123456789a\nxy', 10)).toEqual({ end: 'too_long', seen: ['abc'] });
    expect(await lines('abc\n0123456789a', 10)).toEqual({ end: 'too_long', seen: ['abc'] });
    expect(await lines('abc\nde\nxy', 10, 'de')).toEqual({ end: 'stopped', seen: ['abc', 'de'] });
  });

  it('reads the body of a stream through its reader', async () => {
    const text = csvOf(ONE_ROW);
    const body = new Response(text).body!;
    expect(await readOverpassPool(streamChunks(body), 'M')).toMatchObject({ ok: true, addresses: [{ lat: 50, lon: 7 }] });
  });

  it('refuses a cut answer, one ending inside its last line, and one with a line too many', async () => {
    const rows = randomRows(3, 30);
    const full = enc.encode(csvOf(rows));
    expect(await readOverpassPool(chunked(full, 64), 'M')).toMatchObject({ ok: true });
    const cut = full.slice(0, Math.floor(full.length * 0.6));
    expect(await readOverpassPool(chunked(cut, 64), 'M')).toMatchObject({ ok: false, reason: 'cut_answer', count: rows.length });
    // The last line cut short still starts with "node" or "way": the count alone would pass it.
    for (const lost of [2, 9, 20]) {
      const short = full.slice(0, full.length - lost);
      expect(await readOverpassPool(chunked(short, 64), 'M')).toMatchObject({ ok: false, reason: 'cut_answer', elements: rows.length - 1 });
    }
    // An answer whose last line is whole but carries no line break is complete.
    expect(await readOverpassPool(chunked(full.slice(0, full.length - 1), 64), 'M')).toMatchObject({ ok: true });
    const extra = enc.encode(csvOf(rows, { count: rows.length - 1 }));
    expect(await readOverpassPool(chunked(extra, 64), 'M')).toMatchObject({ ok: false, reason: 'cut_answer' });
  });

  it('refuses a complete answer with one element line fewer than its count, ending at a line break', async () => {
    const rows = randomRows(3, 30);
    const fewer = enc.encode(csvOf(rows, { count: rows.length + 1 }));
    expect(new TextDecoder().decode(fewer).endsWith('\n')).toBe(true);
    expect(await readOverpassPool(chunked(fewer, 64), 'M')).toMatchObject({ ok: false, reason: 'cut_answer', elements: rows.length, count: rows.length + 1 });
    expect(await firstLabelsInOrder(chunked(fewer, 64), 'M', 10)).toMatchObject({ ok: false, reason: 'cut_answer' });
  });

  it('refuses a count line whose number is not a number', async () => {
    for (const total of ['abc', '', '1.5', '-1e400', '9007199254740993']) {
      const bytes = enc.encode(`${csvLine('count', '', '', '', '', '', '', total)}\n${csvLine('node', '50', '7', 'S', '1', '99001', 'M')}\n`);
      expect(await readOverpassPool(chunked(bytes, 64), 'M')).toMatchObject({ ok: false, reason: 'missing_count' });
      expect(await firstLabelsInOrder(chunked(bytes, 64), 'M', 10)).toMatchObject({ ok: false, reason: 'missing_count' });
    }
  });

  it('refuses an answer with no count line, a second one, or one after the first element', async () => {
    const none = enc.encode(csvOf(ONE_ROW, { count: null }));
    expect(await readOverpassPool(chunked(none, 64), 'M')).toMatchObject({ ok: false, reason: 'missing_count', count: null });
    const countLine = csvLine('count', '', '', '', '', '', '', '1');
    const twice = enc.encode(`${countLine}\n${csvOf(ONE_ROW)}`);
    expect(await readOverpassPool(chunked(twice, 64), 'M')).toMatchObject({ ok: false, reason: 'missing_count' });
    const late = enc.encode(`${csvOf(ONE_ROW, { count: null })}${countLine}\n`);
    expect(await readOverpassPool(chunked(late, 64), 'M')).toMatchObject({ ok: false, reason: 'missing_count' });
    const empty = enc.encode('');
    expect(await readOverpassPool(chunked(empty, 64), 'M')).toMatchObject({ ok: false, reason: 'missing_count' });
  });

  it('counts an element line it cannot use, so a complete answer is not mistaken for a cut one', async () => {
    const text = `${csvLine('count', '', '', '', '', '', '', '2')}\n${csvLine('node', '50', '7', '', '1', '99001', 'M')}\n${csvLine('way', '50', '7', 'S', '1', '99001', 'M')}\n`;
    expect(await readOverpassCsv(chunked(enc.encode(text), 7), 'M', () => {})).toEqual({ ok: true, elements: 2, other: 0 });
  });
});

describe('firstLabelsInOrder', () => {
  async function fullOrder(text: Uint8Array): Promise<string[]> {
    const read = await readOverpassPool(chunked(text, 4096), 'Musterstadt');
    if (!read.ok) throw new Error(read.reason);
    return orderForVerification(expandWithNeighbours(read.addresses)).map(a => a.label);
  }

  it('is the slice of the full order, for every limit, and the whole order when the list is shorter', async () => {
    for (const seed of [4, 9, 17]) {
      const text = enc.encode(csvOf(randomRows(seed, 220)));
      const order = await fullOrder(text);
      expect(order.length).toBeGreaterThan(1000);
      for (const limit of [1, 2, 7, 100, 333, order.length - 1, order.length, order.length + 50, 100_000]) {
        const first = await firstLabelsInOrder(chunked(text, 1000), 'Musterstadt', limit);
        expect(first.ok && first.labels).toEqual(order.slice(0, limit));
      }
      expect(await firstLabelsInOrder(chunked(text, 1000), 'Musterstadt', 0)).toMatchObject({ ok: true, labels: [] });
    }
  });

  it('keeps a label of the ceiling\'s own hash that comes after the ceiling was set, at the limit', async () => {
    // Two invented labels FNV-1a puts on one hash, found by a search; "1-3" gives neither a neighbour.
    const LATER = 'Testogfzuhfweg'; // sorts after its twin, and comes first in the answer
    const EARLIER = 'Testhkwioneweg'; // sorts before it, and comes last
    const label = (street: string) => `${street} 1-3, 99001 Musterstadt, Deutschland`;
    const tie = labelHash(label(LATER));
    expect(labelHash(label(EARLIER))).toBe(tie);
    expect(label(EARLIER).localeCompare(label(LATER))).toBeLessThan(0);
    // Two labels below that hash and three above, so the first prune of a top 3 ends on LATER.
    const fillers = Array.from({ length: 200 }, (_, i) => `Testweg ${i + 1}-1`);
    const below = fillers.filter(s => labelHash(label(s)) < tie).slice(0, 2);
    const above = fillers.filter(s => labelHash(label(s)) > tie).slice(0, 3);
    expect([below.length, above.length]).toEqual([2, 3]);
    const row = (street: string) => ({ ...ONE_ROW[0], street, number: '1-3' });
    const text = enc.encode(csvOf([LATER, ...below, ...above, EARLIER].map(row)));
    const order = await fullOrder(text);
    expect(order.slice(2, 4)).toEqual([label(EARLIER), label(LATER)]);
    for (const limit of [3, 4]) {
      const first = await firstLabelsInOrder(chunked(text, 64), 'Musterstadt', limit);
      expect(first.ok && first.labels).toEqual(order.slice(0, limit));
    }
  });

  it('gives the full order\'s labels when two mapped numbers share neighbours and one is written "01"', async () => {
    const text = enc.encode(csvOf([
      { ...ONE_ROW[0], number: '1' }, { ...ONE_ROW[0], number: '40' }, { ...ONE_ROW[0], number: '01' },
    ]));
    const order = await fullOrder(text);
    expect(order).toContain('Teststraße 01, 99001 Musterstadt, Deutschland');
    const first = await firstLabelsInOrder(chunked(text, 50), 'Musterstadt', 10_000);
    expect(first.ok && first.labels).toEqual(order);
  });

  it('counts distinct labels exactly below the page\'s minimum, and only says "enough" above it', async () => {
    const row = (n: number) => ({ ...ONE_ROW[0], number: String(n) });
    const few = [...Array.from({ length: MIN_MAPPED_ADDRESSES - 1 }, (_, i) => row(i + 1)), row(1), row(2)];
    const short = await firstLabelsInOrder(chunked(enc.encode(csvOf(few)), 64), 'M', 10);
    expect(short).toMatchObject({ ok: true, addresses: MIN_MAPPED_ADDRESSES + 1, distinctBelowMinimum: MIN_MAPPED_ADDRESSES - 1 });
    const pool = await readOverpassPool(chunked(enc.encode(csvOf(few)), 64), 'M');
    expect(pool.ok && pool.addresses.length).toBe(MIN_MAPPED_ADDRESSES - 1);
    const enough = Array.from({ length: MIN_MAPPED_ADDRESSES }, (_, i) => row(i + 1));
    expect(await firstLabelsInOrder(chunked(enc.encode(csvOf(enough)), 64), 'M', 10)).toMatchObject({ ok: true, distinctBelowMinimum: null });
  });

  it('refuses what the full reader refuses', async () => {
    const rows = randomRows(5, 40);
    const full = enc.encode(csvOf(rows));
    expect(await firstLabelsInOrder(chunked(full.slice(0, full.length - 30), 64), 'M', 10)).toMatchObject({ ok: false, reason: 'cut_answer' });
    expect(await firstLabelsInOrder(chunked(full.slice(0, full.length - 5), 64), 'M', 10)).toMatchObject({ ok: false, reason: 'cut_answer' });
    expect(await firstLabelsInOrder(chunked(enc.encode(csvOf(rows, { count: null })), 64), 'M', 10)).toMatchObject({ ok: false, reason: 'missing_count' });
  });
});
