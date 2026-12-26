/**
 * What notify-expiries' `sim_cache_prewarm` job answers the host wrapper for each step,
 * and the one log line it writes. A city's list comes back as the labels the wrapper
 * sends back in batches of fifty, never trimmed on the way, because the geocode cache is
 * keyed by their hash. A batch answers counts only.
 *
 * The log line is counts and codes only: never a city or a label.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-wire.test.ts).
 */
import type { GeocodeBatchAnswer, PoolStepAnswer } from './sim-prewarm-steps.ts';

export type PlanAnswer = { readonly ok: true; readonly cities: string[] };

export type PrewarmAnswers = {
  plan: PlanAnswer;
  pool: PoolStepAnswer;
  geocode: GeocodeBatchAnswer;
};
export type PrewarmStepName = keyof PrewarmAnswers;

/** The answer for the wrapper. A refusal passes through as it is. */
export function prewarmWire<S extends PrewarmStepName>(step: S, answer: PrewarmAnswers[S]): Record<string, unknown> {
  if (!answer.ok) return { ...answer };
  if (step === 'pool') {
    const pool = answer as Extract<PoolStepAnswer, { ok: true }>;
    return { ok: true, found: pool.found, labels: [...pool.labels] };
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
      return { step, ok: true, found: pool.found, labels: pool.labels.length };
    }
    default: {
      const batch = answer as Extract<GeocodeBatchAnswer, { ok: true }>;
      return {
        step, ok: true, asked: batch.asked, cached: batch.cached, located: batch.located,
        unlocated: batch.unlocated, stored: batch.stored,
      };
    }
  }
}
