-- Panel phase 2: what the platform sees of the Reidey connection, the morning
-- Uber pull and the server's Uber history rebuild, across companies.
--
-- Until now the panel showed none of it. The company admin sees their own
-- company's pull on Einstellungen and the history card on Umsätze; root read
-- the rest with psql. These four read models are the panel's only way in, and
-- they follow 20260916140000's shape (plan 3.D) exactly, like the staff roster
-- (20260920140000) and the money (20260924110000):
--
--   * VOLATILE and SECURITY DEFINER, EXECUTE for `authenticated` alone: anon
--     and the service role have no auth.uid() to answer for.
--   * The arguments are checked first and a broken contract raises 22023.
--   * Then `platform_can('business.read')`: owner, support and read_only, the
--     roles that may open a company. Billing does not hold it and gets
--     {"ok": false, "reason": "not_authorized"} as a return value, with a
--     `denied` row. `metrics.read` (owner, billing, read_only) would have been
--     the other candidate; nothing asks it, and handing it to support would
--     have meant restating the capability matrix (steering, 03.12.2026).
--   * Exactly one `read` row per call through app_private.platform_read_record,
--     action `platform_read.<name>`. The per-company model writes its row
--     through audit_write under the same two rules, because its row names the
--     company as its target id, which platform_read_record does not take.
--   * Pages of at most 100 rows, an offset of at most 10000.
--   * The SQL lives in app_private.<name>_statement(), so the kit EXPLAINs what
--     production runs.
--
-- The four models and their columns. This list is the data protection review:
-- a company's name and id, dates, counts and fixed codes. No person's name
-- (the unlinked earners' names stay on their run rows; a count leaves), no
-- amount, no credential, its hash, label or partner id, no Uber or Reidey id.
--
--   public.platform_uber_pull_status_list(p_days, p_limit, p_offset)
--     action platform_read.uber_pull_status_list, target type company.
--     Every company holding a live sealed Reidey credential:
--       company_id, company_name,
--       paused            a uber_pull_schedules row whose enabled is not true
--                         (uber_pull_daily_candidates' own test),
--       last_success_day  the newest day a daily run ended imported, unchanged
--                         or nothing_to_import, of all time; NULL if none,
--       days_failed       of the completed operating days in the window (the
--                         p_days days before this morning), how many have a
--                         latest daily run that failed: no outcome yet or an
--                         outcome that is neither a success nor a gap,
--       days_with_gap     how many ended imported_with_gap,
--       unlinked_count    the distinct earner names those same latest runs
--                         carry in `unlinked` (a name is counted once however
--                         many days it appears on),
--       pending_links     pending partner_driver_links rows for Reidey.
--     A failure and a gap are uber-pull-core.ts's isFailure and isGap, word for
--     word; src/utils/platformOperationsReadModels.test.ts holds the two lists
--     together. "Latest" is per operating day, the run of the newest morning:
--     that is how a day heals. A run claimed this morning and not yet settled
--     counts as failed for as long as it runs, which is isFailure's rule too.
--     Problems first: paused, failed, gap, unlinked or pending.
--
--   public.platform_uber_history_list(p_limit, p_offset)
--     action platform_read.uber_history_list, target type company.
--     Every company whose app_private.uber_history_plans row is not finished:
--       company_id, company_name,
--       state             measure, stage, wait_approval or apply: the phase
--                         public.uber_history_state answers, computed the same
--                         way (that function is VOLATILE and inserts a plan, so
--                         it is not called; the self-check and the kit compare),
--       since             when the rebuild began (the plan's created_at),
--       weeks_total       the Mondays from the plan's oldest day to its end,
--       weeks_applied     the weeks already written,
--       days_incomplete   staged days Reidey refused,
--       hand_copy_groups  the hand-typed groups this plan has archived so far.
--     Visibility only: the company's administrator approves (01.12.2026). The
--     copies a waiting plan WOULD archive are in the company's own report, and
--     running that report for every company of a page is a full selection per
--     week per company inside one audited read; the panel says "archiviert".
--     Waiting for a yes first, then the oldest rebuild.
--
--   public.platform_partner_connection_list(p_limit, p_offset)
--     action platform_read.partner_connection_list, target type company.
--     Every approved, active company:
--       company_id, company_name,
--       connected         a live sealed Reidey credential exists: the same
--                         EXISTS uber_pull_daily_candidates writes, character
--                         for character (the self-check and the kit compare),
--       connected_since   when that credential was created (a rotation starts
--                         it again),
--       last_pull_at      when the company's newest pull run was claimed,
--       last_pull_outcome that run's outcome code, NULL while it runs or after
--                         a crash.
--     Plus `summary` {companies, connected} over the whole list, for the
--     panel's "verbunden: n / m". Not connected first.
--
--   public.platform_company_operations(p_company_id)
--     action platform_read.company_operations, the company in company_id,
--     target type company. The three rows above for one company, in one call
--     and one read row, for the company page: {uber_pull, history, connection},
--     each the item its list would return, or NULL where the company is not in
--     that list (no credential, no unfinished plan, not approved and active).
--
-- Nothing here reads fahrtenbuch_trips, receipts or income; the self-check and
-- tests/rls/platform-operations-readmodels.sql read the statements for it.
--
-- Additive: four functions and three statements, no table, no policy, no grant
-- elsewhere. No SCHEMA_EPOCH bump.

-- ─── Statements ─────────────────────────────────────────────────────────────

-- $1 company (NULL: every company), $2 days, $3 limit, $4 offset.
-- Returns {"total": n, "items": [...]}.
CREATE OR REPLACE FUNCTION app_private.platform_uber_pull_status_list_statement()
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN $sql$
WITH morning AS (
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date AS d
),
filtered AS (
  SELECT c.id, c.name
    FROM public.companies c
   WHERE ($1::uuid IS NULL OR c.id = $1::uuid)
     AND EXISTS (
             SELECT 1 FROM app_private.partner_credentials pc
              WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL)
),
latest AS (
  SELECT DISTINCT ON (r.company_id, r.day_key)
         r.company_id, r.day_key, r.outcome, r.unlinked
    FROM public.uber_pull_runs r
    JOIN filtered f ON f.id = r.company_id
   CROSS JOIN morning m
   WHERE r.pass = 'daily'
     AND r.day_key >= m.d - $2::integer
     AND r.day_key <  m.d
   ORDER BY r.company_id, r.day_key, r.occurrence_day DESC NULLS LAST, r.claimed_at DESC, r.id DESC
),
run_figures AS (
  SELECT l.company_id,
         count(*) FILTER (
           WHERE l.outcome IS NULL
              OR l.outcome NOT IN ('imported', 'unchanged', 'nothing_to_import', 'imported_with_gap'))::integer AS days_failed,
         count(*) FILTER (WHERE l.outcome = 'imported_with_gap')::integer AS days_with_gap
    FROM latest l
   GROUP BY l.company_id
),
unlinked AS (
  SELECT l.company_id, count(DISTINCT lower(btrim(u.value ->> 'name')))::integer AS unlinked_count
    FROM latest l
   CROSS JOIN LATERAL jsonb_array_elements(l.unlinked) AS u(value)
   GROUP BY l.company_id
),
pending AS (
  SELECT k.company_id, count(*)::integer AS pending_links
    FROM public.partner_driver_links k
    JOIN filtered f ON f.id = k.company_id
   WHERE k.partner = 'reidey' AND k.status = 'pending'
   GROUP BY k.company_id
),
paused AS (
  SELECT DISTINCT s.company_id
    FROM public.uber_pull_schedules s
    JOIN filtered f ON f.id = s.company_id
   WHERE s.enabled IS NOT TRUE
),
figures AS (
  SELECT f.id, f.name,
         (pz.company_id IS NOT NULL)        AS paused,
         coalesce(rf.days_failed, 0)        AS days_failed,
         coalesce(rf.days_with_gap, 0)      AS days_with_gap,
         coalesce(ul.unlinked_count, 0)     AS unlinked_count,
         coalesce(pe.pending_links, 0)      AS pending_links
    FROM filtered f
    LEFT JOIN paused      pz ON pz.company_id = f.id
    LEFT JOIN run_figures rf ON rf.company_id = f.id
    LEFT JOIN unlinked    ul ON ul.company_id = f.id
    LEFT JOIN pending     pe ON pe.company_id = f.id
),
page AS (
  SELECT g.*,
         row_number() OVER (ORDER BY
           (g.paused OR g.days_failed > 0 OR g.days_with_gap > 0
              OR g.unlinked_count > 0 OR g.pending_links > 0) DESC,
           g.days_failed + g.days_with_gap DESC,
           g.unlinked_count + g.pending_links DESC,
           lower(g.name) ASC,
           g.id) AS ord
    FROM figures g
   ORDER BY ord
   LIMIT $3::integer OFFSET $4::integer
),
last_success AS (
  SELECT r.company_id, max(r.day_key) AS last_success_day
    FROM public.uber_pull_runs r
    JOIN page p ON p.id = r.company_id
   WHERE r.pass = 'daily'
     AND r.outcome IN ('imported', 'unchanged', 'nothing_to_import')
   GROUP BY r.company_id
)
SELECT jsonb_build_object(
  'total', (SELECT count(*) FROM filtered),
  'items', coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'company_id',       p.id,
             'company_name',     p.name,
             'paused',           p.paused,
             'last_success_day', ls.last_success_day,
             'days_failed',      p.days_failed,
             'days_with_gap',    p.days_with_gap,
             'unlinked_count',   p.unlinked_count,
             'pending_links',    p.pending_links
           ) ORDER BY p.ord)
      FROM page p
      LEFT JOIN last_success ls ON ls.company_id = p.id
  ), '[]'::jsonb))
