/**
 * Reads an Overpass answer (`{"...": ..., "elements": [ {...}, ... ]}`) as a stream and
 * hands each element to a callback as it completes, so the whole body, and the parsed
 * objects of a large city, never stand in the worker's memory together. A large city's
 * answer parsed in one piece went past the edge worker's 256 MB and killed the worker.
 *
 * The scanner follows only what it needs: string and escape state, nesting depth, which
 * top-level key owns the array it is in, and one top-level `remark` string. Each element
 * object is cut out as text and given to JSON.parse alone. Pure: no Deno, npm: or jsr:
 * import, so vitest runs it (sim-prewarm-stream.test.ts).
 */

/**
 * The most bytes of an Overpass answer the pre-warmer reads: 64 MiB. Measured on 300 000
 * invented addresses (a 54 MiB answer), the pool the step keeps and answers with is about
 * 190 MiB of heap, 0.63 KB an address, so the pool, not the stream, is what fills the
 * edge worker's 256 MB. Real Overpass JSON runs near 400 bytes an element, so 64 MiB is
 * some 160 000 addresses and about 100 MiB of heap: half the worker stays free for the
 * answer's own copy and the rest of the function. A larger city is parked as
 * `pool_too_large` rather than killing a worker that serves every sign-in code and mail.
 */
export const OVERPASS_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The most distinct addresses the pool step keeps: 100 000. At the measured 0.63 KB of heap
 * an address that is about 63 MiB of pool, leaving the rest of the worker's 256 MB for the
 * answer's own JSON copy and the function. The warmer never needs more: a geocode call takes
 * at most 50 addresses, the pool is cut in chunks of 100 and the rungs start at 1200, so a
 * city beyond this is refused (`pool_too_large`) rather than truncated, which would change
 * the pool and its order from the browser's. The byte cap above still guards the stream.
 */
export const PREWARM_MAX_POOL_ADDRESSES = 100_000;

export interface ElementStreamResult {
  /** A top-level `remark` string (Overpass reports a runtime error that way), if any. */
  readonly remark: string | undefined;
  readonly tooLarge: boolean;
  /** False for a body that never closed its top-level object (not JSON, or cut short). */
  readonly complete: boolean;
}

const QUOTE = 34;
const BACKSLASH = 92;
const COMMA = 44;
const COLON = 58;
const OPEN_BRACE = 123;
const CLOSE_BRACE = 125;
const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;

/** Incremental scanner: `push` decoded text in order, `onElement` fires per element. */
export class ElementScanner {
  remark: string | undefined;
  /** The top-level object was opened and closed: the body was whole JSON, not a stub or a cut. */
  closed = false;
  private depth = 0;
  private inString = false;
  private escaped = false;
  private expectKey = true;
  private key = '';
  private topString = '';
  private inElements = false;
  private pending = '';
  private elementStart = -1;

  private readonly onElement: (element: unknown) => boolean | void;
  /** Set when the callback asked to stop (it answered true). */
  stopped = false;

  constructor(onElement: (element: unknown) => boolean | void) {
    this.onElement = onElement;
  }

  push(chunk: string): void {
    this.elementStart = this.depth >= 3 && this.inElements ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) this.step(chunk, i, chunk.charCodeAt(i));
    if (this.elementStart >= 0) this.pending += chunk.slice(this.elementStart);
  }

  private step(chunk: string, i: number, c: number): void {
    if (this.inString) return this.stringChar(c);
    if (c === QUOTE) return this.openString();
    if (c === OPEN_BRACE || c === OPEN_BRACKET) return this.open(i, c);
    if (c === CLOSE_BRACE || c === CLOSE_BRACKET) return this.close(chunk, i);
    if (this.depth === 1 && c === COLON) this.expectKey = false;
    else if (this.depth === 1 && c === COMMA) this.expectKey = true;
  }

  private openString(): void {
    this.inString = true;
    this.topString = '';
  }

  private stringChar(c: number): void {
    if (this.escaped) this.escaped = false;
    else if (c === BACKSLASH) this.escaped = true;
    else if (c === QUOTE) return this.endString();
    // Only a depth-1 string is ever read (a key or the remark), and a remark is short.
    if (this.depth === 1 && this.topString.length < 2000) this.topString += String.fromCharCode(c);
  }

  private endString(): void {
    this.inString = false;
    if (this.depth !== 1) return;
    if (this.expectKey) this.key = this.topString;
    else if (this.key === 'remark') this.remark = this.topString;
  }

  private open(i: number, c: number): void {
    this.depth += 1;
    if (this.depth === 2 && c === OPEN_BRACKET) this.inElements = this.key === 'elements';
    if (this.depth === 3 && this.inElements && c === OPEN_BRACE) {
      this.pending = '';
      this.elementStart = i;
    }
  }

  private close(chunk: string, i: number): void {
    if (this.depth === 3 && this.inElements && this.elementStart >= 0) {
      this.emit(this.pending + chunk.slice(this.elementStart, i + 1));
      this.pending = '';
      this.elementStart = -1;
    }
    this.depth -= 1;
    if (this.depth === 1) this.inElements = false;
    if (this.depth === 0) this.closed = true;
  }

  private emit(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    if (this.onElement(parsed) === true) this.stopped = true;
  }
}

/**
 * Streams a response body through the scanner. Stops reading and answers `tooLarge` as soon
 * as the body passes `maxBytes` or the callback answers true, so an oversized answer costs one chunk of memory, not the
 * body. A malformed UTF-8 byte becomes U+FFFD, as `response.json()` would have read it.
 */
export async function readElementStream(
  body: ReadableStream<Uint8Array>,
  onElement: (element: unknown) => boolean | void,
  maxBytes: number = OVERPASS_MAX_BYTES,
): Promise<ElementStreamResult> {
  const scanner = new ElementScanner(onElement);
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return { remark: scanner.remark, tooLarge: true, complete: false };
      }
      scanner.push(decoder.decode(value, { stream: true }));
      if (scanner.stopped) {
        await reader.cancel();
        return { remark: scanner.remark, tooLarge: true, complete: false };
      }
    }
    scanner.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return { remark: scanner.remark, tooLarge: false, complete: scanner.closed };
}
