/**
 * Reads one step of the simulator cache pre-warmer from the request body of
 * notify-expiries' `sim_cache_prewarm` job. The host wrapper (deploy/sim-cache-prewarm.py)
 * drives the steps one at a time and keeps the state between them; each step is stateless.
 *
 *   plan     the cities to warm
 *   pool     one city's first labels, in the order the page asks about them
 *   geocode  check one batch of those labels: `labels`, at most one browser batch
 *
 * A label is kept exactly as sent: the geocode cache is keyed by its hash, so trimming it
 * here would warm an entry no simulator run ever reads. A label the geocode function
 * would refuse (blank, too long) is refused here too. Anything that cannot be read is
 * null, and the job answers 400.
 *
 * No Deno, npm: or jsr: import, so vitest runs it (sim-prewarm-request.test.ts).
 */
import { PREWARM_GEOCODE_BATCH, prewarmLabelReadable } from './sim-prewarm-steps.ts';

export type PrewarmStep =
  | { readonly step: 'plan' }
  | { readonly step: 'pool'; readonly city: string }
  | { readonly step: 'geocode'; readonly labels: string[] };

const MAX_CITY_LENGTH = 100;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

function readCity(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const city = raw.trim();
  return city.length > 0 && city.length <= MAX_CITY_LENGTH && !CONTROL.test(city) ? city : null;
}

function readLabel(raw: unknown): string | null {
  return typeof raw === 'string' && prewarmLabelReadable(raw) ? raw : null;
}

function readLabels(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > PREWARM_GEOCODE_BATCH) return null;
  const out: string[] = [];
  for (const entry of raw) {
    const label = readLabel(entry);
    if (label === null) return null;
    out.push(label);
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
      const labels = readLabels(b.labels);
      return labels === null ? null : { step: 'geocode', labels };
    }
    default:
      return null;
  }
}

/**
 * The step that writes the shared cache. The job's default mode is a dry run, as for
 * every job on that door, so a call that does not say "send" may read the plan and a
 * city's list and is refused this one.
 */
export function prewarmStepWrites(step: PrewarmStep): boolean {
  return step.step === 'geocode';
}
