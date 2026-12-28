/**
 * The simulator's address order, written once (26.12.2026): which addresses of a
 * city the page asks the geocoder about, and in which order.
 *
 * No Deno, npm: or jsr: import. The browser (`src/utils/simulatedRides/overpassPool.ts`,
 * `addressNeighbours.ts`, `travelModel.ts`) and the pre-warmer job
 * (`sim-prewarm-steps.ts`) both read this file, so the labels the warmer prepares are
 * the labels the page asks for. Every rule that decides a label or its place in the
 * order lives here and nowhere else:
 *
 *   1. the Overpass query, in CSV, with a count line so a cut answer is seen;
 *   2. the line reader (quoted fields, the count, the label `street number, postcode place, Deutschland`);
 *   3. the house-number neighbours (`expandWithNeighbours`);
 *   4. the order (`orderForVerification`): every label once, by `labelHash`, ties by `localeCompare`;
 *   5. `firstLabelsInOrder`: the first `limit` labels of 3 then 4, read from the stream with
 *      no list of the whole city in memory.
 *
 * A large city's Overpass answer is about 10 MB as CSV (68 MB as JSON, which killed
 * a 256 MB worker), and its expanded pool holds about half a million labels.
 */

// ── 1. The Overpass query ───────────────────────────────────────────────────

export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
export const OVERPASS_TIMEOUT_SECONDS = 120;

/**
 * Below this many mapped addresses (labels, before the neighbours) the Overpass pool
 * is not used: the page falls back to Nominatim's sample, the pre-warmer skips the city.
 */
export const MIN_MAPPED_ADDRESSES = 300;

/** A city's bounding box, as Nominatim gives it. */
export interface CityBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/** The tag filter both selectors share: an address with a street, a number and a postcode. */
const ADDRESS_FILTER = '["addr:housenumber"]["addr:street"]["addr:postcode"]';

/**
 * The CSV columns, in the order the reader expects them. `::count` is empty on an
 * element line and holds the total on the count line.
 */
const CSV_COLUMNS = '::type,::lat,::lon,"addr:street","addr:housenumber","addr:postcode","addr:city",::count';

/** Column indexes of a CSV line, matching `CSV_COLUMNS`. */
const COLUMN = { type: 0, lat: 1, lon: 2, street: 3, number: 4, postcode: 5, city: 6, count: 7 } as const;
const CSV_COLUMN_COUNT = 8;

/**
 * The field separator: a comma, not a tab. Overpass puts a field in quotes only when it holds a comma,
 * a quote or a line break (`escape_csv` in its `output_csv.cc`), so a tab inside a street would be
 * written bare and split the line in the wrong place; a comma inside one is always quoted.
 */
const SEPARATOR = ',';

/**
 * Every addressed node and way inside the box, as comma-separated lines with no header:
 * first one count line, then one line per element (a way at its centre).
 */
export function overpassCsvQuery(box: CityBounds): string {
  const area = `(${box.south},${box.west},${box.north},${box.east})`;
  return `[out:csv(${CSV_COLUMNS};false;"${SEPARATOR}")][timeout:${OVERPASS_TIMEOUT_SECONDS}];`
    + `(node${ADDRESS_FILTER}${area};way${ADDRESS_FILTER}${area};);`
    + 'out count;out center tags;';
}

// ── 2. Reading the answer ───────────────────────────────────────────────────

/** A real address of the city: the label the page asks the geocoder about, and the point Overpass gave. */
export interface AddressPoint {
  label: string;
  lat: number;
  lon: number;
  /** Set on a house-number neighbour only (`expandWithNeighbours`). */
  maxMoveMeters?: number;
}

/** The label the simulator writes, as the Uber export writes an Abholort. */
export function addressLabel(street: string, number: string, postcode: string, place: string): string {
  return `${street} ${number}, ${postcode} ${place}, Deutschland`;
}

