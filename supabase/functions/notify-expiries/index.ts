/**
 * The nightly notification job: TÜV expiries.
 *
 * ─── Why this is a function of its own ───────────────────────────────────────
 *
 * The rule is to prefer a route on an existing authenticated function, because
 * a new one costs a line in `PUBLIC_FUNCTIONS`/`FUNCTION_ENV` in
 * `supabase/functions/main/index.ts` and one in `deploy/docker-compose.yml`.
 * Both lines are added with this file.
 *
 * It is a function rather than a route because its authorization is not any
 * existing function's. Every other authenticated function answers a **person**:
 * it resolves `auth.uid()` and asks `platform_can(…)` or the caller's profile.
 * This one answers a **cron line holding the service key**, which has no
 * `auth.uid()` at all — every platform RPC would refuse it. Grafting that onto
 * `platform-staff` or `manage-users` would mean adding a branch to those
 * functions that skips their own authorization, which is worse than a line in
 * two lists.
 *
 * `{"job":"sim_cache_prewarm","step":…}` is one step of the simulator cache
 * pre-warmer (`_shared/sim-prewarm-delivery.ts`): `plan`, `pool`, `geocode` or
 * `route`, asked one at a time by the host wrapper `deploy/sim-cache-prewarm.py`,
 * which keeps the state and paces the steps against the box's load. The two
 * writing steps (`geocode`, `route`) fill only the shared simulator cache, through
 * the same service-role RPCs geocode-address and travel-route use, on our geocoder
 * and osrm-sim; outside `send` they answer `dry_run` and write nothing. That is why
 * this function's environment names OSRM_SIM_ORIGIN in `main/index.ts`.
 *
 * ─── Three jobs, one door ────────────────────────────────────────────────────
 *
 * `{"job":"uber_pull"}` is the morning Uber earnings pull: every connected,
 * active company, from 06:00 Europe/Berlin, the seven completed operating days
 * before the morning, with no switch of the company's own (owner, 30.11.2026;
 * `_shared/uber-pull-delivery.ts`). It rides the ten-minute tick that already
 * runs the other jobs, which is also what finishes a morning one tick did not:
 * no host change, no new function. It
 * opens the sealed Reidey token, so this function's environment names
 * PARTNER_SEAL_KEY and PARTNER_REIDEY_BASE_URL in `main/index.ts`.
 *
 * `{"job":"trip_exports"}` reads the trips each company's fleet manager
 * exported in Reidey and applies them to the Fahrtenbuch
 * (`_shared/trip-exports-delivery.ts`), with the same sealed token and the same
 * two variables as the earnings pull. Its cron line is its own, every ten
 * minutes (HANDOFF.md).
 *
 * `{"job":"abrechnung"}` runs the scheduled weekly Abrechnung (drivers' mails and
 * the managers' summary, `_shared/abrechnung-delivery.ts`). It is a second job
 * here rather than a second function because its caller is the same kind of
 * caller — a cron line with the service key and no `auth.uid()` — and a new
 * function costs a line in `FUNCTION_ENV` and one in the compose file. A body
 * with no `job` is the TÜV job, so the installed notification cron line
 * is unchanged. The name is the notifications' and stays, because
 * `PUBLIC_FUNCTIONS`, `FUNCTION_ENV` and the cron line name it.
 *
 * ─── Who may call it ─────────────────────────────────────────────────────────
 *
 * `main/index.ts` verifies that the bearer token was signed by this stack's
 * `JWT_SECRET`. That is authentication, not authorization: **every signed-in
 * customer holds such a token.** So the gate here is that the bearer must be
 * exactly `SUPABASE_SERVICE_ROLE_KEY`, compared in constant time. It is
 * deliberately not "a platform capability", because the caller is a cron line
 * and not a member of the platform team.
 *
 * ─── The dry run is real ─────────────────────────────────────────────────────
 *
 * `{"mode":"dry_run"}` reads the same rows, makes the same decision and builds
 * the same mails, then claims nothing, sends nothing and writes nothing. It is
 * the mode the host cron line is installed with first. **The default is
 * `dry_run`**: a call with no body, or a body that does not parse, reports and
 * sends nothing, so a mistyped cron line cannot mail a customer.
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { corsFor } from '../_shared/http.ts';
import { logFailure } from '../_shared/otp-core.ts';
import { runNotificationJob, type NotificationRunMode } from '../_shared/notification-delivery.ts';
import { runAbrechnungJob } from '../_shared/abrechnung-delivery.ts';
import { runUberPullJob } from '../_shared/uber-pull-delivery.ts';
import { runUberHistory, type UberHistoryReport } from '../_shared/uber-history-delivery.ts';
import { runTripExportsJob } from '../_shared/trip-exports-delivery.ts';
import { runSimPrewarmStep } from '../_shared/sim-prewarm-delivery.ts';

const FN = 'notify-expiries';
/** The tick's worker is stopped at 60 s; a Reidey call may run 15 s past this. */
const HISTORY_BUDGET_MS = 40_000;

