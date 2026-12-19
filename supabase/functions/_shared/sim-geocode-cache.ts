/**
 * The geocoder's shared cache over the two sim_geocode_* RPCs (sim lane only).
 * No Deno, npm: or jsr: import. Every failure is no hits or a logged, ignored
 * store: the cache never fails or slows a call beyond its short timeouts.
 */
import { interpretationFromCache, type GeocodeCache, type Interpretation } from './geocode-core.ts';
import { LOOKUP_TIMEOUT_MS, STORE_TIMEOUT_MS, type RpcCall } from './sim-route-cache-flow.ts';
import { parseStoreAnswer } from './sim-route-cache-core.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const MAX_ANSWERS = 50;

function wire(hash: string, answer: Interpretation): Record<string, unknown> {
  return answer.kind === 'located'
    ? { h: hash, kind: 'located', lat: answer.lat, lon: answer.lon, osm: answer.osm }
    : { h: hash, kind: 'unlocated', reason: answer.reason };
}

/** Hits by hash; a bad entry voids the whole answer. */
export function parseGeocodeLookup(data: unknown, hashes: readonly string[]): Map<string, Interpretation> {
  const found = new Map<string, Interpretation>();
  if (!isRecord(data) || data.ok !== true || !Array.isArray(data.hits)) return new Map();
  for (const hit of data.hits) {
    const index = isRecord(hit) ? hit.i : null;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= hashes.length || found.has(hashes[index])) return new Map();
    const answer = interpretationFromCache(hit);
    if (answer === null) return new Map();
    found.set(hashes[index], answer);
  }
  return found;
}

export function createSimGeocodeCache(rpc: RpcCall, log: (entry: Record<string, unknown>) => void, after: (task: Promise<unknown>) => boolean): GeocodeCache {
  return {
    async lookup(label, hashes) {
      try {
        const wanted = hashes.slice(0, MAX_ANSWERS);
        const answer = await rpc('sim_geocode_lookup', { p_label: label, p_hashes: wanted }, LOOKUP_TIMEOUT_MS);
        return answer.error ? new Map() : parseGeocodeLookup(answer.data, wanted);
      } catch {
        log({ level: 'warn', fn: 'geocode-address', cache: 'lookup_failed' });
        return new Map();
      }
    },
    store(label, answers) {
      const task = (async () => {
        try {
          const sent = answers.slice(0, MAX_ANSWERS).map((a) => wire(a.hash, a.answer));
          const answer = await rpc('sim_geocode_store', { p_label: label, p_answers: sent }, STORE_TIMEOUT_MS);
          const receipt = answer.error ? null : parseStoreAnswer(answer.data);
          if (receipt === null) log({ level: 'warn', fn: 'geocode-address', cache: 'store_failed', answers: sent.length });
          else if (receipt.differing > 0) log({ level: 'warn', fn: 'geocode-address', cache: 'store_differing', differing: receipt.differing, stored: receipt.stored });
        } catch {
          log({ level: 'warn', fn: 'geocode-address', cache: 'store_failed' });
        }
      })();
      if (!after(task)) void task;
    },
  };
}
