-- Uber history rebuilt by day (owner, 30.11.2026)
--
-- The rule, in the owner's words: the DAY is the only unit of Uber income, and
-- "never delete what we cannot bring back". For each company the job MEASURES
-- the oldest day Reidey still answers, STAGES every day from there to
-- yesterday in app_private.uber_history_days (no income is written), and only
-- then APPLIES week by week, oldest first, one transaction per week. A weekly
-- (multi-day) Uber row is replaced by the day rows only when every day of its
-- span is staged, complete and unchanged since, and Reidey's data provably
-- reaches back that far. Anything else stays exactly as it is.
--
-- Deleting the Uber income of a company that already holds some needs the
-- owner's yes, recorded by root as supabase_admin through
-- app_private.uber_history_approve. A company that held none when its plan was
-- created (had_uber_rows = false) is filled with no approval: nothing exists
-- that could be lost. Deploying this migration deletes nothing.
--
-- What is NOT touched, by construction: hand-typed income (source IS NULL),
-- another company's rows, rows before the oldest measured day or after the
-- staged range, a driver with no confirmed link, a driver with hand-typed
-- income in the week (the hold-back income_uber_day_sync has), a driver-day
-- whose stored row is newer than the staged data, and a day Reidey could not
-- answer. History never creates or links a driver.
--
-- Nothing in this file may name a driver's name, e-mail or phone in its
-- answers; every report carries counts and cents only.
--
-- Comment style: this file uses line comments only. PostgreSQL block comments
-- nest, and a delimiter written inside one swallows the rest of the file.

-- --- 1. The plan and its staged days ------------------------------------------

