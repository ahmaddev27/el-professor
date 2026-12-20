/**
 * The simulator cache pre-warmer, the Deno half (the pure half is sim-prewarm-core.ts,
 * sim-prewarm-steps.ts, sim-prewarm-request.ts and sim-prewarm-wire.ts; this file has no
 * test of its own, like the other *-delivery.ts files).
 *
 * One call is one step, asked by the host wrapper (deploy/sim-cache-prewarm.py), which
 * keeps the state between steps and paces them:
 *
 *   plan     each approved, active company's city once
 *   pool     one city's ordered address pool (public Nominatim + Overpass, as the browser)
 *   geocode  one batch of that pool through our geocoder, stored in the shared cache
 *   route    one slice of a routed set's pool-to-pool legs on osrm-sim, stored likewise
 *
 * The two writing steps use the service-role client of geocode-address and travel-route
 * (sim-cache-rpc.ts) and never ridy's gateway. The answer is coordinates, labels and counts
 * for the wrapper; the log line is counts and codes only.
 */
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { GEOCODER_ORIGIN } from './geocode-core.ts';
import { simCacheRpc } from './sim-cache-rpc.ts';
import { distinctCities } from './sim-prewarm-core.ts';
import { parsePrewarmStep, prewarmStepWrites, type PrewarmStep } from './sim-prewarm-request.ts';
import { geocodeBatch, poolStep, routeSlice, type PrewarmStepDeps } from './sim-prewarm-steps.ts';
import { prewarmLogCounts, prewarmWire, type PlanAnswer, type PrewarmAnswers, type PrewarmStepName } from './sim-prewarm-wire.ts';

const FN = 'notify-expiries';
const PAGE_SIZE = 1000;

export type PrewarmMode = 'dry_run' | 'send';

export interface PrewarmReply {
  readonly status: number;
  readonly answer: Record<string, unknown>;
  /** Counts and codes for the log line; null when nothing ran. */
  readonly counts: Record<string, unknown> | null;
}

function stepDeps(): PrewarmStepDeps {
  return {
    fetchFn: fetch,
    rpc: simCacheRpc(),
    simOrigin: Deno.env.get('OSRM_SIM_ORIGIN') ?? '',
    geocoderOrigin: GEOCODER_ORIGIN,
    now: Date.now,
    log: (entry) => console.log(JSON.stringify({ ...entry, fn: FN, job: 'sim_cache_prewarm' })),
  };
}

/** Rows in pages of PostgREST's cap, because a short page is the only sign it stopped. */
async function pagedRows<T>(read: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await read(from, from + PAGE_SIZE - 1);
    if (error) throw new Error('sim_cache_prewarm plan read failed');
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE_SIZE) return rows;
  }
}

/** The simulator builds its pool for the company's own city (company_settings.city). */
async function planCities(admin: SupabaseClient): Promise<PlanAnswer> {
  const companies = await pagedRows<{ id: string }>((from, to) =>
    admin.from('companies').select('id').eq('approval_status', 'approved').eq('status', 'active').order('id').range(from, to));
  if (companies.length === 0) return { ok: true, cities: [] };
  const ids = new Set(companies.map((c) => c.id));
  const settings = await pagedRows<{ company_id: string; city: string | null }>((from, to) =>
    admin.from('company_settings').select('company_id, city').not('city', 'is', null).order('company_id').range(from, to));
  return { ok: true, cities: distinctCities(settings.filter((s) => ids.has(s.company_id))) };
}

async function runStep(admin: SupabaseClient, step: PrewarmStep): Promise<PrewarmAnswers[PrewarmStepName]> {
  switch (step.step) {
    case 'plan':
      return planCities(admin);
    case 'pool':
      return poolStep(step.city, { fetchFn: fetch });
    case 'geocode':
      return geocodeBatch(step.addresses, stepDeps());
    case 'route':
      return routeSlice(
        { keptByChunk: step.keptByChunk, want: step.want, fromSource: step.fromSource, sourceCount: step.sourceCount },
        stepDeps(),
      );
  }
}

export async function runSimPrewarmStep(admin: SupabaseClient, mode: PrewarmMode, body: unknown): Promise<PrewarmReply> {
  const step = parsePrewarmStep(body);
  if (step === null) return { status: 400, answer: { ok: false, reason: 'invalid_step' }, counts: null };
  if (mode !== 'send' && prewarmStepWrites(step)) {
    return { status: 200, answer: { ok: false, reason: 'dry_run' }, counts: { step: step.step, ok: false, reason: 'dry_run' } };
  }
  const answer = await runStep(admin, step);
  return { status: 200, answer: prewarmWire(step.step, answer), counts: prewarmLogCounts(step.step, answer) };
}