$sql$;
END;
$fn$;

-- $1 company (NULL: every company), $2 limit, $3 offset.
-- Returns {"total": n, "items": [...]}.
CREATE OR REPLACE FUNCTION app_private.platform_uber_history_list_statement()
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN $sql$
WITH filtered AS (
  SELECT p.company_id AS id, c.name, p.created_at, p.had_uber_rows, p.measured_at,
         p.oldest_day, p.stage_end, p.approved_at,
         CASE WHEN p.oldest_day IS NULL OR p.stage_end IS NULL THEN 0
              ELSE p.stage_end - p.oldest_day + 1 END AS days_total,
         CASE WHEN p.oldest_day IS NULL OR p.stage_end IS NULL THEN 0
              ELSE (date_trunc('week', p.stage_end::timestamp)::date - p.oldest_day) / 7 + 1 END AS weeks_total
    FROM app_private.uber_history_plans p
    JOIN public.companies c ON c.id = p.company_id
   WHERE p.finished_at IS NULL
     AND ($1::uuid IS NULL OR p.company_id = $1::uuid)
),
plan_days AS (
  SELECT x.company_id, x.day, x.complete
    FROM app_private.uber_history_days x
    JOIN filtered f ON f.id = x.company_id
),
applied AS (
  SELECT w.company_id, w.monday
    FROM app_private.uber_history_weeks w
    JOIN filtered f ON f.id = w.company_id
   WHERE w.applied_at IS NOT NULL
),
staged_days AS (
  SELECT d.company_id, d.day
    FROM plan_days d
    JOIN filtered f ON f.id = d.company_id
   WHERE d.day BETWEEN f.oldest_day AND f.stage_end
  UNION
  SELECT a.company_id, a.monday + n.k
    FROM applied a
    JOIN filtered f ON f.id = a.company_id
   CROSS JOIN generate_series(0, 6) AS n(k)
   WHERE a.monday + n.k BETWEEN f.oldest_day AND f.stage_end
),
staged AS (
  SELECT s.company_id, count(*)::integer AS days_staged
    FROM staged_days s
   GROUP BY s.company_id
),
incomplete AS (
  SELECT d.company_id, count(*)::integer AS days_incomplete
    FROM plan_days d
   WHERE NOT d.complete
   GROUP BY d.company_id
),
weeks AS (
  SELECT a.company_id, count(*)::integer AS weeks_applied
    FROM applied a
   GROUP BY a.company_id
),
hand AS (
  SELECT h.company_id,
         count(DISTINCT (h.monday,
                         lower(btrim(h.income_row ->> 'driver_name')),
                         h.income_row ->> 'type'))::integer AS hand_copy_groups
    FROM app_private.uber_history_hand_archive h
    JOIN filtered f ON f.id = h.company_id AND h.plan_created_at = f.created_at
   WHERE h.restored_at IS NULL
   GROUP BY h.company_id
),
figures AS (
  SELECT f.id, f.name, f.created_at, f.weeks_total,
         CASE WHEN f.measured_at IS NULL THEN 'measure'
              WHEN coalesce(st.days_staged, 0) < f.days_total THEN 'stage'
              WHEN f.had_uber_rows AND f.approved_at IS NULL THEN 'wait_approval'
              ELSE 'apply' END                AS state,
         coalesce(wk.weeks_applied, 0)        AS weeks_applied,
         coalesce(ic.days_incomplete, 0)      AS days_incomplete,
         coalesce(hd.hand_copy_groups, 0)     AS hand_copy_groups
    FROM filtered f
    LEFT JOIN staged     st ON st.company_id = f.id
    LEFT JOIN incomplete ic ON ic.company_id = f.id
    LEFT JOIN weeks      wk ON wk.company_id = f.id
    LEFT JOIN hand       hd ON hd.company_id = f.id
),
page AS (
  SELECT g.*,
         row_number() OVER (ORDER BY
           (g.state = 'wait_approval') DESC,
           g.created_at ASC,
           lower(g.name) ASC,
           g.id) AS ord
    FROM figures g
   ORDER BY ord
   LIMIT $2::integer OFFSET $3::integer
)
SELECT jsonb_build_object(
  'total', (SELECT count(*) FROM filtered),
  'items', coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'company_id',       p.id,
             'company_name',     p.name,
             'state',            p.state,
             'since',            p.created_at,
             'weeks_total',      p.weeks_total,
             'weeks_applied',    p.weeks_applied,
             'days_incomplete',  p.days_incomplete,
             'hand_copy_groups', p.hand_copy_groups
           ) ORDER BY p.ord)
      FROM page p
  ), '[]'::jsonb))