/**
 * Joins the answer's lines into records of fields. Overpass puts a field holding a comma, a quote
 * or a line break in double quotes, doubles the quotes inside and writes the line break as it is;
 * every other field is bare. A line with no quote, while no record is open, is split as it is
 * (almost every line); any other line is read character by character, and a line ending inside
 * a quoted field is joined with the next one, the line break kept in the field.
 */
export class CsvRecords {
  private fields: string[] = [];
  private field = '';
  private inQuotes = false;

  /** Whether the lines so far end inside a quoted field. */
  get open(): boolean {
    return this.inQuotes;
  }

  /** The fields of the record this line ends, or null when it ends inside a quoted field. */
  push(line: string): string[] | null {
    if (!this.inQuotes && !line.includes('"')) return line.split(SEPARATOR);
    let at = 0;
    if (this.inQuotes || line[0] === '"') {
      at = this.quoted(line, this.inQuotes ? 0 : 1);
      if (at < 0) return null;
    }
    for (;;) {
      const next = line.indexOf(SEPARATOR, at);
      if (next < 0) {
        this.field += line.slice(at);
        const fields = this.fields;
        fields.push(this.field);
        this.fields = [];
        this.field = '';
        return fields;
      }
      this.field += line.slice(at, next);
      this.fields.push(this.field);
      this.field = '';
      at = next + 1;
      if (line[at] === '"') {
        at = this.quoted(line, at + 1);
        if (at < 0) return null;
      }
    }
  }

  /**
   * Reads a quoted field from `at` to its closing quote and answers where it closed, or -1 when the
   * line ends inside it. What a broken answer puts between a closing quote and the separator stays in the field.
   */
  private quoted(line: string, at: number): number {
    for (;;) {
      const quote = line.indexOf('"', at);
      if (quote < 0) {
        this.field += `${line.slice(at)}\n`;
        this.inQuotes = true;
        return -1;
      }
      this.field += line.slice(at, quote);
      if (line[quote + 1] === '"') {
        this.field += '"';
        at = quote + 2;
        continue;
      }
      this.inQuotes = false;
      return quote + 1;
    }
  }
}

function numericField(field: string | undefined): number {
  const text = (field ?? '').trim();
  return text === '' ? NaN : Number(text);
}

/** What one record of the answer is. */
export type OverpassLine =
  | { kind: 'blank' }
  | { kind: 'count'; total: number }
  /** A node or a way; `address` is null when it lacks a field or a readable point. */
  | { kind: 'element'; address: AddressPoint | null }
  /** A node or a way without exactly one field per column, which only a broken answer holds. */
  | { kind: 'broken' }
  | { kind: 'other' };

/** One record of the CSV answer. `place` stands in for a missing `addr:city`. */
export function readOverpassRecord(fields: readonly string[], place: string): OverpassLine {
  if (fields.length === 1 && fields[0] === '') return { kind: 'blank' };
  const type = fields[COLUMN.type];
  if (type === 'count') return { kind: 'count', total: numericField(fields[COLUMN.count]) };
  if (type !== 'node' && type !== 'way') return { kind: 'other' };
  if (fields.length !== CSV_COLUMN_COUNT) return { kind: 'broken' };
  const street = (fields[COLUMN.street] ?? '').trim();
  const number = (fields[COLUMN.number] ?? '').trim();
  const postcode = (fields[COLUMN.postcode] ?? '').trim();
  const city = (fields[COLUMN.city] ?? '').trim() || place.trim();
  const lat = numericField(fields[COLUMN.lat]);
  const lon = numericField(fields[COLUMN.lon]);
  if (!street || !number || !postcode || !city || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return { kind: 'element', address: null };
  }
  return { kind: 'element', address: { label: addressLabel(street, number, postcode, city), lat, lon } };
}

/** One line holding one whole record; a line ending inside a quoted field is broken. */
export function readOverpassLine(line: string, place: string): OverpassLine {
  const fields = new CsvRecords().push(line);
  return fields ? readOverpassRecord(fields, place) : { kind: 'broken' };
}

