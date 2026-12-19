/**
 * Road time between coordinate pairs, asked of whatever answers to the name
 * `osrm` on this stack's network.
 *
 * Since 25.10.2026 that is one of two things, and this function cannot tell
 * them apart on purpose: the `osrm` service in deploy/docker-compose.yml, a
 * routing container of our own, or the `osrm-gateway` service, which takes the
 * same name by network alias and forwards to the OSRM ridy runs on this host
 * under a rate limit (deploy/osrm-gateway.conf). The two profiles are mutually
 * exclusive and deploy.sh refuses a release that names both. What changes for a
 * caller is only that ridy's OSRM carries no data_version, so the answer's is
 * null and osrmSourceLabel() prints `osrm` without a month.
 *
 * The Fahrtenanalyse checks whether a driver could get from one ride's drop-off
 * to the next ride's pickup in the time between them. It needs a driving time;
 * this function gets one from OSRM
 * and answers what the container measured, pair by pair. What the numbers mean
 * for the check is decided in the browser (src/utils/travelRouting) and by the
 * rule travel.ts already has; the wire contract is in _shared/travel-route-core.ts.
 *
 * ## Who may ask
 *
 * It is NOT in `PUBLIC_FUNCTIONS`, and the router's check is not the
 * authorization: that check admits any token this stack signed, the anon key
 * that ships in the browser bundle included. So the function asks GoTrue who the
 * caller is (the anon key is not a user and is refused) and asks the database
 * for the caller's company with `get_active_company_id()`, the helper every
 * business table asks: a company or an account the screens refuse gets nothing
 * here either, and a platform account gets an answer only inside an open
 * context on a company (view or support, as for every business table). The
 * answer is public geography and reveals nothing of any
 * company, so there is no role gate beyond that; the point of the gate is that
 * the routing container is a CPU on a host shared with another live product,
 * and the anon key must not be able to use it. In shared mode that point gets
 * sharper rather than weaker: the CPU behind this gate is then that other
 * product's own, so this gate and the gateway's budget are the two things
 * standing between a token anyone can read out of the bundle and ridy's server.
 *
 * ## What it reads and writes
 *
 * No table, no storage, no mail. The default lane (the Fahrtenanalyse) holds no
 * database connection of its own: it receives coordinates and ids, calls one
 * fixed address, and logs counts. A coordinate is never logged: the pairs are the
 * places a passenger was picked up and dropped off.
 *
 * The one exception, since 19.12.2026, is the SIM LANE's shared route cache: with
 * the service-role key (in FUNCTION_ENV for this reason alone) the function asks
 * and fills two service_role-only RPCs, sim_route_legs_lookup and
 * sim_route_legs_store, through _shared/sim-cache-rpc.ts. It keeps only legs
 * osrm-sim itself measured, as microdegree keys with four numbers; never an
 * unavailable, never a ridy-gateway answer, never an address. Every failure of
 * the cache is today's path (_shared/sim-route-cache-flow.ts); the default lane
 * never touches it.
 *
 * ## It does not decide
 *
 * Whether a pair "passed" is not here. A result carries a duration, a distance
 * and how far each point had to be moved onto a road; a failure carries a
 * reason. No result is ever invented: a container that is down, slow or wrong
 * produces `unavailable` pairs and an ordinary 200, and the screen keeps saying
 * "nicht prüfbar".
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { corsFor } from '../_shared/http.ts'
import { runAfterResponse } from '../_shared/run-after-response.ts'
import { simCacheRpc } from '../_shared/sim-cache-rpc.ts'
import { routeSimWithCache } from '../_shared/sim-route-cache-flow.ts'
import {
  maxPairsAfter,
  OSRM_ORIGIN,
  parseRouteBody,
  refusalStatus,
  routePairsWithFallback,
  type RouteRefusalReason,
  type RouteResult,
} from '../_shared/travel-route-core.ts'

/** One route takes milliseconds; three seconds is a container that is stuck. */
const REQUEST_TIMEOUT_MS = 3_000
/**
 * How many of a call's pairs are asked for at once.
 *
 * Four, and the number is not free. Since 25.10.2026 the address behind
 * OSRM_ORIGIN may be the gateway to the OSRM ridy runs
 * (deploy/osrm-gateway.conf), which admits twelve requests in flight for the
 * whole stack because that is the product's own widest fan-out: the browser
 * runs three of these calls at a time (DEFAULT_CALL_CONCURRENCY,
 * src/utils/travelRouting/prefetch.ts), and three times four is that twelve. So
 * one screen fits the budget exactly and never asks for more than it may have.
 *
 * It costs no throughput there, because the gateway's rate and not the fan-out
 * is what bounds a month of rides; against a routing container of our own it is
 * the one thing it costs, and the stricter of the two modes is the one that has
 * to bind. tests/deploy/osrm-gateway.test.ts reads all three numbers from their
 * own sources and fails the build when they stop multiplying out.
 *
 * Raising it is therefore not a local decision: it is the gateway's budget, and
 * what that budget costs another product's server is unmeasured.
 */
