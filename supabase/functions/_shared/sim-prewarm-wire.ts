/**
 * What notify-expiries' `sim_cache_prewarm` job answers the host wrapper for each step,
 * and the one log line it writes. The answer is shaped so the wrapper only slices and
 * concatenates: a pool comes back as [label, lat, lon] entries the geocode step reads,
 * and a geocode batch's kept addresses as the flat [lat, lon, ...] list the route step
 * reads (sim-prewarm-request.ts). A label is never trimmed on the way, because the
 * geocode cache is keyed by its hash.
 *
 * The log line is counts and codes only: never a city, a label or a point.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-wire.test.ts).
 */
import type { PrewarmAddress } from './sim-prewarm-core.ts';
import type { GeocodeBatchAnswer, PoolStepAnswer, RouteSliceAnswer } from './sim-prewarm-steps.ts';

export type PlanAnswer = { readonly ok: true; readonly cities: string[] };

export type PrewarmAnswers = {
  plan: PlanAnswer;
  pool: PoolStepAnswer;
  geocode: GeocodeBatchAnswer;
  route: RouteSliceAnswer;
};
export type PrewarmStepName = keyof PrewarmAnswers;

const asEntry = (a: PrewarmAddress): [string, number, number] => [a.label, a.lat, a.lon];

/** The answer for the wrapper. A refusal passes through as it is. */
export function prewarmWire<S extends PrewarmStepName>(step: S, answer: PrewarmAnswers[S]): Record<string, unknown> {
  if (!answer.ok) return { ...answer };
  if (step === 'pool') {
    const pool = answer as Extract<PoolStepAnswer, { ok: true }>;
    return { ok: true, found: pool.found, pool: pool.pool.map(asEntry) };
  }
  if (step === 'geocode') {
    const batch = answer as Extract<GeocodeBatchAnswer, { ok: true }>;
    return { ok: true, kept: batch.kept.flatMap((a) => [a.lat, a.lon]), dropped: batch.dropped };
  }
  return { ...answer };
}

/** The log line's fields for one step. */
export function prewarmLogCounts<S extends PrewarmStepName>(step: S, answer: PrewarmAnswers[S]): Record<string, unknown> {
  if (!answer.ok) return { step, ok: false, reason: answer.reason, ...('found' in answer ? { found: answer.found } : {}) };
  switch (step) {
    case 'plan':
      return { step, ok: true, cities: (answer as PlanAnswer).cities.length };
    case 'pool': {
      const pool = answer as Extract<PoolStepAnswer, { ok: true }>;
      return { step, ok: true, found: pool.found, pool: pool.pool.length };
    }
    case 'geocode': {
      const batch = answer as Extract<GeocodeBatchAnswer, { ok: true }>;
      return { step, ok: true, kept: batch.kept.length, dropped: batch.dropped };
    }
    default: {
      const route = answer as Extract<RouteSliceAnswer, { ok: true }>;
      return {
        step, ok: true, pairs: route.pairs, cached: route.cached, stored: route.stored, unavailable: route.unavailable,
        sources_total: route.sourcesTotal, next_source: route.nextSource, chosen: route.chosen, full: route.full,
      };
    }
  }
}
