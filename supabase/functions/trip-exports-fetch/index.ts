/**
 * trip-exports-fetch: the third door to the trip exports feed (the ring and
 * the hourly job are the other two). A person opened a note's trips and the
 * browser found none of ours that fits the note; this asks Reidey once,
 * "anything after my last number?", through the same claim, cursor and
 * writer as the other two doors.
 *
 * The caller's session decides the company (`get_active_company_id()`, never
 * a body field), and only someone who may link a ride to a note may start a
 * fetch (`current_role_permits('notes', true)`). A company is asked at most
 * once a minute however many people open lists (`ON_DEMAND_PAUSE_MS`).
 *
 * Every answer past the guard is status 200 and one of
 * `{ ok: true, state: 'fetched' | 'recent' | 'busy', entries }` or
 * `{ ok: false, reason: 'not_connected' | 'token_rejected' | 'seal_unreadable' | 'unavailable', entries }`:
 * no outcome code, no id and no sentence of Reidey's leaves this function.
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import { createClient } from 'npm:@supabase/supabase-js@2'
import { corsFor } from '../_shared/http.ts'
// Imported statically: the module's boot clock (`WORKER_BOOTED_AT`) must start when the worker starts.
import { runTripExportsOnDemand } from '../_shared/trip-exports-delivery.ts'

const FN = 'trip-exports-fetch'

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsFor(req) })

  const respond = (body: unknown, status = 200) => {
    const refusal = body as { reason?: unknown } | null
    if (status !== 200 && typeof refusal?.reason === 'string') {
      console.log(JSON.stringify({ level: 'info', fn: FN, status, reason: refusal.reason }))
    }
    return new Response(JSON.stringify(body), {
      status,
      headers: { ...corsFor(req), 'Content-Type': 'application/json' },
    })
  }

  if (req.method !== 'POST') return respond({ ok: false, reason: 'method_not_allowed' }, 405)

  const authorization = req.headers.get('Authorization') ?? ''
  if (authorization === '') return respond({ ok: false, reason: 'not_authorized' }, 401)

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  const asCaller = createClient(supabaseUrl, Deno.env.get('SUPABASE_ANON_KEY') ?? '', {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })

  // The caller's own session decides the company; the body is never read.
  const company = await asCaller.rpc('get_active_company_id')
  if (company.error) return respond({ ok: false, reason: 'not_authorized' }, 401)
  const companyId = company.data as string | null
  if (!companyId) return respond({ ok: false, reason: 'not_authorized' }, 403)

  // Whoever may not link a ride to a note may not start a fetch for one.
  const permitted = await asCaller.rpc('current_role_permits', { p_page: 'notes', p_need_edit: true })
  if (permitted.error || permitted.data !== true) {
    return respond({ ok: false, reason: 'not_authorized' }, 403)
  }

  if (supabaseUrl === '' || serviceKey === '') {
    console.error(JSON.stringify({ level: 'error', fn: FN, step: 'config', company_id: companyId }))
    return respond({ ok: false, reason: 'unavailable', entries: 0 })
  }
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  return respond(await runTripExportsOnDemand(admin, companyId))
})