$sql$;
END;
$fn$;

-- $1 company (NULL: every company), $2 limit, $3 offset.
-- Returns {"total": n, "summary": {...}, "items": [...]}.
CREATE OR REPLACE FUNCTION app_private.platform_partner_connection_list_statement()
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN $sql$
WITH filtered AS (
  SELECT c.id, c.name
    FROM public.companies c
   WHERE c.approval_status = 'approved'
     AND c.status = 'active'
     AND ($1::uuid IS NULL OR c.id = $1::uuid)
),
connected AS (
  SELECT c.id
    FROM filtered c
   WHERE EXISTS (
             SELECT 1 FROM app_private.partner_credentials pc
              WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL)
),
page AS (
  SELECT f.id, f.name, (k.id IS NOT NULL) AS connected,
         row_number() OVER (ORDER BY (k.id IS NOT NULL) ASC, lower(f.name) ASC, f.id) AS ord
    FROM filtered f
    LEFT JOIN connected k ON k.id = f.id
   ORDER BY ord
   LIMIT $2::integer OFFSET $3::integer
),
since AS (
  SELECT pc.company_id, max(pc.created_at) AS connected_since
    FROM app_private.partner_credentials pc
    JOIN page p ON p.id = pc.company_id AND p.connected
   WHERE pc.partner = 'reidey' AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL
   GROUP BY pc.company_id
),
last_run AS (
  SELECT DISTINCT ON (r.company_id) r.company_id, r.claimed_at, r.outcome
    FROM public.uber_pull_runs r
    JOIN page p ON p.id = r.company_id
   ORDER BY r.company_id, r.claimed_at DESC, r.id DESC
)
SELECT jsonb_build_object(
  'total', (SELECT count(*) FROM filtered),
  'summary', jsonb_build_object(
    'companies', (SELECT count(*) FROM filtered),
    'connected', (SELECT count(*) FROM connected)),
  'items', coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'company_id',        p.id,
             'company_name',      p.name,
             'connected',         p.connected,
             'connected_since',   s.connected_since,
             'last_pull_at',      lr.claimed_at,
             'last_pull_outcome', lr.outcome
           ) ORDER BY p.ord)
      FROM page p
      LEFT JOIN since    s  ON s.company_id  = p.id
      LEFT JOIN last_run lr ON lr.company_id = p.id
  ), '[]'::jsonb))