/**
 * Why an answer is not used. `missing_count`: no single count line, holding a number, before the
 * first element. `cut_answer`: more or fewer element lines than the count, an element line without
 * exactly one field per column, an answer ending inside a line or inside a quoted field, or a line
 * longer than `MAX_LINE_LENGTH`.
 * A partial list is never used:
 * it would be a different order.
 */
export type OverpassCsvFailure = 'missing_count' | 'cut_answer';

export type OverpassCsvResult =
  | { ok: true; elements: number; other: number }
  | { ok: false; reason: OverpassCsvFailure; elements: number; count: number | null };

/**
 * The longest line the readers take, in characters, a quoted field that runs over several
 * lines counted as one line with its line breaks (26.12.2026). A real line is under 300
 * characters. Without a limit a broken answer with no line break grows one string up to the
 * byte ceiling, and that string was searched again from its start for every chunk.
 */
export const MAX_LINE_LENGTH = 64 * 1024;

/** How `forEachLine` ended: the whole stream read, `visit` asked to stop, or a line past the limit. */
export type LineReadEnd = 'end' | 'stopped' | 'too_long';

/**
 * Splits a byte stream into lines, decoding UTF-8 across chunk borders. The last
 * piece is handed over with `terminated` false: it is what followed the last line break.
 * Reading stops when `visit` answers false or a line is longer than `maxLine`.
 */
export async function forEachLine(
  chunks: AsyncIterable<Uint8Array>,
  visit: (line: string, terminated: boolean) => boolean | void,
  maxLine: number = MAX_LINE_LENGTH,
): Promise<LineReadEnd> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const bytes of chunks) {
    pending += decoder.decode(bytes, { stream: true });
    let from = 0;
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n', from)) {
      if (end - from > maxLine) return 'too_long';
      if (visit(pending.slice(from, end), true) === false) return 'stopped';
      from = end + 1;
    }
    pending = pending.slice(from);
    if (pending.length > maxLine) return 'too_long';
  }
  const last = pending + decoder.decode();
  if (last.length > maxLine) return 'too_long';
  return visit(last, false) === false ? 'stopped' : 'end';
}

/**
 * Reads the whole answer, handing every complete address to `visit` in the answer's
 * order. The count line must come before the first element, exactly once; the number
 * of element lines must equal it; every element line must hold every column; and the
 * answer must not end inside a line or inside a quoted field. The last piece of an
 * answer (what followed its last line break) is checked for every column whatever it is,
 * because a line cut short there still looks like a line. A line, or a record whose quoted
 * field runs over several lines, longer than `MAX_LINE_LENGTH` is a cut answer, and reading
 * stops there.
 */
export async function readOverpassCsv(
  chunks: AsyncIterable<Uint8Array>,
  place: string,
  visit: (address: AddressPoint) => void,
): Promise<OverpassCsvResult> {
  let count: number | null = null;
  let countMisplaced = false;
  let broken = false;
  let elements = 0;
  let other = 0;
  const records = new CsvRecords();
  // The length of the record so far, while one of its quoted fields is still open.
  let openLength = 0;
  const end = await forEachLine(chunks, (text, terminated) => {
    const length = records.open ? openLength + 1 + text.length : text.length;
    if (length > MAX_LINE_LENGTH) return false;
    const fields = records.push(text);
    if (fields === null) {
      openLength = length;
      return;
    }
    const line = readOverpassRecord(fields, place);
    if (!terminated && line.kind !== 'blank' && fields.length < CSV_COLUMN_COUNT) {
      broken = true;
      return;
    }
    if (line.kind === 'count') {
      if (count !== null || elements > 0 || !Number.isSafeInteger(line.total)) countMisplaced = true;
      count = line.total;
    } else if (line.kind === 'element') {
      elements += 1;
      if (line.address) visit(line.address);
    } else if (line.kind === 'broken') {
      broken = true;
    } else if (line.kind === 'other') {
      other += 1;
    }
  });
  if (end !== 'end') return { ok: false, reason: 'cut_answer', elements, count };
  if (records.open) broken = true;
  if (count === null || countMisplaced) return { ok: false, reason: 'missing_count', elements, count };
  if (broken || elements !== count) return { ok: false, reason: 'cut_answer', elements, count };
  return { ok: true, elements, other };
}

