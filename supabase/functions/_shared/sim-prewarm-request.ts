/**
 * Reads one step of the simulator cache pre-warmer from the request body of
 * notify-expiries' `sim_cache_prewarm` job. The host wrapper (deploy/sim-cache-prewarm.py)
 * drives the steps one at a time and keeps the state between them; each step is stateless.
 *
 *   plan     the cities to warm
 *   pool     one city's ordered address pool
 *   geocode  verify one batch of that pool: `addresses` as [label, lat, lon]
 *   route    route one slice of a routed set: `chunks` are the kept points of each
 *            verified chunk, flat [lat, lon, lat, lon, ...], to keep the body small
 *
 * A label is kept exactly as sent: the geocode cache is keyed by its hash, so trimming it
 * here would warm an entry no simulator run ever reads. Anything that cannot be read is
 * null, and the job answers 400.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-request.test.ts).
 */
import { PREWARM_CHUNK, PREWARM_MAX_ROUTE_SOURCES, type PrewarmAddress, type PrewarmPoint } from './sim-prewarm-core.ts';
import { PREWARM_GEOCODE_BATCH } from './sim-prewarm-steps.ts';

export type PrewarmStep =
  | { readonly step: 'plan' }
  | { readonly step: 'pool'; readonly city: string }
  | { readonly step: 'geocode'; readonly addresses: PrewarmAddress[] }
  | {
      readonly step: 'route';
      readonly keptByChunk: PrewarmPoint[][];
      readonly want: number;
      readonly fromSource: number;
      readonly sourceCount: number;
    };

const MAX_CITY_LENGTH = 100;
const MAX_LABEL_LENGTH = 300;
/** A bound on one request's body, not on what is warmed: a million kept addresses. */
const MAX_CHUNKS = 10_000;
const MAX_COUNT = 2_000_000;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const isLat = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= -90 && v <= 90;
const isLon = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= -180 && v <= 180;
const isCount = (v: unknown, min: number, max: number): v is number => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

function readCity(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const city = raw.trim();
  return city.length > 0 && city.length <= MAX_CITY_LENGTH && !CONTROL.test(city) ? city : null;
}

function readAddresses(raw: unknown): PrewarmAddress[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > PREWARM_GEOCODE_BATCH) return null;
  const out: PrewarmAddress[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    const [label, lat, lon] = entry as unknown[];
    if (typeof label !== 'string' || label.trim() === '' || label.length > MAX_LABEL_LENGTH || CONTROL.test(label)) return null;
    if (!isLat(lat) || !isLon(lon)) return null;
    out.push({ label, lat, lon });
  }
  return out;
}

function readChunks(raw: unknown): PrewarmPoint[][] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CHUNKS) return null;
  const out: PrewarmPoint[][] = [];
  for (const flat of raw) {
    if (!Array.isArray(flat) || flat.length % 2 !== 0 || flat.length > 2 * PREWARM_CHUNK) return null;
    const chunk: PrewarmPoint[] = [];
    for (let i = 0; i < flat.length; i += 2) {
      const lat: unknown = flat[i];
      const lon: unknown = flat[i + 1];
      if (!isLat(lat) || !isLon(lon)) return null;
      chunk.push({ lat, lon });
    }
    out.push(chunk);
  }
  return out;
}

export function parsePrewarmStep(body: unknown): PrewarmStep | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  switch (b.step) {
    case 'plan':
      return { step: 'plan' };
    case 'pool': {
      const city = readCity(b.city);
      return city === null ? null : { step: 'pool', city };
    }
    case 'geocode': {
      const addresses = readAddresses(b.addresses);
      return addresses === null ? null : { step: 'geocode', addresses };
    }
    case 'route': {
      const keptByChunk = readChunks(b.chunks);
      if (keptByChunk === null) return null;
      if (!isCount(b.want, 1, MAX_COUNT) || !isCount(b.fromSource, 0, MAX_COUNT)) return null;
      if (!isCount(b.sourceCount, 1, PREWARM_MAX_ROUTE_SOURCES)) return null;
      return { step: 'route', keptByChunk, want: b.want, fromSource: b.fromSource, sourceCount: b.sourceCount };
    }
    default:
      return null;
  }
}

/**
 * The steps that write the shared cache. The job's default mode is a dry run, as for
 * every job on that door, so a call that does not say "send" may read the plan and a
 * pool and is refused these two.
 */
export function prewarmStepWrites(step: PrewarmStep): boolean {
  return step.step === 'geocode' || step.step === 'route';
}