/** Constant-time comparison, so a wrong key learns nothing from how long it took. */
function secretEquals(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  // The lengths themselves are not secret; the bytes are.
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

function bearer(req: Request): string | null {
  const header = req.headers.get('Authorization');
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
  return token;
}

/**
 * The job and the mode a request asks for.
 *
 * `{"job":"abrechnung"}` is the scheduled Abrechnung; anything else, an absent
 * `job` included, is the TÜV job, so the cron line installed for the
 * notifications keeps working unchanged. `mode` is `dry_run` for anything that
 * is not exactly `send`, and an unreadable body is a dry run of the default job.
 */
type JobName = 'expiries' | 'abrechnung' | 'uber_pull' | 'uber_history' | 'sim_cache_prewarm' | 'trip_exports';
const JOB_NAMES: readonly JobName[] = ['expiries', 'abrechnung', 'uber_pull', 'uber_history', 'sim_cache_prewarm', 'trip_exports'];
/** The body is returned too, because the pre-warmer reads its step from it. */
async function requestOf(req: Request): Promise<{ job: JobName | 'unknown'; mode: NotificationRunMode; body: unknown }> {
  try {
    const body = await req.json();
    const fields = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const mode = fields.mode === 'send' ? 'send' : 'dry_run';
    if (fields.job === undefined) return { job: 'expiries', mode, body };
    if ((JOB_NAMES as readonly unknown[]).includes(fields.job)) return { job: fields.job as JobName, mode, body };
    return { job: 'unknown', mode: 'dry_run', body: null };
  } catch {
    return { job: 'expiries', mode: 'dry_run', body: null };
  }
}

/**
 * The history's counts for the log line and the answer: numbers only. The
 * mode is left out because the caller's line already carries it once.
 */
function historyCounts(report: UberHistoryReport) {
  const { items: _items, mode: _mode, ...counts } = report;
  return counts;
}

/**
 * The history step that follows the morning pull in send mode. Its failure is
 * logged and reported but never changes the pull's own answer.
 */
async function historyAfterPull(admin: SupabaseClient, requestStart: number) {
  try {
    return historyCounts(await runUberHistory(admin, 'send', requestStart + HISTORY_BUDGET_MS));
  } catch (err) {
    logFailure(FN, 'history', { purpose: 'uber_history' }, err);
    return { failed: true };
  }
}

Deno.serve(async (req: Request) => {
  const requestStart = Date.now();
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsFor(req) });

  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...corsFor(req), 'Content-Type': 'application/json' },
    });

  if (req.method !== 'POST') {
    return respond({ ok: false, reason: 'method_not_allowed' }, 405);
  }

  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  const token = bearer(req);
  if (!serviceKey || !token || !secretEquals(token, serviceKey)) {
    // No detail: a caller who is not the job learns only that it is not.
    return respond({ ok: false, reason: 'not_authorized' }, 403);
  }

  const { job, mode, body } = await requestOf(req);
  // A job this build does not know sends nothing and says so.
  if (job === 'unknown') return respond({ ok: false, reason: 'unknown_job' }, 400);

  try {
    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      serviceKey,
      { auth: { autoRefreshToken: false, persistSession: false } },
    );

    if (job === 'uber_pull') {
      const report = await runUberPullJob(admin, mode);
      const history = mode === 'send' ? await historyAfterPull(admin, requestStart) : undefined;
      // The run's shape for the cron line's log. No name and no amount appears in it.
      console.log(JSON.stringify({
        level: 'info', fn: FN, step: 'run', job, mode,
        companies_scanned: report.companies_scanned, companies_due: report.companies_due,
        claimed: report.claimed, imported: report.imported, unchanged: report.unchanged,
        already_claimed: report.already_claimed, gaps: report.gaps, failed: report.failed,
        held_back: report.held_back, deferred: report.deferred,
      }));
      if (history) console.log(JSON.stringify({ level: 'info', fn: FN, step: 'run', job: 'uber_history', mode, ...history }));
      return respond({ ok: true, job, ...report, ...(history ? { history } : {}) });
    }

    if (job === 'trip_exports') {
      const report = await runTripExportsJob(admin, mode);
      // The run's shape for the cron line's log: counts and codes only.
      const { items: _items, ...counts } = report;
      console.log(JSON.stringify({ level: 'info', fn: FN, step: 'run', job, ...counts }));
      // A send answers counts only: no company id, no per-company item. The dry run is unchanged.
      return respond({ ok: true, job, ...(mode === 'send' ? counts : report) });
    }

    if (job === 'sim_cache_prewarm') {
      const reply = await runSimPrewarmStep(admin, mode, body);
      // Counts and codes only: never a city, a label or a point.
      if (reply.counts) console.log(JSON.stringify({ level: 'info', fn: FN, step: 'run', job, mode, ...reply.counts }));
      return respond({ job, ...reply.answer }, reply.status);
    }

    if (job === 'uber_history') {
      const report = await runUberHistory(admin, mode, requestStart + HISTORY_BUDGET_MS);
      console.log(JSON.stringify({ level: 'info', fn: FN, step: 'run', job, mode, ...historyCounts(report) }));
      return respond({ ok: true, job, ...report });
    }

    if (job === 'abrechnung') {
      const report = await runAbrechnungJob(admin, mode);
      // The run's shape for the cron line's log. No address and no name appears in it.
      console.log(JSON.stringify({
        level: 'info', fn: FN, step: 'run', job, mode,
        companies_scanned: report.companies_scanned, companies_due: report.companies_due,
        figures_failed: report.figures_failed,
        driver_mails_sent: report.driver_mails_sent, driver_mails_failed: report.driver_mails_failed,
        manager_summaries_sent: report.manager_summaries_sent,
        manager_summaries_failed: report.manager_summaries_failed,
        reminders_due: report.reminders_due,
        reminder_mails_sent: report.reminder_mails_sent,
        reminder_mails_failed: report.reminder_mails_failed,
      }));
      return respond({ ok: true, job, ...report });
    }

    const report = await runNotificationJob(admin, mode);
    // The run's shape, for the cron line's log. No address appears in it.
    console.log(JSON.stringify({
      level: 'info', fn: FN, step: 'run', mode,
      companies_scanned: report.companies_scanned, planned: report.planned,
      sent: report.sent, no_recipients: report.no_recipients,
      already_claimed: report.already_claimed, send_failed: report.send_failed,
      lookup_failed: report.lookup_failed,
    }));
    return respond({ ok: true, ...report });
  } catch (err) {
    logFailure(FN, 'run', { purpose: job, mode }, err);
    return respond({ ok: false, reason: 'run_failed' }, 500);
  }
});