CREATE TABLE IF NOT EXISTS app_private.uber_history_plans (
  company_id      uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Whether the company held Uber income worth protecting when the plan was
  -- made. Decided once: the morning job writes the last seven days in the same
  -- tick for a brand-new company and must not turn it into one that waits.
  had_uber_rows   boolean NOT NULL,
  -- Owned by the job (probes already made); an object, at most 64 KiB.
  measure_state   jsonb NULL,
  measured_at     timestamptz NULL,
  -- A Monday; NULL once measured means Reidey returned nothing at all.
  oldest_day      date NULL,
  stage_end       date NULL,
  approved_at     timestamptz NULL,
  approval_note   text NULL,
  -- Monday of the last week applied.
  applied_through date NULL,
  finished_at     timestamptz NULL,
  CONSTRAINT uber_history_plans_state_object CHECK (
    measure_state IS NULL
    OR (jsonb_typeof(measure_state) = 'object' AND octet_length(measure_state::text) <= 65536)),
  CONSTRAINT uber_history_plans_measured_pair CHECK ((measured_at IS NULL) = (stage_end IS NULL)),
  CONSTRAINT uber_history_plans_oldest_needs_measure CHECK (oldest_day IS NULL OR measured_at IS NOT NULL),
  CONSTRAINT uber_history_plans_oldest_monday CHECK (
    oldest_day IS NULL OR extract(isodow FROM oldest_day) = 1),
  CONSTRAINT uber_history_plans_oldest_in_range CHECK (
    oldest_day IS NULL OR coalesce(oldest_day <= stage_end, false)),
  CONSTRAINT uber_history_plans_approval_pair CHECK ((approved_at IS NULL) = (approval_note IS NULL)),
  CONSTRAINT uber_history_plans_approval_note CHECK (
    approval_note IS NULL
    OR (char_length(approval_note) BETWEEN 1 AND 200 AND approval_note = btrim(approval_note))),
  CONSTRAINT uber_history_plans_approved_needs_measure CHECK (approved_at IS NULL OR measured_at IS NOT NULL),
  CONSTRAINT uber_history_plans_applied_shape CHECK (
    applied_through IS NULL
    OR coalesce(extract(isodow FROM applied_through) = 1
                AND applied_through >= oldest_day
                AND applied_through <= stage_end, false)),
  CONSTRAINT uber_history_plans_finished_needs_measure CHECK (finished_at IS NULL OR measured_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS app_private.uber_history_days (
  company_id uuid NOT NULL REFERENCES app_private.uber_history_plans(company_id) ON DELETE CASCADE,
  day        date NOT NULL,
  rows       jsonb NOT NULL,
  reported   jsonb NOT NULL,
  unmatched  integer NOT NULL DEFAULT 0,
  pulled_at  timestamptz NOT NULL DEFAULT now(),
  -- false: Reidey refused this day twice. Counts as staged for the phase gate,
  -- but nothing on it is deleted or written and every row spanning it is kept.
  complete   boolean NOT NULL DEFAULT true,
  PRIMARY KEY (company_id, day),
  CONSTRAINT uber_history_days_rows_array CHECK (
    CASE WHEN jsonb_typeof(rows) = 'array' THEN jsonb_array_length(rows) <= 2000 ELSE false END),
  CONSTRAINT uber_history_days_reported_array CHECK (
    CASE WHEN jsonb_typeof(reported) = 'array' THEN jsonb_array_length(reported) <= 2000 ELSE false END),
  CONSTRAINT uber_history_days_unmatched CHECK (unmatched >= 0),
  CONSTRAINT uber_history_days_incomplete_empty CHECK (
    complete OR (rows = '[]'::jsonb AND reported = '[]'::jsonb))
);

REVOKE ALL ON TABLE app_private.uber_history_plans FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE app_private.uber_history_days  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE app_private.uber_history_plans IS
  'One plan per company to rebuild its Uber income by day. Reached only through the uber_history_* functions. 20261130120000.';
COMMENT ON TABLE app_private.uber_history_days IS
  'The days of a plan, staged from Reidey before anything is applied. Rows are what income_uber_day_sync would have been sent. 20261130120000.';

-- --- 2. Small helpers ----------------------------------------------------------

-- The morning of the daily pull: the Europe/Berlin date of the latest 06:00.
CREATE OR REPLACE FUNCTION app_private.uber_history_morning()
RETURNS date
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date;
END $fn$;

-- Exactly the predicate of public.uber_pull_daily_candidates, for one company.
CREATE OR REPLACE FUNCTION app_private.uber_history_eligible(p_company uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN EXISTS (
    SELECT 1
      FROM public.companies c
     WHERE c.id = p_company
       AND c.approval_status = 'approved'
       AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
       AND NOT EXISTS (
             SELECT 1 FROM public.uber_pull_schedules s
              WHERE s.company_id = c.id AND s.enabled IS NOT TRUE)
       AND EXISTS (
             SELECT 1 FROM app_private.partner_credentials pc
              WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL));
END $fn$;

-- How many days of the plan's range are staged.
CREATE OR REPLACE FUNCTION app_private.uber_history_staged_count(p_company uuid)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN (SELECT count(*)::integer
            FROM app_private.uber_history_days d
            JOIN app_private.uber_history_plans p ON p.company_id = d.company_id
           WHERE d.company_id = p_company
             AND d.day BETWEEN p.oldest_day AND p.stage_end);
END $fn$;

-- Cents per type of a list of {type, amount} objects.
CREATE OR REPLACE FUNCTION app_private.uber_history_cents(p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN (
    SELECT jsonb_build_object(
      'umsatz',    coalesce(sum(round((x->>'amount')::numeric * 100)) FILTER (WHERE x->>'type' = 'umsatz'), 0)::bigint,
      'aktionen',  coalesce(sum(round((x->>'amount')::numeric * 100)) FILTER (WHERE x->>'type' = 'aktionen'), 0)::bigint,
      'trinkgeld', coalesce(sum(round((x->>'amount')::numeric * 100)) FILTER (WHERE x->>'type' = 'trinkgeld'), 0)::bigint,
      'bargeld',   coalesce(sum(round((x->>'amount')::numeric * 100)) FILTER (WHERE x->>'type' = 'bargeld'), 0)::bigint)
      FROM jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) x);
END $fn$;

-- Adds the numbers of p_b to those of p_a, key by key, objects recursively.
-- Anything that is not a number or an object (a date, say) is left out.
CREATE OR REPLACE FUNCTION app_private.uber_history_add(p_a jsonb, p_b jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_out jsonb := coalesce(p_a, '{}'::jsonb);
  r     record;
BEGIN
  FOR r IN SELECT e.key, e.value FROM jsonb_each(coalesce(p_b, '{}'::jsonb)) e LOOP
    IF jsonb_typeof(r.value) = 'number' THEN
      v_out := v_out || jsonb_build_object(r.key,
        coalesce((v_out->>r.key)::numeric, 0) + (r.value #>> '{}')::numeric);
    ELSIF jsonb_typeof(r.value) = 'object' THEN
      v_out := v_out || jsonb_build_object(r.key,
        app_private.uber_history_add(v_out->r.key, r.value));
    END IF;
  END LOOP;
  RETURN v_out;
END $fn$;

-- --- 3. The one place the rule lives -------------------------------------------

-- One business week. Report and apply both call it, so the preview is what
-- apply does. p_write = false computes the same numbers and writes nothing.
-- It holds exactly two deletes, one for converted weekly rows and one for
-- changed day rows, each bounded by the company and the constant source.
CREATE OR REPLACE FUNCTION app_private.uber_history_week(
  p_company uuid,
  p_monday  date,
  p_write   boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_partner CONSTANT text := 'reidey';
  c_source  CONSTANT text := 'uber';
  v_plan        app_private.uber_history_plans%ROWTYPE;
  v_from        date;
  v_to          date;
  v_reach       date;
  v_multi_ids   uuid[];
  v_day_ids     uuid[];
  v_ins         jsonb;
  v_kept        jsonb;
  v_kept_days   bigint;
  v_manual      bigint;
  v_unlinked    bigint;
  v_stale       bigint;
  v_incomplete  bigint;
  v_del_items   jsonb;
  v_unlk_items  jsonb;
  v_inserted    integer := 0;
BEGIN
  IF p_company IS NULL OR p_monday IS NULL OR p_write IS NULL
     OR extract(isodow FROM p_monday) <> 1 THEN
    RAISE EXCEPTION 'a company, a Monday and a mode are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND OR v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN
    RAISE EXCEPTION 'the company has no measured plan' USING ERRCODE = '22023';
  END IF;

  v_from := greatest(p_monday, v_plan.oldest_day);
  v_to   := least(p_monday + 6, v_plan.stage_end);

  -- A day Reidey answered with drivers proves every later day is within reach.
  SELECT min(d.day) INTO v_reach
    FROM app_private.uber_history_days d
   WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0;

  WITH
  rdays AS (
    SELECT d.day, d.complete, d.pulled_at, d.reported, d.rows
      FROM app_private.uber_history_days d
     WHERE d.company_id = p_company AND d.day BETWEEN v_from AND v_to
  ),
  rep AS (
    SELECT d.day, k #>> '{}' AS key
      FROM rdays d CROSS JOIN LATERAL jsonb_array_elements(d.reported) k
     WHERE d.complete
  ),
  inc AS (
    SELECT d.day, e->>'external_driver_id' AS key, e->>'type' AS type,
           (e->>'amount')::numeric(12,2) AS amount,
           CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END AS trip_count,
           (e->>'week')::integer AS week, e->>'description' AS description
      FROM rdays d CROSS JOIN LATERAL jsonb_array_elements(d.rows) e
     WHERE d.complete
  ),
  sday AS (
    SELECT i.id, i.source_driver_key AS key, i.source_period_start AS day,
           i.type, i.amount, i.trip_count
      FROM public.income i
     WHERE i.company_id = p_company AND i.source = c_source
       AND i.source_period_start = i.source_period_end
       AND i.source_period_start BETWEEN v_from AND v_to
  ),
  smulti AS (
    SELECT i.id, i.source_driver_key AS key, i.source_period_start AS s,
           i.source_period_end AS e, i.type, i.amount
      FROM public.income i
     WHERE i.company_id = p_company AND i.source = c_source
       AND i.source_period_start <> i.source_period_end
       AND i.source_period_start <= p_monday + 6 AND i.source_period_end >= p_monday
  ),
  keys AS (
    SELECT r.key FROM rep r
    UNION SELECT s.key FROM sday s
    UNION SELECT m.key FROM smulti m
  ),
  kd AS (
    SELECT k.key, d.name, d.id IS NOT NULL AS linked,
           (d.id IS NOT NULL AND EXISTS (
              SELECT 1 FROM public.income h
               WHERE h.company_id = p_company AND h.source IS NULL
                 AND lower(btrim(h.driver_name)) = lower(btrim(d.name))
                 AND h.date BETWEEN p_monday AND p_monday + 6)) AS held
      FROM keys k
      LEFT JOIN public.partner_driver_links l
        ON l.company_id = p_company AND l.partner = c_partner
       AND l.external_driver_id = k.key AND l.status = 'linked'
      LEFT JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = p_company
  ),
  act AS (
    SELECT kd.key, kd.name FROM kd WHERE kd.linked AND NOT kd.held
  ),
  fresh AS (
    SELECT a.key, d.day
      FROM act a CROSS JOIN rdays d
     WHERE d.complete AND NOT EXISTS (
             SELECT 1 FROM public.income i
              WHERE i.company_id = p_company AND i.source = c_source
                AND i.source_driver_key = a.key
                AND i.source_period_start <= d.day AND i.source_period_end >= d.day
                AND i.created_at > d.pulled_at)
  ),
  mdec AS (
    SELECT m.id, m.key, m.s, m.e, m.type, m.amount,
           CASE
             WHEN NOT kd.linked THEN 'not_linked'
             WHEN kd.held THEN 'manual_rows'
             WHEN m.e - m.s > 6 THEN 'span_not_staged'
             WHEN EXISTS (SELECT 1 FROM generate_series(0, m.e - m.s) n
                           WHERE NOT EXISTS (SELECT 1 FROM fresh f WHERE f.key = m.key AND f.day = m.s + n))
               THEN 'span_not_staged'
             WHEN v_reach IS NULL OR m.s < v_reach THEN 'before_reachable'
             WHEN NOT EXISTS (SELECT 1 FROM rep r WHERE r.key = m.key AND r.day BETWEEN m.s AND m.e)
               THEN 'not_reported'
           END AS kept
      FROM smulti m JOIN kd ON kd.key = m.key
  ),
  kept_cov AS (
    SELECT DISTINCT m.key, w.day FROM mdec m JOIN rdays w ON w.day BETWEEN m.s AND m.e WHERE m.kept IS NOT NULL
  ),
  conv_cov AS (
    SELECT DISTINCT m.key, w.day FROM mdec m JOIN rdays w ON w.day BETWEEN m.s AND m.e WHERE m.kept IS NULL
  ),
  pairs AS (
    SELECT f.key, f.day,
           EXISTS (SELECT 1 FROM rep r WHERE r.key = f.key AND r.day = f.day) AS reported,
           EXISTS (SELECT 1 FROM conv_cov c WHERE c.key = f.key AND c.day = f.day) AS conv
      FROM fresh f
     WHERE NOT EXISTS (SELECT 1 FROM kept_cov c WHERE c.key = f.key AND c.day = f.day)
  ),
  chg AS (
    SELECT p.key, p.day FROM pairs p
     WHERE p.reported AND (
           p.conv
        OR EXISTS (SELECT s.type, s.amount, s.trip_count FROM sday s WHERE s.key = p.key AND s.day = p.day
                   EXCEPT
                   SELECT n.type, n.amount, n.trip_count FROM inc n WHERE n.key = p.key AND n.day = p.day)
        OR EXISTS (SELECT n.type, n.amount, n.trip_count FROM inc n WHERE n.key = p.key AND n.day = p.day
                   EXCEPT
                   SELECT s.type, s.amount, s.trip_count FROM sday s WHERE s.key = p.key AND s.day = p.day))
  ),
  stale AS (
    SELECT a.key, d.day
      FROM act a CROSS JOIN rdays d
     WHERE d.complete
       AND NOT EXISTS (SELECT 1 FROM fresh f WHERE f.key = a.key AND f.day = d.day)
       AND (EXISTS (SELECT 1 FROM rep r WHERE r.key = a.key AND r.day = d.day)
            OR EXISTS (SELECT 1 FROM sday s WHERE s.key = a.key AND s.day = d.day))
  )
  SELECT
    (SELECT coalesce(array_agg(m.id), ARRAY[]::uuid[]) FROM mdec m WHERE m.kept IS NULL),
    (SELECT coalesce(array_agg(s.id), ARRAY[]::uuid[])
       FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day),
    (SELECT coalesce(jsonb_agg(jsonb_build_object(
              'key', n.key, 'name', a.name, 'day', n.day, 'type', n.type, 'amount', n.amount,
              'trip_count', n.trip_count, 'week', n.week, 'description', n.description)), '[]'::jsonb)
       FROM inc n JOIN chg c ON c.key = n.key AND c.day = n.day JOIN act a ON a.key = n.key),
    (SELECT jsonb_build_object(
              'span_not_staged',  count(*) FILTER (WHERE m.kept = 'span_not_staged'),
              'before_reachable', count(*) FILTER (WHERE m.kept = 'before_reachable'),
              'not_reported',     count(*) FILTER (WHERE m.kept = 'not_reported'),
              'manual_rows',      count(*) FILTER (WHERE m.kept = 'manual_rows'),
              'not_linked',       count(*) FILTER (WHERE m.kept = 'not_linked'))
       FROM mdec m),
    (SELECT count(*) FROM sday s JOIN pairs p ON p.key = s.key AND p.day = s.day WHERE NOT p.reported),
    (SELECT count(*) FROM kd WHERE kd.linked AND kd.held),
    (SELECT count(*) FROM kd WHERE NOT kd.linked),
    (SELECT count(*) FROM stale),
    (SELECT count(*) FROM rdays d WHERE NOT d.complete),
    (SELECT coalesce(jsonb_agg(x.item), '[]'::jsonb) FROM (
        SELECT jsonb_build_object('type', m.type, 'amount', m.amount) AS item FROM mdec m WHERE m.kept IS NULL
        UNION ALL
        SELECT jsonb_build_object('type', s.type, 'amount', s.amount)
          FROM sday s JOIN chg c ON c.key = s.key AND c.day = s.day) x),
    (SELECT coalesce(jsonb_agg(jsonb_build_object('type', n.type, 'amount', n.amount)), '[]'::jsonb)
       FROM inc n JOIN kd ON kd.key = n.key WHERE NOT kd.linked)
  INTO v_multi_ids, v_day_ids, v_ins, v_kept, v_kept_days, v_manual, v_unlinked, v_stale,
       v_incomplete, v_del_items, v_unlk_items;

  IF p_write THEN
    BEGIN
      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start <> i.source_period_end
         AND i.id = ANY (v_multi_ids);

      DELETE FROM public.income i
       WHERE i.company_id = p_company AND i.source = c_source
         AND i.source_period_start = i.source_period_end
         AND i.id = ANY (v_day_ids);

      INSERT INTO public.income
             (description, amount, type, driver_name, date, week, trip_count, company_id,
              source, source_period_start, source_period_end, source_driver_key)
      SELECT x->>'description', (x->>'amount')::numeric(12,2), x->>'type',
             x->>'name',   -- OUR drivers row's name, as income_uber_day_sync writes it
             (x->>'day')::date, (x->>'week')::integer,
             CASE WHEN jsonb_typeof(x->'trip_count') = 'number' THEN (x->>'trip_count')::integer END,
             p_company, c_source, (x->>'day')::date, (x->>'day')::date, x->>'key'
        FROM jsonb_array_elements(v_ins) x;
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
    EXCEPTION
      WHEN unique_violation THEN
        RAISE EXCEPTION 'a day of this week was already imported' USING ERRCODE = '23505', HINT = 'already_imported';
    END;
  ELSE
    v_inserted := jsonb_array_length(v_ins);
  END IF;

  RETURN jsonb_build_object(
    'monday', p_monday,
    'rows_deleted', cardinality(v_multi_ids) + cardinality(v_day_ids),
    'rows_inserted', v_inserted,
    'multi_day_converted', cardinality(v_multi_ids),
    'multi_day_kept', v_kept,
    'day_rows_kept_not_reported', v_kept_days,
    'driver_weeks_manual_held', v_manual,
    'driver_weeks_not_linked', v_unlinked,
    'driver_days_skipped_fresher', v_stale,
    'days_incomplete', v_incomplete,
    'cents_deleted', app_private.uber_history_cents(v_del_items),
    'cents_inserted', app_private.uber_history_cents(
      (SELECT coalesce(jsonb_agg(jsonb_build_object('type', x->>'type', 'amount', x->>'amount')), '[]'::jsonb)
         FROM jsonb_array_elements(v_ins) x)),
    'cents_not_linked', app_private.uber_history_cents(v_unlk_items));
END $fn$;

-- --- 4. Root's two levers ------------------------------------------------------

-- The owner's yes to deleting an existing company's Uber income. Root only.
CREATE OR REPLACE FUNCTION app_private.uber_history_approve(p_company uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
  v_note text := btrim(p_note);
BEGIN
  IF p_company IS NULL OR v_note IS NULL OR char_length(v_note) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a company and a note of 1 to 200 characters are required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'finished'); END IF;
  IF v_plan.approved_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_approved'); END IF;
  IF app_private.uber_history_staged_count(p_company)
     < coalesce(v_plan.stage_end - v_plan.oldest_day + 1, 0) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_staged');
  END IF;

  UPDATE app_private.uber_history_plans p
     SET approved_at = now(), approval_note = v_note
   WHERE p.company_id = p_company;
  RETURN jsonb_build_object('ok', true);
END $fn$;

-- Throws a plan away so it can be measured again. An approved plan stays.
CREATE OR REPLACE FUNCTION app_private.uber_history_restart(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.approved_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'approved'); END IF;

  DELETE FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  RETURN jsonb_build_object('ok', true);
END $fn$;

-- --- 5. The job's functions (service role) --------------------------------------

CREATE OR REPLACE FUNCTION public.uber_history_state(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_morning date := app_private.uber_history_morning();
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_total   integer;
  v_staged  integer;
  v_phase   text;
  v_next    jsonb := '[]'::jsonb;
  v_apply   date;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;
  IF NOT app_private.uber_history_eligible(p_company) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_not_eligible');
  END IF;

  INSERT INTO app_private.uber_history_plans (company_id, had_uber_rows)
  SELECT p_company, EXISTS (
           SELECT 1 FROM public.income i
            WHERE i.company_id = p_company AND i.source = 'uber'
              AND (i.source_period_start IS DISTINCT FROM i.source_period_end
                   OR coalesce(i.source_period_start, i.date) < v_morning - 7))
  ON CONFLICT (company_id) DO NOTHING;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                   ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
  v_staged := app_private.uber_history_staged_count(p_company);

  v_phase := CASE
    WHEN v_plan.finished_at IS NOT NULL THEN 'done'
    WHEN v_plan.measured_at IS NULL THEN 'measure'
    WHEN v_staged < v_total THEN 'stage'
    WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
    ELSE 'apply' END;

  IF v_phase = 'stage' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(g.d) ORDER BY g.d), '[]'::jsonb) INTO v_next
      FROM (SELECT (v_plan.oldest_day + n)::date AS d
              FROM generate_series(0, v_plan.stage_end - v_plan.oldest_day) n
             WHERE NOT EXISTS (SELECT 1 FROM app_private.uber_history_days x
                                WHERE x.company_id = p_company AND x.day = v_plan.oldest_day + n)
             ORDER BY 1 LIMIT 30) g;
  END IF;
  v_apply := CASE WHEN v_plan.finished_at IS NULL AND v_plan.measured_at IS NOT NULL
                  THEN coalesce(v_plan.applied_through + 7, v_plan.oldest_day) END;

  RETURN jsonb_build_object(
    'ok', true,
    'company_id', p_company,
    'phase', v_phase,
    'had_uber_rows', v_plan.had_uber_rows,
    'approved', v_plan.approved_at IS NOT NULL,
    'measure_state', v_plan.measure_state,
    'stage_end_now', v_morning - 1,
    'oldest_stored_monday', (SELECT date_trunc('week', min(i.source_period_start)::timestamp)::date
                               FROM public.income i
                              WHERE i.company_id = p_company AND i.source = 'uber'),
    'oldest_day', v_plan.oldest_day,
    'stage_end', v_plan.stage_end,
    'days_total', v_total,
    'days_staged', v_staged,
    'next_stage_days', v_next,
    'next_apply_monday', v_apply,
    'finished', v_plan.finished_at IS NOT NULL);
END $fn$;

CREATE OR REPLACE FUNCTION public.uber_history_measure_save(
  p_company       uuid,
  p_state         jsonb,
  p_done          boolean,
  p_oldest_monday date
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_end     date := app_private.uber_history_morning() - 1;
  v_finish  boolean;
BEGIN
  IF p_company IS NULL OR p_done IS NULL OR p_state IS NULL OR jsonb_typeof(p_state) <> 'object' THEN
    RAISE EXCEPTION 'a company, a state object and a done flag are required' USING ERRCODE = '22023';
  END IF;
  IF octet_length(p_state::text) > 65536 THEN
    RAISE EXCEPTION 'the measure state is too large' USING ERRCODE = '22023';
  END IF;
  IF p_done AND p_oldest_monday IS NOT NULL
     AND (extract(isodow FROM p_oldest_monday) <> 1 OR p_oldest_monday > v_end) THEN
    RAISE EXCEPTION 'the oldest day must be a Monday no later than yesterday' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_measured'); END IF;

  v_finish := p_done AND p_oldest_monday IS NULL;
  UPDATE app_private.uber_history_plans p
     SET measure_state = p_state,
         measured_at   = CASE WHEN p_done THEN now() END,
         oldest_day    = CASE WHEN p_done THEN p_oldest_monday END,
         stage_end     = CASE WHEN p_done THEN v_end END,
         finished_at   = CASE WHEN v_finish THEN now() END
   WHERE p.company_id = p_company;

  RETURN jsonb_build_object('ok', true, 'measured', p_done, 'finished', v_finish);
END $fn$;

CREATE OR REPLACE FUNCTION public.uber_history_day_stage(
  p_company   uuid,
  p_day       date,
  p_rows      jsonb,
  p_reported  jsonb,
  p_unmatched integer,
  p_complete  boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
BEGIN
  IF p_company IS NULL OR p_day IS NULL OR p_complete IS NULL
     OR p_unmatched IS NULL OR p_unmatched < 0 OR p_unmatched > 100000
     OR p_rows IS NULL OR p_reported IS NULL
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_reported) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid day' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) > 2000 OR jsonb_array_length(p_reported) > 2000 THEN
    RAISE EXCEPTION 'too many rows' USING ERRCODE = '22023';
  END IF;
  IF NOT p_complete AND (jsonb_array_length(p_rows) > 0 OR jsonb_array_length(p_reported) > 0) THEN
    RAISE EXCEPTION 'an incomplete day carries no rows' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_reported) k
     WHERE jsonb_typeof(k) <> 'string' OR NOT coalesce((k #>> '{}') ~ '^[0-9]{1,18}$', false)
  ) OR (SELECT count(DISTINCT k) FROM jsonb_array_elements(p_reported) k) <> jsonb_array_length(p_reported) THEN
    RAISE EXCEPTION 'a reported driver is malformed' USING ERRCODE = '22023';
  END IF;

  -- The row shape of income_uber_day_sync, the amount clause included, read
  -- NULL-proof: a missing field is a malformed row, never a passing one.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT coalesce((
       jsonb_typeof(e) = 'object'
       AND e->>'external_driver_id' ~ '^[0-9]{1,18}$'
       AND e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld', 'bargeld')
       AND jsonb_typeof(e->'amount') = 'string'
       AND (e->>'amount' ~ '^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$'
            OR (e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld')
                AND e->>'amount' ~ '^-(0\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\.[0-9]{1,2})?)$'))
       AND e->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'week' ~ '^[1-5]$'
       AND length(coalesce(e->>'description', '')) BETWEEN 1 AND 200
       AND (e->'trip_count' IS NULL OR jsonb_typeof(e->'trip_count') = 'null'
            OR e->>'trip_count' ~ '^[0-9]{1,9}$')), false)
  ) THEN
    RAISE EXCEPTION 'a row is malformed' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT (p_reported @> jsonb_build_array(e->>'external_driver_id'))
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     GROUP BY e->>'external_driver_id', e->>'type' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'rows and reported drivers disagree' USING ERRCODE = '22023';
  END IF;

  BEGIN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE (e->>'period_start')::date IS DISTINCT FROM p_day
          OR (e->>'period_end')::date   IS DISTINCT FROM p_day
          OR (e->>'date')::date         IS DISTINCT FROM p_day
    ) THEN
      RAISE EXCEPTION 'a row is not the staged day' USING ERRCODE = '22023';
    END IF;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'a date is not a date' USING ERRCODE = '22023';
  END;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'finished'); END IF;
  IF v_plan.oldest_day IS NULL OR p_day < v_plan.oldest_day OR p_day > v_plan.stage_end THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'out_of_range');
  END IF;
  IF v_plan.applied_through IS NOT NULL AND p_day <= v_plan.applied_through + 6 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_applied');
  END IF;

  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, unmatched, pulled_at, complete)
  VALUES (p_company, p_day, p_rows, p_reported, p_unmatched, now(), p_complete)
  ON CONFLICT (company_id, day) DO UPDATE
     SET rows = EXCLUDED.rows, reported = EXCLUDED.reported, unmatched = EXCLUDED.unmatched,
         pulled_at = EXCLUDED.pulled_at, complete = EXCLUDED.complete;

  RETURN jsonb_build_object(
    'ok', true, 'day', p_day,
    'days_staged', app_private.uber_history_staged_count(p_company),
    'days_total', v_plan.stage_end - v_plan.oldest_day + 1);
END $fn$;

CREATE OR REPLACE FUNCTION public.uber_history_apply_week(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan   app_private.uber_history_plans%ROWTYPE;
  v_monday date;
  v_week   jsonb;
  v_last   boolean;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  -- The key every income writer of the company takes (the button's import, the
  -- morning sync), so none of them interleaves with a week being rebuilt.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || p_company::text, 0));

  -- Read AFTER the lock: two runs can never apply the same week twice.
  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL OR v_plan.oldest_day IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'finished');
  END IF;
  IF app_private.uber_history_staged_count(p_company) < v_plan.stage_end - v_plan.oldest_day + 1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_staged');
  END IF;
  IF v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_approved');
  END IF;
  IF NOT app_private.uber_history_eligible(p_company) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_not_eligible');
  END IF;

  v_monday := coalesce(v_plan.applied_through + 7, v_plan.oldest_day);
  v_week   := app_private.uber_history_week(p_company, v_monday, true);
  v_last   := v_monday + 6 >= v_plan.stage_end;

  UPDATE app_private.uber_history_plans p
     SET applied_through = v_monday,
         finished_at     = CASE WHEN v_last THEN now() END
   WHERE p.company_id = p_company;

  RETURN jsonb_build_object('ok', true, 'monday', v_monday, 'finished', v_last, 'week', v_week);