$sql$;
END;
$fn$;

-- ─── The three lists ────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.platform_uber_pull_status_list(
  p_days   integer DEFAULT 7,
  p_limit  integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action   CONSTANT text    := 'platform_read.uber_pull_status_list';
  c_max_days CONSTANT integer := 31;
  v_days    integer;
  v_limit   integer;
  v_offset  integer;
  v_request jsonb;
  v_page    jsonb;
BEGIN
  v_days   := coalesce(p_days, 7);
  v_limit  := app_private.platform_read_limit(p_limit);
  v_offset := app_private.platform_read_offset(p_offset);

  IF v_days < 1 OR v_days > c_max_days THEN
    RAISE EXCEPTION 'platform_uber_pull_status_list: invalid arguments' USING ERRCODE = '22023';
  END IF;

  v_request := jsonb_build_object('days', v_days, 'limit', v_limit, 'offset', v_offset);

  IF NOT coalesce(public.platform_can('business.read'), false) THEN
    PERFORM app_private.platform_read_record(c_action, 'denied', NULL, 'company',
                                             jsonb_build_object('request', v_request));
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  EXECUTE app_private.platform_uber_pull_status_list_statement() INTO v_page
    USING NULL::uuid, v_days, v_limit, v_offset;

  PERFORM app_private.platform_read_record(c_action, 'ok', NULL, 'company',
    jsonb_build_object('request', v_request,
                       'returned', jsonb_array_length(v_page -> 'items'),
                       'total', v_page -> 'total'));

  RETURN jsonb_build_object('ok', true, 'total', v_page -> 'total', 'limit', v_limit,
                            'offset', v_offset, 'days', v_days, 'items', v_page -> 'items');
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_uber_history_list(
  p_limit  integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action CONSTANT text := 'platform_read.uber_history_list';
  v_limit   integer;
  v_offset  integer;
  v_request jsonb;
  v_page    jsonb;
BEGIN
  v_limit  := app_private.platform_read_limit(p_limit);
  v_offset := app_private.platform_read_offset(p_offset);

  v_request := jsonb_build_object('limit', v_limit, 'offset', v_offset);

  IF NOT coalesce(public.platform_can('business.read'), false) THEN
    PERFORM app_private.platform_read_record(c_action, 'denied', NULL, 'company',
                                             jsonb_build_object('request', v_request));
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  EXECUTE app_private.platform_uber_history_list_statement() INTO v_page
    USING NULL::uuid, v_limit, v_offset;

  PERFORM app_private.platform_read_record(c_action, 'ok', NULL, 'company',
    jsonb_build_object('request', v_request,
                       'returned', jsonb_array_length(v_page -> 'items'),
                       'total', v_page -> 'total'));

  RETURN jsonb_build_object('ok', true, 'total', v_page -> 'total', 'limit', v_limit,
                            'offset', v_offset, 'items', v_page -> 'items');
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_partner_connection_list(
  p_limit  integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action CONSTANT text := 'platform_read.partner_connection_list';
  v_limit   integer;
  v_offset  integer;
  v_request jsonb;
  v_page    jsonb;
BEGIN
  v_limit  := app_private.platform_read_limit(p_limit);
  v_offset := app_private.platform_read_offset(p_offset);

  v_request := jsonb_build_object('limit', v_limit, 'offset', v_offset);

  IF NOT coalesce(public.platform_can('business.read'), false) THEN
    PERFORM app_private.platform_read_record(c_action, 'denied', NULL, 'company',
                                             jsonb_build_object('request', v_request));
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  EXECUTE app_private.platform_partner_connection_list_statement() INTO v_page
    USING NULL::uuid, v_limit, v_offset;

  PERFORM app_private.platform_read_record(c_action, 'ok', NULL, 'company',
    jsonb_build_object('request', v_request,
                       'returned', jsonb_array_length(v_page -> 'items'),
                       'total', v_page -> 'total'));

  RETURN jsonb_build_object('ok', true, 'total', v_page -> 'total', 'limit', v_limit,
                            'offset', v_offset, 'summary', v_page -> 'summary',
                            'items', v_page -> 'items');
END;
$$;

-- ─── One company ────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.platform_company_operations(p_company_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action CONSTANT text    := 'platform_read.company_operations';
  c_days   CONSTANT integer := 7;
  v_pull       jsonb;
  v_history    jsonb;
  v_connection jsonb;
  v_audit_id   bigint;
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'platform_company_operations: invalid arguments' USING ERRCODE = '22023';
  END IF;

  IF NOT coalesce(public.platform_can('business.read'), false) THEN
    -- platform_read_record's own rule: a caller with no staff role writes
    -- nothing, or any company user could fill the log. The one difference is
    -- the target id, which that helper does not take.
    IF app_private.platform_staff_role_of(auth.uid()) IS NOT NULL THEN
      PERFORM app_private.audit_write(
                p_category    => 'read',
                p_action      => c_action,
                p_outcome     => 'denied',
                p_company_id  => p_company_id,
                p_target_type => 'company',
                p_target_id   => p_company_id::text,
                p_after       => '{}'::jsonb);
    END IF;
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  EXECUTE app_private.platform_uber_pull_status_list_statement() INTO v_pull
    USING p_company_id, c_days, 1, 0;
  EXECUTE app_private.platform_uber_history_list_statement() INTO v_history
    USING p_company_id, 1, 0;
  EXECUTE app_private.platform_partner_connection_list_statement() INTO v_connection
    USING p_company_id, 1, 0;

  v_audit_id := app_private.audit_write(
                  p_category    => 'read',
                  p_action      => c_action,
                  p_outcome     => 'ok',
                  p_company_id  => p_company_id,
                  p_target_type => 'company',
                  p_target_id   => p_company_id::text,
                  p_after       => jsonb_build_object(
                                     'uber_pull',  jsonb_array_length(v_pull -> 'items'),
                                     'history',    jsonb_array_length(v_history -> 'items'),
                                     'connection', jsonb_array_length(v_connection -> 'items')));
  IF v_audit_id IS NULL THEN
    RAISE EXCEPTION 'platform read model: the audit row was not written' USING ERRCODE = 'P0001';
  END IF;

  RETURN jsonb_build_object(
    'ok',         true,
    'company_id', p_company_id,
    'days',       c_days,
    'uber_pull',  v_pull -> 'items' -> 0,
    'history',    v_history -> 'items' -> 0,
    'connection', v_connection -> 'items' -> 0);
END;
$$;

COMMENT ON FUNCTION public.platform_uber_pull_status_list(integer, integer, integer) IS
  'The morning Uber pull per company holding a live Reidey credential, counts only, for business.read. '
  'One audited read per call (platform_read.uber_pull_status_list). 20261203120000.';
COMMENT ON FUNCTION public.platform_uber_history_list(integer, integer) IS
  'Every unfinished Uber history rebuild, its phase and counts, for business.read. '
  'One audited read per call (platform_read.uber_history_list). 20261203120000.';
COMMENT ON FUNCTION public.platform_partner_connection_list(integer, integer) IS
  'Every approved active company: Reidey connected or not, and its last pull, for business.read. '
  'One audited read per call (platform_read.partner_connection_list). 20261203120000.';
COMMENT ON FUNCTION public.platform_company_operations(uuid) IS
  'The three operations rows of one company, for business.read. '
  'One audited read per call (platform_read.company_operations). 20261203120000.';

-- ─── Ownership and privileges ───────────────────────────────────────────────

-- The public functions reach app_private, so they must belong to a role that
-- can (see "Ownership" in 20260916110010). All seven are new and already belong
-- to the migration role; stated so a later copy of this block cannot forget it.
ALTER FUNCTION app_private.platform_uber_pull_status_list_statement() OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.platform_uber_history_list_statement() OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.platform_partner_connection_list_statement() OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_uber_pull_status_list(integer, integer, integer) OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_uber_history_list(integer, integer) OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_partner_connection_list(integer, integer) OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_company_operations(uuid) OWNER TO CURRENT_USER;

REVOKE ALL ON FUNCTION app_private.platform_uber_pull_status_list_statement()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.platform_uber_history_list_statement()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.platform_partner_connection_list_statement()
  FROM PUBLIC, anon, authenticated, service_role;

-- anon and the service role have no auth.uid() to answer for.
REVOKE ALL ON FUNCTION public.platform_uber_pull_status_list(integer, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_uber_history_list(integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_partner_connection_list(integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_company_operations(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.platform_uber_pull_status_list(integer, integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_uber_history_list(integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_partner_connection_list(integer, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_company_operations(uuid) TO authenticated;

-- ─── Self-check ─────────────────────────────────────────────────────────────

DO $selfcheck$
DECLARE
  c_credential CONSTANT text :=
    'SELECT 1 FROM app_private.partner_credentials pc WHERE pc.company_id = c.id AND pc.partner = ''reidey'' '
    'AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL';
  c_pull_keys CONSTANT text[] := ARRAY['company_id', 'company_name', 'days_failed', 'days_with_gap',
                                       'last_success_day', 'paused', 'pending_links', 'unlinked_count'];
  c_history_keys CONSTANT text[] := ARRAY['company_id', 'company_name', 'days_incomplete', 'hand_copy_groups',
                                          'since', 'state', 'weeks_applied', 'weeks_total'];
  c_connection_keys CONSTANT text[] := ARRAY['company_id', 'company_name', 'connected', 'connected_since',
                                             'last_pull_at', 'last_pull_outcome'];
  v_wrong  text;
  v_src    text;
  v_stmt   text;
  v_page   jsonb;
  v_item   jsonb;
  v_keys   text[];
  v_plan   record;
  v_state  text;
  v_staged integer;
  v_total  integer;
  v_row    record;
BEGIN
  -- 1. Every function: SECURITY DEFINER where it should be, VOLATILE where it
  --    writes the log, a pinned search_path, an owner that can reach
  --    app_private, and exactly the stated EXECUTE grants.
  SELECT string_agg(format('%s (%s)', f.sig, f.problem), '; ') INTO v_wrong
    FROM (
      SELECT v.sig, CASE
               WHEN to_regprocedure(v.sig) IS NULL THEN 'missing'
               WHEN (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.definer
                 THEN 'SECURITY DEFINER should be ' || v.definer
               WHEN v.volatile AND (SELECT p.provolatile FROM pg_proc p WHERE p.oid = to_regprocedure(v.sig)) <> 'v'
                 THEN 'must be VOLATILE: it writes the audit log'
               WHEN NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c(setting)
                                 WHERE p.oid = to_regprocedure(v.sig) AND c.setting LIKE 'search_path=%')
                 THEN 'no pinned search_path'
               WHEN NOT EXISTS (
                      SELECT 1
                        FROM pg_proc p
                        JOIN pg_roles r ON r.oid = p.proowner
                       WHERE p.oid = to_regprocedure(v.sig)
                         AND (r.rolsuper OR r.oid = (SELECT n.nspowner FROM pg_namespace n WHERE n.nspname = 'app_private')))
                 THEN 'owner can call no app_private helper'
               WHEN has_function_privilege('anon', to_regprocedure(v.sig), 'EXECUTE')
                 THEN 'anon must not hold EXECUTE'
               WHEN has_function_privilege('authenticated', to_regprocedure(v.sig), 'EXECUTE') IS DISTINCT FROM v.authn
                 THEN 'authenticated EXECUTE should be ' || v.authn
               WHEN has_function_privilege('service_role', to_regprocedure(v.sig), 'EXECUTE')
                 THEN 'service_role must not hold EXECUTE'
             END AS problem
        FROM (VALUES
          -- signature                                                          definer volatile authn
          ('public.platform_uber_pull_status_list(integer,integer,integer)',     true,   true,    true),
          ('public.platform_uber_history_list(integer,integer)',                 true,   true,    true),
          ('public.platform_partner_connection_list(integer,integer)',           true,   true,    true),
          ('public.platform_company_operations(uuid)',                           true,   true,    true),
          ('app_private.platform_uber_pull_status_list_statement()',             false,  false,   false),
          ('app_private.platform_uber_history_list_statement()',                 false,  false,   false),
          ('app_private.platform_partner_connection_list_statement()',           false,  false,   false)
        ) AS v(sig, definer, volatile, authn)
    ) f
   WHERE f.problem IS NOT NULL;

  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION '20261203120000 self-check: %', v_wrong;
  END IF;

  -- 2. What they call and read exists.
  SELECT string_agg(v.sig, ', ') INTO v_wrong
    FROM (VALUES
      ('app_private.platform_read_record(text,text,uuid,text,jsonb)'),
      ('app_private.platform_read_limit(integer)'),
      ('app_private.platform_read_offset(integer)'),
      ('app_private.uber_history_staged_count(uuid)'),
      ('public.platform_can(text)'),
      ('public.uber_pull_daily_candidates(integer,uuid)')
    ) AS v(sig)
   WHERE to_regprocedure(v.sig) IS NULL;

  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION '20261203120000 self-check: a function the read models rely on is missing: %', v_wrong;
  END IF;

  -- 3. business.read: owner, support and read_only hold it, billing does not.
  --    The refusal a billing account gets is the point of the capability.
  IF NOT app_private.platform_role_can('owner', 'business.read')
     OR NOT app_private.platform_role_can('support', 'business.read')
     OR NOT app_private.platform_role_can('read_only', 'business.read')
     OR app_private.platform_role_can('billing', 'business.read')
  THEN
    RAISE EXCEPTION '20261203120000 self-check: business.read is not held by exactly owner, support and read_only';
  END IF;

  -- 4. Each public function asks business.read, records through
  --    platform_read_record, runs its own statement and names its action.
  --    platform_company_operations writes its row through audit_write itself,
  --    because the row names the company as its target, so it is held to
  --    platform_read_record's two rules instead: no row without a staff role,
  --    and a missing row fails the call. Its one comment says nothing these
  --    patterns match.
  FOR v_row IN
    SELECT * FROM (VALUES
      ('public.platform_uber_pull_status_list(integer,integer,integer)', 'platform_read.uber_pull_status_list',
       ARRAY['app_private.platform_uber_pull_status_list_statement()']),
      ('public.platform_uber_history_list(integer,integer)', 'platform_read.uber_history_list',
       ARRAY['app_private.platform_uber_history_list_statement()']),
      ('public.platform_partner_connection_list(integer,integer)', 'platform_read.partner_connection_list',
       ARRAY['app_private.platform_partner_connection_list_statement()']),
      ('public.platform_company_operations(uuid)', 'platform_read.company_operations',
       ARRAY['app_private.platform_uber_pull_status_list_statement()',
             'app_private.platform_uber_history_list_statement()',
             'app_private.platform_partner_connection_list_statement()'])
    ) AS t(sig, action, statements)
  LOOP
    SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = to_regprocedure(v_row.sig);
    IF v_src NOT LIKE '%public.platform_can(''business.read'')%'
       OR (v_row.sig <> 'public.platform_company_operations(uuid)'
           AND v_src NOT LIKE '%app_private.platform_read_record(%')
       OR (v_row.sig = 'public.platform_company_operations(uuid)'
           AND (v_src NOT LIKE '%app_private.platform_staff_role_of(auth.uid()) IS NOT NULL%'
                OR (length(v_src) - length(replace(v_src, 'p_target_id   => p_company_id::text', '')))
                   / length('p_target_id   => p_company_id::text') <> 2
                OR v_src NOT LIKE '%v_audit_id IS NULL%'))
       OR v_src NOT LIKE '%''' || v_row.action || '''%'
       OR EXISTS (SELECT 1 FROM unnest(v_row.statements) s WHERE v_src NOT LIKE '%' || s || '%')
    THEN
      RAISE EXCEPTION '20261203120000 self-check: % does not check, record or run what it should', v_row.sig;
    END IF;
  END LOOP;

  -- 5. No statement reads a table the panel has no business with, nor any
  --    column of the credential but the four the live test needs. The
  --    statements carry no comment either.
  FOR v_row IN
    SELECT * FROM (VALUES
      ('uber_pull_status_list', app_private.platform_uber_pull_status_list_statement()),
      ('uber_history_list', app_private.platform_uber_history_list_statement()),
      ('partner_connection_list', app_private.platform_partner_connection_list_statement())
    ) AS t(name, stmt)
  LOOP
    IF v_row.stmt ~ '\m(fahrtenbuch_trips|receipts|income|drivers|salaries|cash_transactions)\M' THEN
      RAISE EXCEPTION '20261203120000 self-check: the % statement reads a business table', v_row.name;
    END IF;
    SELECT string_agg(DISTINCT m.ref[1], ', ') INTO v_wrong
      FROM regexp_matches(v_row.stmt, '\mpc\.([a-z_]+)', 'g') AS m(ref)
     WHERE m.ref[1] NOT IN ('company_id', 'partner', 'disabled_at', 'sealed_token', 'created_at');
    IF v_wrong IS NOT NULL THEN
      RAISE EXCEPTION '20261203120000 self-check: the % statement reads the credential''s %', v_row.name, v_wrong;
    END IF;
    IF v_row.stmt ~ '\m(key_hash|external_company_id|measure_state|reported)\M' THEN
      RAISE EXCEPTION '20261203120000 self-check: the % statement reads a column no count needs', v_row.name;
    END IF;
  END LOOP;

  -- 6. "Connected" is uber_pull_daily_candidates' own credential test, word for
  --    word, in both statements that ask it. Compared with every run of white
  --    space collapsed, so indentation cannot matter and a changed word does.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src
    FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_pull_daily_candidates(integer,uuid)');
  IF strpos(v_src, c_credential) = 0
     OR strpos(regexp_replace(app_private.platform_uber_pull_status_list_statement(), '\s+', ' ', 'g'), c_credential) = 0
     OR strpos(regexp_replace(app_private.platform_partner_connection_list_statement(), '\s+', ' ', 'g'), c_credential) = 0
  THEN
    RAISE EXCEPTION '20261203120000 self-check: the live credential test is not uber_pull_daily_candidates'' own';
  END IF;

  -- 7. platform_audit_record refuses the namespace these models write, as it
  --    has since 20260916140000.
  FOR v_row IN SELECT unnest(ARRAY['platform_read.uber_pull_status_list', 'platform_read.uber_history_list',
                               'platform_read.partner_connection_list', 'platform_read.company_operations']) AS action
  LOOP
    BEGIN
      PERFORM public.platform_audit_record('read', v_row.action, 'ok');
      RAISE EXCEPTION '20261203120000 self-check: platform_audit_record accepts %', v_row.action
        USING ERRCODE = 'P0001';
    EXCEPTION WHEN invalid_parameter_value THEN
      NULL;
    END;
  END LOOP;

  -- 8. Every statement plans against the real schema and runs. Where there are
  --    rows, every item carries exactly the documented keys, compared as sets.
  v_stmt := app_private.platform_uber_pull_status_list_statement();
  EXECUTE 'EXPLAIN ' || v_stmt USING NULL::uuid, 7, 50, 0;
  EXECUTE v_stmt INTO v_page USING NULL::uuid, 7, 100, 0;
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_page -> 'items') AS t(value) LOOP
    SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(v_item) AS k;
    IF NOT (coalesce(v_keys, '{}') @> c_pull_keys AND coalesce(v_keys, '{}') <@ c_pull_keys) THEN
      RAISE EXCEPTION '20261203120000 self-check: a pull status item carries %', v_keys;
    END IF;
  END LOOP;

  v_stmt := app_private.platform_uber_history_list_statement();
  EXECUTE 'EXPLAIN ' || v_stmt USING NULL::uuid, 50, 0;
  EXECUTE v_stmt INTO v_page USING NULL::uuid, 100, 0;
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_page -> 'items') AS t(value) LOOP
    SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(v_item) AS k;
    IF NOT (coalesce(v_keys, '{}') @> c_history_keys AND coalesce(v_keys, '{}') <@ c_history_keys) THEN
      RAISE EXCEPTION '20261203120000 self-check: a history item carries %', v_keys;
    END IF;
  END LOOP;

  v_stmt := app_private.platform_partner_connection_list_statement();
  EXECUTE 'EXPLAIN ' || v_stmt USING NULL::uuid, 50, 0;
  EXECUTE v_stmt INTO v_page USING NULL::uuid, 100, 0;
  IF v_page IS NULL OR jsonb_typeof(v_page -> 'items') IS DISTINCT FROM 'array'
     OR (v_page #>> '{summary,companies}')::bigint IS DISTINCT FROM
        (SELECT count(*) FROM public.companies c WHERE c.approval_status = 'approved' AND c.status = 'active')
  THEN
    RAISE EXCEPTION '20261203120000 self-check: the connection statement does not count every approved active company';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(v_page -> 'items') AS t(value) LOOP
    SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(v_item) AS k;
    IF NOT (coalesce(v_keys, '{}') @> c_connection_keys AND coalesce(v_keys, '{}') <@ c_connection_keys) THEN
      RAISE EXCEPTION '20261203120000 self-check: a connection item carries %', v_keys;
    END IF;
  END LOOP;

  -- 9. The history state is uber_history_state's phase for every unfinished
  --    plan in this database: the same CASE over the staged count that
  --    app_private.uber_history_staged_count answers.
  FOR v_plan IN SELECT p.* FROM app_private.uber_history_plans p WHERE p.finished_at IS NULL LOOP
    v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                     ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
    v_staged := app_private.uber_history_staged_count(v_plan.company_id);
    v_state  := CASE WHEN v_plan.measured_at IS NULL THEN 'measure'
                     WHEN v_staged < v_total THEN 'stage'
                     WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
                     ELSE 'apply' END;
    EXECUTE app_private.platform_uber_history_list_statement() INTO v_page
      USING v_plan.company_id, 1, 0;
    IF (v_page #>> '{items,0,state}') IS DISTINCT FROM v_state THEN
      RAISE EXCEPTION '20261203120000 self-check: a plan reads % here and % in uber_history_state''s rule',
        v_page #>> '{items,0,state}', v_state;
    END IF;
  END LOOP;
END
$selfcheck$;