const CONCURRENCY = 4
/** Inside the router's 60 s worker limit, with room to answer what was routed. */
const DEADLINE_MS = 25_000

/**
 * The sim lane's local engine; empty turns the lane off and everything uses
 * OSRM_ORIGIN. While it is set, the sim lane takes up to MAX_SIM_PAIRS_PER_CALL
 * pairs a call and asks osrm-sim with /table, one request per source
 * (routePairsTable): the simulator's month needs hundreds of thousands of
 * pairs, and one /route request per pair made that hours. The gateway is still
 * asked with /route only, for the pairs osrm-sim could not route, at the same
 * CONCURRENCY.
 */
const OSRM_SIM_ORIGIN = Deno.env.get('OSRM_SIM_ORIGIN') ?? ''
const SIM_ENABLED = OSRM_SIM_ORIGIN !== ''

/** Counts by outcome. Never a coordinate, an id or an address. */
function tally(results: readonly RouteResult[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const result of results) {
    const key = result.kind === 'route' ? 'routed' : result.reason
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsFor(req) })

  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsFor(req), 'Content-Type': 'application/json' },
    })
  const refuse = (reason: RouteRefusalReason) => respond({ ok: false, reason }, refusalStatus(reason))

  if (req.method !== 'POST') return refuse('method_not_allowed')

  const authorization = req.headers.get('Authorization') ?? ''
  if (!authorization.startsWith('Bearer ')) return refuse('not_authenticated')

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY') ?? ''
  if (supabaseUrl === '' || anonKey === '') return refuse('server_error')

  try {
    const asCaller = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { autoRefreshToken: false, persistSession: false },
    })

    // The caller is a person. The anon key and the service key carry no `sub`
    // and GoTrue refuses both.
    const { data: caller, error: callerError } = await asCaller.auth.getUser()
    if (callerError || !caller?.user) return refuse('not_authenticated')

    // And belongs to a company the product lets work: the helper every business
    // table asks, so a blocked company or account is refused here as it is there.
    const company = await asCaller.rpc('get_active_company_id')
    if (company.error) return refuse('server_error')
    if (!company.data) return refuse('no_company')

    const parsed = parseRouteBody(await req.text(), { simEnabled: SIM_ENABLED })
    if (!parsed.ok) return refuse(parsed.problem)

    const useSim = parsed.lane === 'sim' && SIM_ENABLED
    const route = (pairs: Parameters<typeof routePairsWithFallback>[0]) => routePairsWithFallback(pairs, {
      fetchFn: fetch,
      baseUrl: useSim ? OSRM_SIM_ORIGIN : OSRM_ORIGIN,
      fallbackBaseUrl: useSim ? OSRM_ORIGIN : undefined,
      primary: useSim ? 'table' : 'route',
      timeoutMs: REQUEST_TIMEOUT_MS,
      concurrency: CONCURRENCY,
      deadlineMs: DEADLINE_MS,
      now: () => Date.now(),
    })
    // Sim lane only: the shared cache decides which pairs are routed. The default lane is exactly as before.
    const outcome = useSim
      ? await routeSimWithCache(parsed.pairs, route, { fetchFn: fetch, simOrigin: OSRM_SIM_ORIGIN, rpc: simCacheRpc(), log: (entry) => console.log(JSON.stringify(entry)) })
      : { ...(await route(parsed.pairs)), cached: 0, afterResponse: null }
    console.log(JSON.stringify({ level: 'info', fn: 'travel-route', pairs: parsed.pairs.length, lane: parsed.lane, fallback: outcome.fallbackAsked, cached: outcome.cached, outcome: tally(outcome.results) }))
    if (outcome.afterResponse) {
      const store = outcome.afterResponse()
      if (!runAfterResponse(store)) await store
    }
    return respond({
      ok: true,
      data_version: outcome.dataVersion,
      max_pairs: maxPairsAfter(parsed.lane, SIM_ENABLED, outcome.fallbackAsked),
      ...(useSim ? { cached: outcome.cached } : {}),
      results: outcome.results,
    })
  } catch (err) {
    // The detail names modules and hosts, which is our business and not the
    // caller's: it goes to the log, and the id ties the two together.
    const requestId = crypto.randomUUID().slice(0, 8)
    console.error(JSON.stringify({ level: 'error', fn: 'travel-route', request_id: requestId, detail: err instanceof Error ? `${err.name}: ${err.message}` : String(err) }))
    return respond({ ok: false, reason: 'server_error', request_id: requestId }, 500)
  }
})