END $fn$;

-- Writes nothing and creates nothing. Counts and cents only: no name, no
-- driver id, no driver key.
CREATE OR REPLACE FUNCTION public.uber_history_report(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_total   integer;
  v_staged  integer;
  v_phase   text;
  v_lo      date;
  v_hi      date;
  v_monday  date;
  v_week    jsonb;
  v_weeks   jsonb := '[]'::jsonb;
  v_sum     jsonb := NULL;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'planned', false); END IF;

  v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                   ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
  v_staged := app_private.uber_history_staged_count(p_company);
  v_phase  := CASE
    WHEN v_plan.finished_at IS NOT NULL THEN 'done'
    WHEN v_plan.measured_at IS NULL THEN 'measure'
    WHEN v_staged < v_total THEN 'stage'
    WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
    ELSE 'apply' END;

  IF v_plan.measured_at IS NOT NULL AND v_plan.finished_at IS NULL
     AND v_plan.oldest_day IS NOT NULL AND v_staged >= v_total THEN
    v_monday := coalesce(v_plan.applied_through + 7, v_plan.oldest_day);
    WHILE v_monday <= v_plan.stage_end LOOP
      v_week  := app_private.uber_history_week(p_company, v_monday, false);
      v_weeks := v_weeks || jsonb_build_array(v_week);
      v_sum   := app_private.uber_history_add(v_sum, v_week);
      v_monday := v_monday + 7;
    END LOOP;
  END IF;

  -- Rows are sorted by where their first day lies. With no measured range
  -- everything counts as before it: nothing of it will be touched.
  v_lo := coalesce(v_plan.oldest_day, 'infinity'::date);
  v_hi := coalesce(v_plan.stage_end, '-infinity'::date);

  RETURN jsonb_build_object(
    'ok', true, 'planned', true,
    'phase', v_phase,
    'had_uber_rows', v_plan.had_uber_rows,
    'approved', v_plan.approved_at IS NOT NULL,
    'approved_at', v_plan.approved_at,
    'measured_at', v_plan.measured_at,
    'oldest_day', v_plan.oldest_day,
    'stage_end', v_plan.stage_end,
    'reachable_from', (SELECT min(d.day) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_total', v_total,
    'days_staged', v_staged,
    'days_with_data', (SELECT count(*) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_incomplete', (SELECT count(*) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company AND NOT d.complete),
    'unmatched_total', (SELECT coalesce(sum(d.unmatched), 0) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company),
    'stored', (SELECT jsonb_build_object(
        'before_oldest', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start < v_lo),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start < v_lo)),
        'in_range', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi)),
        'after_stage_end', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start > v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start > v_hi)))
        FROM public.income i WHERE i.company_id = p_company AND i.source = 'uber'),
    'hand_typed_in_range', (SELECT count(*) FROM public.income h
                             WHERE h.company_id = p_company AND h.source IS NULL
                               AND h.date BETWEEN v_lo AND v_hi),
    'preview', v_sum,
    'weeks', v_weeks);