export type OverpassPoolResult =
  | { ok: true; addresses: AddressPoint[] }
  | { ok: false; reason: OverpassCsvFailure; elements: number; count: number | null };

/** The city's addresses, every label once (the first point wins), in the answer's order. */
export async function readOverpassPool(chunks: AsyncIterable<Uint8Array>, place: string): Promise<OverpassPoolResult> {
  const byLabel = new Map<string, AddressPoint>();
  const read = await readOverpassCsv(chunks, place, (address) => {
    if (!byLabel.has(address.label)) byLabel.set(address.label, address);
  });
  if (!read.ok) return read;
  return { ok: true, addresses: [...byLabel.values()] };
}

/** A response body read chunk by chunk, through `getReader` (not every browser iterates a stream). */
export async function* streamChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        return;
      }
      yield value;
    }
  } finally {
    // A reader that stopped early (a line past the limit, a cut answer) ends the download too.
    if (!finished) reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

// ── 3. The house-number neighbours ──────────────────────────────────────────

/** How far either side of a mapped house number its neighbours are offered (18.12.2026). */
export const NEIGHBOUR_REACH = 32;

/**
 * A neighbour candidate's acceptance radius scales with how far its house number
 * sits from the source's: `NEIGHBOUR_BASE_METERS + |offset| * NEIGHBOUR_PER_NUMBER_METERS`,
 * capped at `NEIGHBOUR_MAX_METERS`. The seed point is the source address's point
 * (an inherited guess), so a real house N numbers down the street is legitimately
 * about N house-widths away. The cap is a gross backstop only: the geocoder query
 * carries the source's postal code, so a `located` answer is a real house of that
 * number in that postcode. Measured on a small city (18.12.2026): legitimate
 * same-street houses fall mostly in 100-300 m and the recovery curve plateaus by ~350 m.
 */
export const NEIGHBOUR_BASE_METERS = 100;
export const NEIGHBOUR_PER_NUMBER_METERS = 18;
export const NEIGHBOUR_MAX_METERS = 400;

export interface ParsedLabel {
  /** Everything before the house number, e.g. "Hauptstraße". */
  street: string;
  /** The house number as an integer, e.g. 25 from "25" or "25a". */
  number: number;
  /** "12345 Musterstadt, Deutschland": the part after the first comma. */
  rest: string;
}

/**
 * "Hauptstraße 25, 12345 Musterstadt, Deutschland" → its street, 25 and the rest.
 * Returns null for a label with no plain house number to count from (a range
 * like "25;27", a number-less label), which is left as it is with no neighbours.
 */
export function parseAddressLabel(label: string): ParsedLabel | null {
  const comma = label.indexOf(',');
  if (comma < 0) return null;
  const head = label.slice(0, comma).trim();
  const rest = label.slice(comma + 1).trim();
  if (!rest) return null;
  // The street, then a space, then a house number that starts with a digit run.
  const match = /^(.+?)\s+(\d+)[a-zA-Z]?$/.exec(head);
  if (!match) return null;
  const street = match[1].trim();
  const number = Number(match[2]);
  if (!street || !Number.isInteger(number) || number < 1) return null;
  return { street, number, rest };
}

/** The acceptance radius of a neighbour `offset` house numbers from its source. */
export function neighbourMaxMoveMeters(offset: number): number {
  return Math.min(NEIGHBOUR_MAX_METERS, NEIGHBOUR_BASE_METERS + Math.abs(offset) * NEIGHBOUR_PER_NUMBER_METERS);
}

/**
 * The house numbers of one street that already have a label: the mapped ones, and
 * every number a source has claimed.
 *
 * A source claims every free number of its stretch (its number ± the reach), so the
 * claimed numbers are a few stretches, not one entry each: a street whose mapped
 * numbers lie far apart would otherwise hold tens of numbers per address (an invented
 * city of 400,000 addresses held 9 million). Only a source's own number is left out
 * of its stretch, because a mapped "07" does not give "7" a label.
 */
class TakenNumbers {
  private readonly mapped = new Set<number>();
  /** Claimed stretches, inclusive, sorted and disjoint, never touching. */
  private readonly stretches: Array<[number, number]> = [];

  addMapped(number: number): void {
    this.mapped.add(number);
  }

  has(number: number): boolean {
    if (this.mapped.has(number)) return true;
    const i = this.firstEndingAtOrAfter(number);
    return i < this.stretches.length && this.stretches[i][0] <= number;
  }

  /** Marks `from`..`to` as claimed, joining every stretch it overlaps or touches. */
  claim(from: number, to: number): void {
    if (from > to) return;
    let start = from;
    let end = to;
    const first = this.firstEndingAtOrAfter(from - 1);
    let last = first;
    while (last < this.stretches.length && this.stretches[last][0] <= to + 1) {
      start = Math.min(start, this.stretches[last][0]);
      end = Math.max(end, this.stretches[last][1]);
      last += 1;
    }
    this.stretches.splice(first, last - first, [start, end]);
  }

  /** The index of the first stretch whose end is at or after `number` (binary search). */
  private firstEndingAtOrAfter(number: number): number {
    let low = 0;
    let high = this.stretches.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.stretches[middle][1] < number) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

/** One street of one postcode and place, and the house numbers already given a label on it. */
interface HouseNumberGroup {
  street: string;
  rest: string;
  taken: TakenNumbers;
}

/** A real address that has neighbours: its street group and its house number. */
interface NeighbourSource {
  group: HouseNumberGroup;
  number: number;
}

function neighbourLabel(group: HouseNumberGroup, number: number): string {
  return `${group.street} ${number}, ${group.rest}`;
}

/**
 * The house numbers of a city, grouped by street, postcode and place.
 *
 * A label is unique across the whole expansion when it is unique inside its group,
 * because a label written as `street number, rest` parses back to the same three
 * parts; so a set of numbers per group does what one set of every label did, at a
 * fraction of the memory. A real label written some other way ("Hauptstraße 07")
 * takes no number: its neighbour "Hauptstraße 7" is a different text and is offered.
 */
class HouseNumberGroups {
  private readonly groups = new Map<string, HouseNumberGroup>();
  private readonly span: number;

  // Plain fields, no parameter properties: the module stays loadable by Node's own type stripping.
  constructor(span: number) {
    this.span = span;
  }

  /** Registers a real label; answers its source, or null when it has no neighbours to offer. */
  register(label: string): NeighbourSource | null {
    const parsed = parseAddressLabel(label);
    if (!parsed) return null;
    const key = `${parsed.street}\u0000${parsed.rest}`;
    let group = this.groups.get(key);
    if (!group) {
      group = { street: parsed.street, rest: parsed.rest, taken: new TakenNumbers() };
      this.groups.set(key, group);
    }
    if (neighbourLabel(group, parsed.number) === label) group.taken.addMapped(parsed.number);
    // A number this large cannot be counted from: n + 1 would equal n.
    if (!Number.isSafeInteger(parsed.number + this.span)) return null;
    return { group, number: parsed.number };
  }

  /** Each neighbour number of `source` no label has yet, ascending; each is taken as it is handed out. */
  claimNeighbours(source: NeighbourSource, visit: (number: number, offset: number) => void): void {
    const { group, number } = source;
    const from = Math.max(1, number - this.span);
    const to = number + this.span;
    for (let n = from; n <= to; n++) {
      if (n === number || group.taken.has(n)) continue;
      visit(n, n - number);
    }
    // Every number of the stretch now has a label, but the source's own.
    group.taken.claim(from, number - 1);
    group.taken.claim(number + 1, to);
  }
}

function neighbourSpan(reach: number): number {
  return Math.max(0, Math.trunc(reach));
}

/**
 * The pool with the house numbers next to each address added as candidates:
 * the real addresses first, in their own order, then each one's neighbours by
 * ascending house number, every label unique (a real label wins, then the first
 * neighbour to claim it). A neighbour inherits its source's point as a seed; the
 * verification replaces it with the geocoder's point or drops it.
 */
export function expandWithNeighbours(real: readonly AddressPoint[], reach: number = NEIGHBOUR_REACH): AddressPoint[] {
  const out: AddressPoint[] = real.slice();
  const span = neighbourSpan(reach);
  if (span === 0) return out;
  const groups = new HouseNumberGroups(span);
  const sources = real.map(address => groups.register(address.label));
  sources.forEach((source, i) => {
    if (!source) return;
    const { lat, lon } = real[i];
    groups.claimNeighbours(source, (number, offset) => {
      out.push({ label: neighbourLabel(source.group, number), lat, lon, maxMoveMeters: neighbourMaxMoveMeters(offset) });
    });
  });
  return out;
}

// ── 4. The order ────────────────────────────────────────────────────────────

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Continues an FNV-1a hash over `text`, so a label's hash can be built from its parts. */
function hashOn(hash: number, text: string): number {
  let h = hash;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h;
}

/** FNV-1a over a label: stable across runs and machines, independent of any seed. */
export function labelHash(text: string): number {
  return hashOn(FNV_OFFSET, text);
}

/** A hash and a position fit one float exactly while the position stays below 2^21 (2^32 x 2^21 = 2^53). */
const PACKED_POSITIONS = 2 ** 21;

/** Positions 0..n-1 by ascending hash, ties by position. */
function positionsByHash(hashes: Uint32Array): number[] {
  if (hashes.length <= PACKED_POSITIONS) {
    // One float per position, sorted natively: much faster than a comparator over objects.
    const keys = new Float64Array(hashes.length);
    for (let i = 0; i < hashes.length; i++) keys[i] = hashes[i] * PACKED_POSITIONS + i;
    keys.sort();
    return Array.from(keys, key => key % PACKED_POSITIONS);
  }
  return Array.from(hashes, (_, i) => i).sort((a, b) => hashes[a] - hashes[b] || a - b);
}

/**
 * The order the pool is verified in: every label once, by `labelHash`, ties by
 * `localeCompare`, then by first appearance (exactly what a stable sort on those
 * two keys gives).
 */
export function orderForVerification<T extends { label: string }>(pool: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const address of pool) {
    if (seen.has(address.label)) continue;
    seen.add(address.label);
    unique.push(address);
  }
  const hashes = Uint32Array.from(unique, address => labelHash(address.label));
  const order = positionsByHash(hashes);
  const out = order.map(i => unique[i]);
  // Equal hashes are rare (a few dozen pairs in half a million labels); each run is put in label order.
  for (let from = 0; from < order.length;) {
    let to = from + 1;
    while (to < order.length && hashes[order[to]] === hashes[order[from]]) to++;
    if (to - from > 1) {
      const run = out.slice(from, to).sort((x, y) => x.label.localeCompare(y.label));
      for (let k = from; k < to; k++) out[k] = run[k - from];
    }
    from = to;
  }
  return out;
}

// ── 5. The first labels of the order, from a stream ─────────────────────────

interface RankedLabel {
  hash: number;
  /** Position in the expanded pool (`expandWithNeighbours`' output), for the order's last tie. */
  position: number;
}

/** The order of `orderForVerification`: hash, then `localeCompare`, then position. */
function compareRanked(a: [string, RankedLabel], b: [string, RankedLabel]): number {
  return a[1].hash - b[1].hash || a[0].localeCompare(b[0]) || a[1].position - b[1].position;
}

/**
 * The `limit` labels that come first in the order, among all those offered. It holds
 * at most twice `limit`: past that it keeps the first `limit` and refuses anything
 * whose hash lies above the last of them, which can never come back into the first `limit`.
 */
class FirstLabels {
  private kept = new Map<string, RankedLabel>();
  private ceiling = Infinity;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** False when a label of this hash cannot be among the first `limit`, so the caller need not build it. */
  mayKeep(hash: number): boolean {
    return this.limit > 0 && hash <= this.ceiling;
  }

  offer(label: string, hash: number, position: number): void {
    if (!this.mayKeep(hash) || this.kept.has(label)) return;
    this.kept.set(label, { hash, position });
    if (this.kept.size >= 2 * this.limit) this.prune();
  }

  labels(): string[] {
    return this.sorted().map(([label]) => label);
  }

  private prune(): void {
    const first = this.sorted();
    this.kept = new Map(first);
    if (first.length === this.limit) this.ceiling = first[first.length - 1][1].hash;
  }

  private sorted(): Array<[string, RankedLabel]> {
    return [...this.kept].sort(compareRanked).slice(0, this.limit);
  }
}

export type FirstLabelsResult =
  | {
    ok: true;
    labels: string[];
    elements: number;
    /** Element lines that carry a whole address (a label repeated counts each time). */
    addresses: number;
    /**
     * The number of distinct labels when it is below `MIN_MAPPED_ADDRESSES` (the
     * page's "too few" test, exactly), else null. Counting every distinct label would
     * hold every label; this holds at most that many.
     */
    distinctBelowMinimum: number | null;
  }
  | { ok: false; reason: OverpassCsvFailure; elements: number; count: number | null };

/**
 * The first `limit` labels of `orderForVerification(expandWithNeighbours(pool))`, where
 * `pool` is what `readOverpassPool` reads from the same answer. Labels only: the
 * shared cache is keyed on the address text, so the warmer needs no point.
 *
 * The answer is read once, as a stream. A neighbour's hash is built from its parts,
 * and its label only when it can still be among the first `limit`.
 */
export async function firstLabelsInOrder(
  chunks: AsyncIterable<Uint8Array>,
  place: string,
  limit: number,
): Promise<FirstLabelsResult> {
  const first = new FirstLabels(Math.max(0, Math.trunc(limit)));
  const groups = new HouseNumberGroups(NEIGHBOUR_REACH);
  // The sources in order, as two packed arrays: one small object per address would be
  // the largest thing the job holds.
  const sourceGroups: HouseNumberGroup[] = [];
  const sourceNumbers: number[] = [];
  let position = 0;
  let addresses = 0;
  const distinct = new Set<string>();
  const read = await readOverpassCsv(chunks, place, (address) => {
    addresses += 1;
    if (distinct.size < MIN_MAPPED_ADDRESSES) distinct.add(address.label);
    first.offer(address.label, labelHash(address.label), position++);
    const source = groups.register(address.label);
    if (source) {
      sourceGroups.push(source.group);
      sourceNumbers.push(source.number);
    }
  });
  if (!read.ok) return read;
  for (let i = 0; i < sourceGroups.length; i++) {
    const source: NeighbourSource = { group: sourceGroups[i], number: sourceNumbers[i] };
    const { street, rest } = source.group;
    const head = hashOn(FNV_OFFSET, `${street} `);
    const tail = `, ${rest}`;
    groups.claimNeighbours(source, (number) => {
      const hash = hashOn(hashOn(head, String(number)), tail);
      if (first.mayKeep(hash)) first.offer(`${street} ${number}${tail}`, hash, position);
      position += 1;
    });
  }
  const distinctBelowMinimum = distinct.size < MIN_MAPPED_ADDRESSES ? distinct.size : null;
  return { ok: true, labels: first.labels(), elements: read.elements, addresses, distinctBelowMinimum };
}