END $fn$;

-- --- 6. Who may call what ------------------------------------------------------

-- Supabase grants EXECUTE on a new function to anon as well, so PUBLIC alone is
-- not enough. The public five are the job's, the app_private ones are nobody's:
-- root calls approve and restart as supabase_admin, which owns them.
DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_state(uuid)',
    'public.uber_history_measure_save(uuid, jsonb, boolean, date)',
    'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
    'public.uber_history_apply_week(uuid)',
    'public.uber_history_report(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;

  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_morning()',
    'app_private.uber_history_eligible(uuid)',
    'app_private.uber_history_staged_count(uuid)',
    'app_private.uber_history_cents(jsonb)',
    'app_private.uber_history_add(jsonb, jsonb)',
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_approve(uuid, text)',
    'app_private.uber_history_restart(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

COMMENT ON FUNCTION public.uber_history_state(uuid) IS
  'Where a company is in rebuilding its Uber income by day; creates the plan on first call. service_role only. 20261130120000.';
COMMENT ON FUNCTION public.uber_history_measure_save(uuid, jsonb, boolean, date) IS
  'Saves the measuring probes; with p_done fixes the oldest day. service_role only. 20261130120000.';
COMMENT ON FUNCTION public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean) IS
  'Stores one day Reidey answered, exactly as the morning writer would be sent it. Writes no income. service_role only. 20261130120000.';
COMMENT ON FUNCTION public.uber_history_apply_week(uuid) IS
  'Rebuilds the next week by day, in one transaction. Needs the owner''s approval for a company that already holds Uber rows. service_role only. 20261130120000.';
COMMENT ON FUNCTION public.uber_history_report(uuid) IS
  'Counts and cents of what applying would do. Writes nothing. service_role only. 20261130120000.';

-- --- 7. Self-check: a release that loses a wall does not ship ------------------

DO $check$
DECLARE
  v_sig   text;
  v_src   text;
  v_stmt  text;
  v_n     integer;
  v_probe text;
BEGIN
  -- 1. The five public functions: definer, pinned path, service role only.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_state(uuid)',
    'public.uber_history_measure_save(uuid, jsonb, boolean, date)',
    'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
    'public.uber_history_apply_week(uuid)',
    'public.uber_history_report(uuid)'
  ] LOOP
    IF to_regprocedure(v_sig) IS NULL
       OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig))
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                        AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'uber history self-check 1: % must be a service-role-only definer with a pinned path', v_sig;
    END IF;
  END LOOP;

  -- 2. The app_private functions: definer, pinned path, no EXECUTE for any API role.
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_morning()',
    'app_private.uber_history_eligible(uuid)',
    'app_private.uber_history_staged_count(uuid)',
    'app_private.uber_history_cents(jsonb)',
    'app_private.uber_history_add(jsonb, jsonb)',
    'app_private.uber_history_week(uuid, date, boolean)',
    'app_private.uber_history_approve(uuid, text)',
    'app_private.uber_history_restart(uuid)'
  ] LOOP
    IF to_regprocedure(v_sig) IS NULL
       OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig))
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                        AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'uber history self-check 2: % must be a definer with a pinned path and no API grant', v_sig;
    END IF;
  END LOOP;

  -- 3. The two tables are reachable by no API role.
  FOREACH v_sig IN ARRAY ARRAY['app_private.uber_history_plans', 'app_private.uber_history_days'] LOOP
    IF has_table_privilege('anon', v_sig, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('authenticated', v_sig, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('service_role', v_sig, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'uber history self-check 3: % is reachable by an API role', v_sig;
    END IF;
  END LOOP;

  -- 4. The week holds exactly two deletes, each bounded by the company and the
  --    constant source, with no OR, no COALESCE and no IS NULL inside.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure;
  SELECT count(*) INTO v_n FROM regexp_matches(v_src, 'DELETE FROM', 'g');
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'uber history self-check 4: the week must hold exactly two deletes, found %', v_n;
  END IF;
  IF strpos(v_src, 'c_source CONSTANT text := ''uber''') = 0 THEN
    RAISE EXCEPTION 'uber history self-check 4b: the source is no longer a constant';
  END IF;
  FOR v_stmt IN SELECT m[1] FROM regexp_matches(v_src, '(DELETE FROM public\.income[^;]*;)', 'g') m LOOP
    IF strpos(v_stmt, 'i.company_id = p_company') = 0 OR strpos(v_stmt, 'i.source = c_source') = 0
       OR v_stmt ~* '(\sOR\s|COALESCE|IS NULL|IS DISTINCT)' THEN
      RAISE EXCEPTION 'uber history self-check 4c: a delete is not bounded by company and source: %', v_stmt;
    END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM regexp_matches(v_src, 'DELETE FROM public\.income', 'g');
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'uber history self-check 4d: both deletes must name public.income, found %', v_n;
  END IF;

  -- 5. No other uber_history function deletes income, and none truncates anything.
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE p.proname LIKE 'uber\_history\_%' AND n.nspname IN ('public', 'app_private')
       AND p.oid <> 'app_private.uber_history_week(uuid, date, boolean)'::regprocedure
       AND (p.prosrc ~* 'delete\s+from\s+(public\.)?income\M' OR p.prosrc ~* '\mtruncate\M')
  ) THEN
    RAISE EXCEPTION 'uber history self-check 5: a function other than the week deletes income';
  END IF;

  -- 6. The advisory key is the button's and the morning writer's.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'public.uber_history_apply_week(uuid)'::regprocedure;
  IF strpos(v_src, 'hashtextextended(''income_import_uber:'' || p_company::text, 0)') = 0
     OR strpos(v_src, 'FOR UPDATE') = 0
     OR strpos(v_src, 'pg_advisory_xact_lock') > strpos(v_src, 'FOR UPDATE') THEN
    RAISE EXCEPTION 'uber history self-check 6: apply must lock the company, then read the plan FOR UPDATE';
  END IF;

  -- 7. The CHECKs refuse what they must, probed on copies so no company row is
  --    needed. A CHECK passes on NULL, which is why each is probed and not read.
  CREATE TEMP TABLE _uh_plan_probe (LIKE app_private.uber_history_plans INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  CREATE TEMP TABLE _uh_day_probe  (LIKE app_private.uber_history_days  INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  BEGIN
    INSERT INTO _uh_plan_probe (company_id, had_uber_rows, measured_at, stage_end, oldest_day,
                                approved_at, approval_note, applied_through)
    VALUES (gen_random_uuid(), true, now(), current_date - 1, date_trunc('week', current_date - 30)::date,
            now(), 'ok', date_trunc('week', current_date - 30)::date);
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber history self-check 7: a well-formed plan is refused';
  END;
  FOREACH v_probe IN ARRAY ARRAY[
    -- a note with no approval, and an approval with no note
    $p$(gen_random_uuid(), true, NULL, NULL, NULL, NULL, 'x', NULL, NULL)$p$,
    $p$(gen_random_uuid(), true, now(), current_date - 1, NULL, now(), NULL, NULL, NULL)$p$,
    -- an empty note, and a note with outer spaces
    $p$(gen_random_uuid(), true, now(), current_date - 1, NULL, now(), '', NULL, NULL)$p$,
    $p$(gen_random_uuid(), true, now(), current_date - 1, NULL, now(), ' x', NULL, NULL)$p$,
    -- measured without an end, an end without a measurement
    $p$(gen_random_uuid(), true, now(), NULL, NULL, NULL, NULL, NULL, NULL)$p$,
    $p$(gen_random_uuid(), true, NULL, current_date - 1, NULL, NULL, NULL, NULL, NULL)$p$,
    -- a day that is not a Monday, and one after the end
    $p$(gen_random_uuid(), true, now(), current_date - 1, date_trunc('week', current_date - 30)::date + 1, NULL, NULL, NULL, NULL)$p$,
    $p$(gen_random_uuid(), true, now(), current_date - 40, date_trunc('week', current_date)::date, NULL, NULL, NULL, NULL)$p$,
    -- applied with no oldest day
    $p$(gen_random_uuid(), true, now(), current_date - 1, NULL, NULL, NULL, date_trunc('week', current_date - 30)::date, NULL)$p$,
    -- finished with no measurement, approved with no measurement
    $p$(gen_random_uuid(), true, NULL, NULL, NULL, NULL, NULL, NULL, now())$p$,
    $p$(gen_random_uuid(), true, NULL, NULL, NULL, now(), 'x', NULL, NULL)$p$
  ] LOOP
    BEGIN
      EXECUTE 'INSERT INTO _uh_plan_probe (company_id, had_uber_rows, measured_at, stage_end, oldest_day, approved_at, approval_note, applied_through, finished_at) VALUES ' || v_probe;
      RAISE EXCEPTION 'uber history self-check 7b: a plan was stored that must be refused: %', v_probe;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  BEGIN
    INSERT INTO _uh_plan_probe (company_id, had_uber_rows, measure_state) VALUES (gen_random_uuid(), true, '[]'::jsonb);
    RAISE EXCEPTION 'uber history self-check 7c: a measure state that is not an object was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO _uh_day_probe (company_id, day, rows, reported) VALUES (gen_random_uuid(), current_date, '[]', '["1"]');
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber history self-check 7d: a well-formed day is refused';
  END;
  FOREACH v_probe IN ARRAY ARRAY[
    $p$(gen_random_uuid(), current_date, '{}'::jsonb, '[]'::jsonb, 0, true)$p$,
    $p$(gen_random_uuid(), current_date, '[]'::jsonb, '"x"'::jsonb, 0, true)$p$,
    $p$(gen_random_uuid(), current_date, '[]'::jsonb, '[]'::jsonb, -1, true)$p$,
    $p$(gen_random_uuid(), current_date, '[{}]'::jsonb, '[]'::jsonb, 0, false)$p$,
    $p$(gen_random_uuid(), current_date, '[]'::jsonb, '["1"]'::jsonb, 0, false)$p$
  ] LOOP
    BEGIN
      EXECUTE 'INSERT INTO _uh_day_probe (company_id, day, rows, reported, unmatched, complete) VALUES ' || v_probe;
      RAISE EXCEPTION 'uber history self-check 7e: a day was stored that must be refused: %', v_probe;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  DROP TABLE _uh_plan_probe;
  DROP TABLE _uh_day_probe;

  RAISE NOTICE 'uber history by day self-check: passed';
END
$check$;
