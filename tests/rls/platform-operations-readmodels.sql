/*
  The operations read models (20261203120000, panel phase 2): the morning Uber
  pull, the Uber history rebuild and the Reidey connection across companies,
  and the same three rows for one company.

  Runs after assertions.sql and the matrix, against the same throwaway database,
  as supabase_admin. Every check raises on failure; a silent run is a pass. The
  whole file is one transaction rolled back at the end.

  The functions follow 20260916140000's shape (plan 3.D) and ask business.read —
  owner, support and read_only; billing does not hold it. What is covered, in
  order:

    1. shape       SECURITY DEFINER, VOLATILE, a pinned search_path, EXECUTE for
                   authenticated only; the statements are executable by nobody
    2. role × fn   the capability decides; a refusal is a return value
    3. audit       exactly one `read` row per call, the per-company one naming
                   the company as its target; a refusal by a staff role leaves a
                   `denied` row, a caller without one leaves nothing
    4. arguments   22023 outside the bounds, before anything else
    5. columns     every item's keys, key by key, with mutation controls; no
                   name of a person, no credential, no partner id in any answer
    6. figures     the counts against seeded runs, links, plans, days, weeks and
                   archive rows; the history phase against uber_history_state's
                   own rule; the live credential test against the candidates'
    7. paging      a page of one, in the documented order
    8. per company the variant answers exactly the three list rows of one company
    9. the plans   no statement reads fahrtenbuch_trips, receipts, income or
                   drivers, and the runs table is read at most twice

  Principals (4c… ids, this file's own):

    4c..01 om-owner      owner
    4c..02 om-support    support
    4c..03 om-billing    billing     — no business.read
    4c..04 om-readonly   read_only
    4c..05 om-disabled   support, disabled
    4c..06 om-member     an editor in company A, no staff row

  Companies (c2… ids, invented names):

    c2..01 Test Ops Eins   connected, paused, failed and gap days, unlinked
                           earners, pending links; history: stage
    c2..02 Test Ops Zwei   connected, a clean morning; history: wait_approval
    c2..03 Test Ops Drei   a live credential with no seal and a sealed one that
                           is disabled: not connected; history: measure
    c2..04 Test Ops Vier   no credential; history: finished
    c2..05 Test Ops Fünf   connected but pending approval; history: apply, with
                           an applied week, an incomplete day and hand copies
*/

\set ON_ERROR_STOP on

BEGIN;

-- ─── GoTrue stubs (as in platform-readmodels.sql) ───────────────────────────

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sign_in_at    timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();

-- ─── helpers (platform-readmodels.sql's, under this file's prefix) ──────────

CREATE OR REPLACE FUNCTION _om_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- NULL is a failure: a check that could not be evaluated proved nothing.
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_desc;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _om_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE NONE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

/** A user id (authenticated, a password session unless p_amr says otherwise), NULL (anon), or the service role. */
CREATE OR REPLACE FUNCTION _om_become(p_user uuid, p_service boolean DEFAULT false,
                                      p_amr text DEFAULT '[{"method": "password", "timestamp": 1789416052}]')
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM _om_reset();
  IF p_service THEN
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  ELSIF p_user IS NULL THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', p_amr, true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

/** Runs p_sql as the principal in a subtransaction that is always rolled back; the scalar or `ERR <state> <msg>`. */
CREATE OR REPLACE FUNCTION _om_try(p_user uuid, p_sql text, p_service boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out   text;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _om_become(p_user, p_service);
    EXECUTE p_sql INTO v_out;
    RAISE EXCEPTION USING ERRCODE = 'ZZ005', MESSAGE = coalesce(v_out, '<null>');
  EXCEPTION
    WHEN SQLSTATE 'ZZ005' THEN
      v_out := SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      v_out := 'ERR ' || v_state || ' ' || v_msg;
  END;
  PERFORM _om_reset();
  RETURN v_out;
END $$;

/** Like _om_try, but keeps what the statement wrote: the audit row is the point. */
CREATE OR REPLACE FUNCTION _om_do(p_user uuid, p_sql text,
                                  p_amr text DEFAULT '[{"method": "password", "timestamp": 1789416052}]')
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out   text;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _om_become(p_user, false, p_amr);
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, '<null>');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    v_out := 'ERR ' || v_state || ' ' || v_msg;
  END;
  PERFORM _om_reset();
  RETURN v_out;
END $$;

/** _om_do for a function that must answer, not raise. */
CREATE OR REPLACE FUNCTION _om_json(p_user uuid, p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_out text := _om_do(p_user, p_sql);
BEGIN
  IF left(v_out, 4) = 'ERR ' OR v_out = '<null>' THEN
    RAISE EXCEPTION 'FAIL: % answered %', p_sql, v_out;
  END IF;
  RETURN v_out::jsonb;
END $$;

CREATE OR REPLACE FUNCTION _om_audit_count() RETURNS bigint
LANGUAGE sql AS $$ SELECT count(*) FROM app_private.platform_audit_log $$;

CREATE OR REPLACE FUNCTION _om_last_audit() RETURNS app_private.platform_audit_log
LANGUAGE sql AS $$ SELECT * FROM app_private.platform_audit_log ORDER BY id DESC LIMIT 1 $$;

CREATE OR REPLACE FUNCTION _om_keys(p_item jsonb) RETURNS text[]
LANGUAGE sql AS $$ SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_item) k $$;

/** Whether an object carries exactly these keys, compared as sets so no collation decides it. */
CREATE OR REPLACE FUNCTION _om_has_exactly(p_item jsonb, p_keys text[]) RETURNS boolean
LANGUAGE sql AS $$
  SELECT jsonb_typeof(p_item) = 'object'
     AND coalesce(_om_keys(p_item), '{}'::text[]) @> p_keys
     AND coalesce(_om_keys(p_item), '{}'::text[]) <@ p_keys
$$;

/** The item of one company in a list answer, or NULL. */
CREATE OR REPLACE FUNCTION _om_item(p_answer jsonb, p_company uuid) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT i FROM jsonb_array_elements(p_answer -> 'items') i
   WHERE i ->> 'company_id' = p_company::text
$$;

/** The position (1-based) of one company in a list answer's items, or NULL. */
CREATE OR REPLACE FUNCTION _om_pos(p_answer jsonb, p_company uuid) RETURNS bigint
LANGUAGE sql AS $$
  SELECT o FROM jsonb_array_elements(p_answer -> 'items') WITH ORDINALITY AS t(i, o)
   WHERE i ->> 'company_id' = p_company::text
$$;

/**
  The plan of one statement, run with the values its function passes for an
  unfiltered first page ('pull', 'history', 'connection') or for one company
  ('pull_one'). EXPLAIN ANALYZE, so what is measured is the plan that ran.
*/
CREATE OR REPLACE FUNCTION _om_plan(p_which text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_plan text := '';
  r      record;
BEGIN
  IF p_which = 'pull' THEN
    FOR r IN EXECUTE 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) '
                     || app_private.platform_uber_pull_status_list_statement()
             USING NULL::uuid, 7, 50, 0
    LOOP v_plan := v_plan || r."QUERY PLAN" || E'\n'; END LOOP;
  ELSIF p_which = 'pull_one' THEN
    FOR r IN EXECUTE 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) '
                     || app_private.platform_uber_pull_status_list_statement()
             USING 'c2000000-0000-4000-8000-000000000001'::uuid, 7, 1, 0
    LOOP v_plan := v_plan || r."QUERY PLAN" || E'\n'; END LOOP;
  ELSIF p_which = 'history' THEN
    FOR r IN EXECUTE 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) '
                     || app_private.platform_uber_history_list_statement()
             USING NULL::uuid, 50, 0
    LOOP v_plan := v_plan || r."QUERY PLAN" || E'\n'; END LOOP;
  ELSIF p_which = 'connection' THEN
    FOR r IN EXECUTE 'EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) '
                     || app_private.platform_partner_connection_list_statement()
             USING NULL::uuid, 50, 0
    LOOP v_plan := v_plan || r."QUERY PLAN" || E'\n'; END LOOP;
  ELSE
    RAISE EXCEPTION 'unknown operations statement %', p_which;
  END IF;
  RETURN v_plan;
END $$;

/** How many nodes of a plan scan one table; \M keeps `income` from matching `income_x`. */
CREATE OR REPLACE FUNCTION _om_scans(p_plan text, p_table text) RETURNS integer
LANGUAGE sql AS $$
  SELECT regexp_count(p_plan, ' on ([a-z_]+\.)?' || p_table || '\M')
$$;

/** The morning the pull and these models count from. */
CREATE OR REPLACE FUNCTION _om_morning() RETURNS date
LANGUAGE sql AS $$ SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date $$;

/** The Monday every seeded plan starts on: a whole week four weeks back. */
CREATE OR REPLACE FUNCTION _om_oldest() RETURNS date
LANGUAGE sql AS $$ SELECT date_trunc('week', (_om_morning() - 28)::timestamp)::date $$;

-- ─── principals ─────────────────────────────────────────────────────────────

INSERT INTO auth.users (id, email, email_confirmed_at, last_sign_in_at, created_at) VALUES
  ('4c000000-0000-4000-8000-000000000001', 'om-owner@test.invalid',    now(), now(), now() - interval '60 days'),
  ('4c000000-0000-4000-8000-000000000002', 'om-support@test.invalid',  now(), now(), now() - interval '60 days'),
  ('4c000000-0000-4000-8000-000000000003', 'om-billing@test.invalid',  now(), NULL,  now() - interval '60 days'),
  ('4c000000-0000-4000-8000-000000000004', 'om-readonly@test.invalid', now(), NULL,  now() - interval '60 days'),
  ('4c000000-0000-4000-8000-000000000005', 'om-disabled@test.invalid', now(), NULL,  now() - interval '60 days'),
  ('4c000000-0000-4000-8000-000000000006', 'om-member@test.invalid',   now(), NULL,  now() - interval '30 days');

INSERT INTO app_private.platform_staff (user_id, role, disabled_at, note) VALUES
  ('4c000000-0000-4000-8000-000000000001', 'owner',     NULL,  'om'),
  ('4c000000-0000-4000-8000-000000000002', 'support',   NULL,  'om'),
  ('4c000000-0000-4000-8000-000000000003', 'billing',   NULL,  'om'),
  ('4c000000-0000-4000-8000-000000000004', 'read_only', NULL,  'om'),
  ('4c000000-0000-4000-8000-000000000005', 'support',   now(), 'om');

INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status) VALUES
  ('4c000000-0000-4000-8000-000000000001', 'om-owner@test.invalid',    'OM Owner',    'admin', NULL, NULL, 'active'),
  ('4c000000-0000-4000-8000-000000000002', 'om-support@test.invalid',  'OM Support',  'admin', NULL, NULL, 'active'),
  ('4c000000-0000-4000-8000-000000000003', 'om-billing@test.invalid',  'OM Billing',  'admin', NULL, NULL, 'active'),
  ('4c000000-0000-4000-8000-000000000004', 'om-readonly@test.invalid', 'OM Read',     'admin', NULL, NULL, 'active'),
  ('4c000000-0000-4000-8000-000000000005', 'om-disabled@test.invalid', 'OM Disabled', 'admin', NULL, NULL, 'active'),
  ('4c000000-0000-4000-8000-000000000006', 'om-member@test.invalid',   'OM Member',   'editor',
     (SELECT id FROM roles WHERE name = 'editor' AND company_id IS NULL LIMIT 1),
     'c0000000-0000-4000-8000-00000000000a', 'active');

-- ─── companies, credentials, schedules, runs and links ──────────────────────

INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
  ('c2000000-0000-4000-8000-000000000001', 'Test Ops Eins', 'test-ops-eins', 'approved', 'active', 'basic', 'active'),
  ('c2000000-0000-4000-8000-000000000002', 'Test Ops Zwei', 'test-ops-zwei', 'approved', 'active', 'basic', 'active'),
  ('c2000000-0000-4000-8000-000000000003', 'Test Ops Drei', 'test-ops-drei', 'approved', 'active', 'basic', 'active'),
  ('c2000000-0000-4000-8000-000000000004', 'Test Ops Vier', 'test-ops-vier', 'approved', 'active', 'basic', 'active'),
  ('c2000000-0000-4000-8000-000000000005', 'Test Ops Fünf', 'test-ops-fuenf', 'pending', 'active', 'basic', 'active');

-- Each key_hash is unique; the sealed tokens are shapes, not secrets, and
-- section 5 requires that no answer carries either.
INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token, disabled_at, created_at) VALUES
  ('c2000000-0000-4000-8000-000000000001', 'reidey', md5('om-1') || md5('om-1b'), 'v1.omsealone.omsealtwo', NULL, now() - interval '10 days'),
  ('c2000000-0000-4000-8000-000000000002', 'reidey', md5('om-2') || md5('om-2b'), 'v1.omsealone.omsealtwo', NULL, now() - interval '20 days'),
  -- Drei: a live credential with no seal, and a sealed one that is disabled.
  ('c2000000-0000-4000-8000-000000000003', 'reidey', md5('om-3') || md5('om-3b'), NULL,                     NULL, now() - interval '5 days'),
  ('c2000000-0000-4000-8000-000000000003', 'reidey', md5('om-4') || md5('om-4b'), 'v1.omsealone.omsealtwo', now() - interval '6 days', now() - interval '30 days'),
  ('c2000000-0000-4000-8000-000000000005', 'reidey', md5('om-5') || md5('om-5b'), 'v1.omsealone.omsealtwo', NULL, now() - interval '3 days');

-- Eins is paused by the platform; Zwei carries a schedule row that is not.
INSERT INTO uber_pull_schedules (company_id, enabled) VALUES
  ('c2000000-0000-4000-8000-000000000001', false),
  ('c2000000-0000-4000-8000-000000000002', true);

DO $$
DECLARE
  m   constant date := _om_morning();
  one constant uuid := 'c2000000-0000-4000-8000-000000000001';
  two constant uuid := 'c2000000-0000-4000-8000-000000000002';
BEGIN
  INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day, claimed_at, settled_at, outcome, unlinked) VALUES
    -- Eins, inside the seven days:
    --   m-1 imported (the last success);
    (one, m - 1, 'daily', m,     now() - interval '1 hour',  now() - interval '1 hour',  'imported', '[]'),
    --   m-2 twice: the earlier morning failed with one unlinked earner, the
    --       later one imported with a gap and two distinct earners spelled
    --       three ways — only the later run counts;
    (one, m - 2, 'daily', m - 1, now() - interval '25 hours', now() - interval '25 hours', 'failed',
       '[{"name": "Fahrer Z", "reason": "not_linked"}]'),
    (one, m - 2, 'daily', m,     now() - interval '1 hour',  now() - interval '1 hour',  'imported_with_gap',
       '[{"name": "Fahrer X", "reason": "not_linked"},
         {"name": " fahrer x ", "reason": "name_taken"},
         {"name": "Fahrer Y", "reason": "name_ambiguous"}]'),
    --   m-3 claimed and never settled (a crash): a failure, and the latest claim;
    (one, m - 3, 'daily', m,     now() - interval '30 minutes', NULL, NULL, '[]'),
    --   m-4 a refusal of the partner's: a failure;
    (one, m - 4, 'daily', m,     now() - interval '1 hour',  now() - interval '1 hour',  'partner_unavailable', '[]'),
    --   m-9, outside the window: counted only with p_days >= 9.
    (one, m - 9, 'daily', m - 2, now() - interval '2 days',  now() - interval '2 days',  'failed', '[]');
  -- A run of the old per-day schedule is not a morning run and counts nowhere
  -- in the pull status, though it is a pull for the connection's "last pull".
  INSERT INTO uber_pull_runs (company_id, day_key, pass, claimed_at, settled_at, outcome) VALUES
    (one, m - 5, 'first', now() - interval '5 days', now() - interval '5 days', 'failed');
  -- Zwei: one clean morning.
  INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day, claimed_at, settled_at, outcome) VALUES
    (two, m - 1, 'daily', m, now() - interval '2 hours', now() - interval '2 hours', 'unchanged');

  -- Eins: two pending links, a rejected one and a pending one of another partner.
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, proposed_name, status) VALUES
    (one, 'reidey', 'om-ext-1', 'Fahrer P', 'pending'),
    (one, 'reidey', 'om-ext-2', 'Fahrer Q', 'pending'),
    (one, 'reidey', 'om-ext-3', 'Fahrer R', 'rejected'),
    (one, 'other',  'om-ext-4', 'Fahrer S', 'pending'),
    (two, 'reidey', 'om-ext-5', 'Fahrer T', 'rejected');
END $$;

-- ─── history plans ──────────────────────────────────────────────────────────

DO $$
DECLARE
  o     constant date := _om_oldest();
  one   constant uuid := 'c2000000-0000-4000-8000-000000000001';
  two   constant uuid := 'c2000000-0000-4000-8000-000000000002';
  three constant uuid := 'c2000000-0000-4000-8000-000000000003';
  four  constant uuid := 'c2000000-0000-4000-8000-000000000004';
  five  constant uuid := 'c2000000-0000-4000-8000-000000000005';
  v_created timestamptz;
BEGIN
  INSERT INTO app_private.uber_history_plans
         (company_id, created_at, had_uber_rows, measured_at, oldest_day, stage_end, finished_at) VALUES
    -- Eins: staging, five of fourteen days, one of them refused.
    (one,   now() - interval '3 days', true,  now() - interval '3 days', o, o + 13, NULL),
    -- Zwei: every day staged, rows held before, no yes yet → wait_approval.
    (two,   now() - interval '1 day',  true,  now() - interval '1 day',  o, o + 13, NULL),
    -- Drei: not measured yet.
    (three, now() - interval '4 days', false, NULL, NULL, NULL, NULL),
    -- Vier: finished, so not listed.
    (four,  now() - interval '9 days', false, now() - interval '9 days', o, o + 13, now() - interval '8 days'),
    -- Fünf: no rows before, every day settled → apply.
    (five,  now() - interval '2 days', false, now() - interval '2 days', o, o + 13, NULL);

  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, complete)
  SELECT one, o + n, '[]'::jsonb, '[]'::jsonb, n <> 2 FROM generate_series(0, 4) n;
  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, complete)
  SELECT two, o + n, '[]'::jsonb, '[]'::jsonb, true FROM generate_series(0, 13) n;
  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, complete)
  SELECT five, o + n, '[]'::jsonb, '[]'::jsonb, n <> 10 FROM generate_series(7, 13) n;

  -- Fünf's first week is applied: its days count as settled with no day row.
  INSERT INTO app_private.uber_history_weeks (company_id, monday, examined_at, applied_at)
  VALUES (five, o, now() - interval '1 day', now() - interval '1 day');

  -- Fünf's archived hand copies: two groups — the same driver spelled two ways
  -- in one type is one group, another type is a second; a restored row and a
  -- row of an earlier plan count for nothing.
  SELECT created_at INTO v_created FROM app_private.uber_history_plans WHERE company_id = five;
  INSERT INTO app_private.uber_history_hand_archive
         (income_id, company_id, monday, income_row, group_cents, uber_cents,
          plan_created_at, plan_approved_at, approval_note, restored_at)
  SELECT x.iid, five, o,
         jsonb_build_object('id', x.iid, 'company_id', five, 'source', NULL, 'date', o,
                            'driver_name', x.driver, 'type', x.kind),
         100, 100, x.plan_at, now(), 'om', x.restored
    FROM (VALUES
            (gen_random_uuid(), 'Fahrer A',   'fare', v_created,                    NULL::timestamptz),
            (gen_random_uuid(), ' fahrer a ', 'fare', v_created,                    NULL),
            (gen_random_uuid(), 'Fahrer A',   'tips', v_created,                    NULL),
            (gen_random_uuid(), 'Fahrer B',   'fare', v_created,                    now()),
            (gen_random_uuid(), 'Fahrer C',   'fare', v_created - interval '1 day', NULL)
         ) AS x(iid, driver, kind, plan_at, restored);
END $$;

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT unnest(ARRAY[
      'public.platform_uber_pull_status_list(integer,integer,integer)',
      'public.platform_uber_history_list(integer,integer)',
      'public.platform_partner_connection_list(integer,integer)',
      'public.platform_company_operations(uuid)']) AS sig
  LOOP
    PERFORM _om_ok(format('%s: SECURITY DEFINER, VOLATILE, search_path pinned', r.sig),
      (SELECT p.prosecdef AND p.provolatile = 'v'
              AND p.proconfig = ARRAY['search_path=pg_catalog, public']
         FROM pg_proc p WHERE p.oid = r.sig::regprocedure));
    PERFORM _om_ok(format('%s: EXECUTE for authenticated only', r.sig),
      has_function_privilege('authenticated', r.sig::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege('anon', r.sig::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege('service_role', r.sig::regprocedure, 'EXECUTE'));
  END LOOP;

  FOR r IN
    SELECT unnest(ARRAY[
      'app_private.platform_uber_pull_status_list_statement()',
      'app_private.platform_uber_history_list_statement()',
      'app_private.platform_partner_connection_list_statement()']) AS sig
  LOOP
    PERFORM _om_ok(format('%s: executable by no API role, owned like the function that runs it', r.sig),
      NOT has_function_privilege('anon', r.sig::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege('authenticated', r.sig::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege('service_role', r.sig::regprocedure, 'EXECUTE')
      AND (SELECT proowner FROM pg_proc WHERE oid = r.sig::regprocedure)
        = (SELECT proowner FROM pg_proc WHERE oid = 'public.platform_company_operations(uuid)'::regprocedure));
  END LOOP;

  PERFORM _om_ok('anon calling a list is refused for lack of EXECUTE',
    _om_try(NULL, 'SELECT platform_uber_pull_status_list()::text') LIKE 'ERR 42501%');
  PERFORM _om_ok('the service role calling one is refused too: it has no auth.uid() to answer for',
    _om_try(NULL, $q$SELECT platform_company_operations('c2000000-0000-4000-8000-000000000001')::text$q$, true)
      LIKE 'ERR 42501%');
END $$;

-- ─── 2. role × function ─────────────────────────────────────────────────────

DO $$
DECLARE
  p      record;
  r      record;
  v_got  jsonb;
BEGIN
  FOR p IN
    SELECT * FROM (VALUES
      ('owner',          '4c000000-0000-4000-8000-000000000001'::uuid, true),
      ('support',        '4c000000-0000-4000-8000-000000000002'::uuid, true),
      ('billing',        '4c000000-0000-4000-8000-000000000003'::uuid, false),
      ('read_only',      '4c000000-0000-4000-8000-000000000004'::uuid, true),
      ('disabled',       '4c000000-0000-4000-8000-000000000005'::uuid, false),
      ('company member', '4c000000-0000-4000-8000-000000000006'::uuid, false),
      ('company admin',  'a0000000-0000-4000-8000-000000000001'::uuid, false)
    ) AS t(label, uid, allowed)
  LOOP
    FOR r IN
      SELECT * FROM (VALUES
        ('platform_uber_pull_status_list()'),
        ('platform_uber_history_list()'),
        ('platform_partner_connection_list()'),
        ($q$platform_company_operations('c2000000-0000-4000-8000-000000000001')$q$)
      ) AS t(call)
    LOOP
      v_got := _om_json(p.uid, format('SELECT %s::text', r.call));
      IF p.allowed AND (v_got ->> 'ok')::boolean IS NOT TRUE THEN
        RAISE EXCEPTION 'FAIL: % for % — expected an answer, got %', r.call, p.label, v_got::text;
      END IF;
      IF NOT p.allowed AND v_got IS DISTINCT FROM '{"ok": false, "reason": "not_authorized"}'::jsonb THEN
        RAISE EXCEPTION 'FAIL: % for % — a refusal is exactly {ok:false, reason:not_authorized}, got %',
          r.call, p.label, v_got::text;
      END IF;
    END LOOP;
    RAISE NOTICE 'ok  the four models answer as expected for %', p.label;
  END LOOP;

  -- The owner's own account in a session Google minted exercises no platform
  -- role since 20260919130000, so it is refused like a stranger.
  PERFORM _om_ok('an owner''s Google session is refused',
    _om_do('4c000000-0000-4000-8000-000000000001', 'SELECT platform_uber_history_list()::text',
           '[{"method": "oauth", "timestamp": 1789416052}]')::jsonb
      = '{"ok": false, "reason": "not_authorized"}'::jsonb);
END $$;

-- ─── 3. one audit row per call ──────────────────────────────────────────────

DO $$
DECLARE
  owner    constant uuid := '4c000000-0000-4000-8000-000000000001';
  billing  constant uuid := '4c000000-0000-4000-8000-000000000003';
  disabled constant uuid := '4c000000-0000-4000-8000-000000000005';
  member   constant uuid := '4c000000-0000-4000-8000-000000000006';
  one      constant uuid := 'c2000000-0000-4000-8000-000000000001';
  r        record;
  v_before bigint;
  v_json   jsonb;
  v_row    app_private.platform_audit_log;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('platform_uber_pull_status_list()',   'platform_read.uber_pull_status_list',   true),
      ('platform_uber_history_list()',       'platform_read.uber_history_list',       false),
      ('platform_partner_connection_list()', 'platform_read.partner_connection_list', false)
    ) AS t(call, action, has_days)
  LOOP
    v_before := _om_audit_count();
    v_json := _om_json(owner, format('SELECT %s::text', r.call));
    v_row := _om_last_audit();
    PERFORM _om_ok(format('%s: an owner''s call writes exactly one ok read row', r.call),
      _om_audit_count() = v_before + 1
      AND v_row.category = 'read' AND v_row.action = r.action AND v_row.outcome = 'ok'
      AND v_row.actor_user_id = owner AND v_row.actor_role = 'owner'
      AND v_row.company_id IS NULL AND v_row.target_type = 'company' AND v_row.target_id IS NULL
      AND _om_has_exactly(v_row.after_value, ARRAY['request', 'returned', 'total'])
      AND (v_row.after_value ->> 'returned')::int = jsonb_array_length(v_json -> 'items')
      AND (v_row.after_value -> 'total') = (v_json -> 'total')
      AND _om_has_exactly(v_row.after_value -> 'request',
            CASE WHEN r.has_days THEN ARRAY['days', 'limit', 'offset'] ELSE ARRAY['limit', 'offset'] END));

    v_before := _om_audit_count();
    v_json := _om_json(billing, format('SELECT %s::text', r.call));
    v_row := _om_last_audit();
    PERFORM _om_ok(format('%s: billing''s refusal writes exactly one denied row, with the request only', r.call),
      _om_audit_count() = v_before + 1
      AND v_row.action = r.action AND v_row.outcome = 'denied'
      AND v_row.actor_user_id = billing AND v_row.actor_role = 'billing'
      AND _om_has_exactly(v_row.after_value, ARRAY['request']));

    v_before := _om_audit_count();
    v_json := _om_json(disabled, format('SELECT %s::text', r.call));
    v_json := _om_json(member, format('SELECT %s::text', r.call));
    v_json := _om_json('a0000000-0000-4000-8000-000000000001', format('SELECT %s::text', r.call));
    PERFORM _om_ok(format('%s: a caller without an active staff role writes no row at all', r.call),
      _om_audit_count() = v_before);
  END LOOP;

  -- The per-company model names the company it read as the row's target.
  v_before := _om_audit_count();
  v_json := _om_json(owner, format('SELECT platform_company_operations(%L)::text', one));
  v_row := _om_last_audit();
  PERFORM _om_ok('company operations: one ok read row whose company and target are the company',
    _om_audit_count() = v_before + 1
    AND v_row.category = 'read' AND v_row.action = 'platform_read.company_operations'
    AND v_row.outcome = 'ok' AND v_row.actor_user_id = owner AND v_row.actor_role = 'owner'
    AND v_row.company_id = one AND v_row.target_type = 'company' AND v_row.target_id = one::text
    AND v_row.after_value = '{"uber_pull": 1, "history": 1, "connection": 1}'::jsonb);

  v_before := _om_audit_count();
  v_json := _om_json(billing, format('SELECT platform_company_operations(%L)::text', one));
  v_row := _om_last_audit();
  PERFORM _om_ok('company operations: billing''s refusal is one denied row naming the company it asked for',
    _om_audit_count() = v_before + 1
    AND v_row.action = 'platform_read.company_operations' AND v_row.outcome = 'denied'
    AND v_row.actor_role = 'billing' AND v_row.company_id = one AND v_row.target_id = one::text
    AND v_row.after_value = '{}'::jsonb);

  v_before := _om_audit_count();
  v_json := _om_json(disabled, format('SELECT platform_company_operations(%L)::text', one));
  v_json := _om_json(member, format('SELECT platform_company_operations(%L)::text', one));
  v_json := _om_do(owner, format('SELECT platform_company_operations(%L)::text', one),
                   '[{"method": "oauth", "timestamp": 1789416052}]')::jsonb;
  PERFORM _om_ok('company operations: no row for a disabled member, a company user or a Google session',
    _om_audit_count() = v_before);

  -- A company nobody has heard of is still a read, and still one row.
  v_before := _om_audit_count();
  v_json := _om_json(owner, $q$SELECT platform_company_operations('c2000000-0000-4000-8000-0000000000ff')::text$q$);
  PERFORM _om_ok('company operations: an unknown company answers three nulls and writes its one row',
    _om_audit_count() = v_before + 1
    AND (v_json ->> 'ok')::boolean
    AND jsonb_typeof(v_json -> 'uber_pull') = 'null'
    AND jsonb_typeof(v_json -> 'history') = 'null'
    AND jsonb_typeof(v_json -> 'connection') = 'null');
END $$;

-- ─── 4. arguments ───────────────────────────────────────────────────────────

DO $$
DECLARE
  owner   constant uuid := '4c000000-0000-4000-8000-000000000001';
  billing constant uuid := '4c000000-0000-4000-8000-000000000003';
  r        record;
  v_before bigint;
  v_json   jsonb;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('platform_uber_pull_status_list(0)'),
      ('platform_uber_pull_status_list(32)'),
      ('platform_uber_pull_status_list(7, 0)'),
      ('platform_uber_pull_status_list(7, 101)'),
      ('platform_uber_pull_status_list(7, 50, -1)'),
      ('platform_uber_pull_status_list(7, 50, 10001)'),
      ('platform_uber_history_list(0)'),
      ('platform_uber_history_list(101)'),
      ('platform_uber_history_list(50, -1)'),
      ('platform_uber_history_list(50, 10001)'),
      ('platform_partner_connection_list(0)'),
      ('platform_partner_connection_list(101)'),
      ('platform_partner_connection_list(50, -1)'),
      ('platform_partner_connection_list(50, 10001)'),
      ('platform_company_operations(NULL)')
    ) AS t(call)
  LOOP
    v_before := _om_audit_count();
    PERFORM _om_ok(format('%s raises 22023 for an owner, and writes nothing', r.call),
      _om_do(owner, format('SELECT %s::text', r.call)) LIKE 'ERR 22023%'
      AND _om_audit_count() = v_before);
    -- The contract is checked first, so a refused caller learns the same.
    PERFORM _om_ok(format('%s raises 22023 for billing too: the arguments come first', r.call),
      _om_do(billing, format('SELECT %s::text', r.call)) LIKE 'ERR 22023%');
  END LOOP;

  v_json := _om_json(owner, 'SELECT platform_uber_pull_status_list(NULL, NULL, NULL)::text');
  PERFORM _om_ok('NULL arguments take the defaults: 7 days, 50 rows, from 0',
    (v_json ->> 'days')::int = 7 AND (v_json ->> 'limit')::int = 50 AND (v_json ->> 'offset')::int = 0);
  v_json := _om_json(owner, 'SELECT platform_uber_pull_status_list(31, 100, 10000)::text');
  PERFORM _om_ok('the bounds themselves are accepted: 31 days, 100 rows, offset 10000',
    (v_json ->> 'ok')::boolean AND jsonb_array_length(v_json -> 'items') = 0);
  v_json := _om_json(owner, 'SELECT platform_uber_history_list(100, 10000)::text');
  PERFORM _om_ok('history: 100 rows from offset 10000 is an empty page, not an error',
    (v_json ->> 'ok')::boolean AND jsonb_array_length(v_json -> 'items') = 0);
  v_json := _om_json(owner, 'SELECT platform_partner_connection_list(100, 10000)::text');
  PERFORM _om_ok('connection: 100 rows from offset 10000 is an empty page, not an error',
    (v_json ->> 'ok')::boolean AND jsonb_array_length(v_json -> 'items') = 0);
END $$;

-- ─── 5. columns ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  owner constant uuid := '4c000000-0000-4000-8000-000000000001';
  one   constant uuid := 'c2000000-0000-4000-8000-000000000001';
  c_pull constant text[] := ARRAY['company_id', 'company_name', 'days_failed', 'days_with_gap',
                                  'last_success_day', 'paused', 'pending_links', 'unlinked_count'];
  c_hist constant text[] := ARRAY['company_id', 'company_name', 'days_incomplete', 'hand_copy_groups',
                                  'since', 'state', 'weeks_applied', 'weeks_total'];
  c_conn constant text[] := ARRAY['company_id', 'company_name', 'connected', 'connected_since',
                                  'last_pull_at', 'last_pull_outcome'];
  v_pull jsonb;
  v_hist jsonb;
  v_conn jsonb;
  v_one  jsonb;
  v_all  text;
BEGIN
  v_pull := _om_json(owner, 'SELECT platform_uber_pull_status_list(31, 100, 0)::text');
  v_hist := _om_json(owner, 'SELECT platform_uber_history_list(100, 0)::text');
  v_conn := _om_json(owner, 'SELECT platform_partner_connection_list(100, 0)::text');
  v_one  := _om_json(owner, format('SELECT platform_company_operations(%L)::text', one));

  PERFORM _om_ok('the answers carry exactly their documented top-level keys',
    _om_has_exactly(v_pull, ARRAY['ok', 'total', 'limit', 'offset', 'days', 'items'])
    AND _om_has_exactly(v_hist, ARRAY['ok', 'total', 'limit', 'offset', 'items'])
    AND _om_has_exactly(v_conn, ARRAY['ok', 'total', 'limit', 'offset', 'summary', 'items'])
    AND _om_has_exactly(v_conn -> 'summary', ARRAY['companies', 'connected'])
    AND _om_has_exactly(v_one, ARRAY['ok', 'company_id', 'days', 'uber_pull', 'history', 'connection']));

  PERFORM _om_ok('every pull status item carries exactly its eight keys',
    jsonb_array_length(v_pull -> 'items') >= 3
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_pull -> 'items') i WHERE NOT _om_has_exactly(i, c_pull)));
  PERFORM _om_ok('every history item carries exactly its eight keys',
    jsonb_array_length(v_hist -> 'items') >= 4
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_hist -> 'items') i WHERE NOT _om_has_exactly(i, c_hist)));
  PERFORM _om_ok('every connection item carries exactly its six keys',
    jsonb_array_length(v_conn -> 'items') >= 4
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_conn -> 'items') i WHERE NOT _om_has_exactly(i, c_conn)));
  PERFORM _om_ok('the per-company rows carry the same keys as the lists',
    _om_has_exactly(v_one -> 'uber_pull', c_pull)
    AND _om_has_exactly(v_one -> 'history', c_hist)
    AND _om_has_exactly(v_one -> 'connection', c_conn));

  -- Mutation controls: the comparison above fails on a name, an amount, an id
  -- or a missing key, so a passing run is not a vacuous one.
  PERFORM _om_ok('mutation control: an item with a driver name, an amount, a partner id or a key short fails',
    NOT _om_has_exactly(_om_item(v_pull, one) || '{"driver_name": "x"}', c_pull)
    AND NOT _om_has_exactly(_om_item(v_pull, one) || '{"amount_cents": 1}', c_pull)
    AND NOT _om_has_exactly(_om_item(v_conn, one) || '{"external_company_id": "x"}', c_conn)
    AND NOT _om_has_exactly(_om_item(v_hist, one) - 'state', c_hist));

  -- Nothing a person, a credential or the partner can be found by.
  v_all := v_pull::text || v_hist::text || v_conn::text || v_one::text;
  PERFORM _om_ok('no answer carries a name of a person, a sealed token, a key hash or a partner driver id',
    v_all !~* 'fahrer'
    AND position('omsealone' IN v_all) = 0
    AND position(md5('om-1') IN v_all) = 0
    AND position('om-ext-' IN v_all) = 0);
  PERFORM _om_ok('no audit row of this file carries one either',
    NOT EXISTS (SELECT 1 FROM app_private.platform_audit_log a
                 WHERE a.action LIKE 'platform_read.%'
                   AND (coalesce(a.after_value::text, '') ~* 'fahrer|omsealone|om-ext-'
                        OR position(md5('om-1') IN coalesce(a.after_value::text, '')) > 0)));
END $$;

-- ─── 6. figures ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  owner constant uuid := '4c000000-0000-4000-8000-000000000001';
  m     constant date := _om_morning();
  one   constant uuid := 'c2000000-0000-4000-8000-000000000001';
  two   constant uuid := 'c2000000-0000-4000-8000-000000000002';
  three constant uuid := 'c2000000-0000-4000-8000-000000000003';
  four  constant uuid := 'c2000000-0000-4000-8000-000000000004';
  five  constant uuid := 'c2000000-0000-4000-8000-000000000005';
  v_pull jsonb;
  v_item jsonb;
  v_hist jsonb;
  v_conn jsonb;
  p      record;
  v_rule text;
BEGIN
  -- The pull status, seven days.
  v_pull := _om_json(owner, 'SELECT platform_uber_pull_status_list(7, 100, 0)::text');
  PERFORM _om_ok('pull status: exactly the companies with a live sealed credential are listed',
    (SELECT array_agg(i ->> 'company_id' ORDER BY i ->> 'company_id')
       FROM jsonb_array_elements(v_pull -> 'items') i)
    = (SELECT array_agg(c.id::text ORDER BY c.id::text) FROM companies c
        WHERE EXISTS (SELECT 1 FROM app_private.partner_credentials pc
                       WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                         AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL))
    AND (v_pull ->> 'total')::int = jsonb_array_length(v_pull -> 'items')
    AND _om_item(v_pull, three) IS NULL AND _om_item(v_pull, four) IS NULL
    AND _om_item(v_pull, five) IS NOT NULL);

  v_item := _om_item(v_pull, one);
  PERFORM _om_ok('pull status, Eins: paused, last success m-1, two failed days, one gap, two earners, two pending links',
    (v_item ->> 'paused')::boolean
    AND (v_item ->> 'last_success_day')::date = m - 1
    AND (v_item ->> 'days_failed')::int = 2
    AND (v_item ->> 'days_with_gap')::int = 1
    AND (v_item ->> 'unlinked_count')::int = 2
    AND (v_item ->> 'pending_links')::int = 2
    AND v_item ->> 'company_name' = 'Test Ops Eins');

  v_item := _om_item(v_pull, two);
  PERFORM _om_ok('pull status, Zwei: a schedule row that is on is not paused, and nothing is wrong',
    v_item = jsonb_build_object('company_id', two, 'company_name', 'Test Ops Zwei', 'paused', false,
                                'last_success_day', m - 1, 'days_failed', 0, 'days_with_gap', 0,
                                'unlinked_count', 0, 'pending_links', 0));

  v_item := _om_item(v_pull, five);
  PERFORM _om_ok('pull status, Fünf: no run at all is no success date and no failure',
    jsonb_typeof(v_item -> 'last_success_day') = 'null'
    AND (v_item ->> 'days_failed')::int = 0 AND NOT (v_item ->> 'paused')::boolean);

  -- The window moves the counts and nothing else.
  v_item := _om_item(_om_json(owner, 'SELECT platform_uber_pull_status_list(1, 100, 0)::text'), one);
  PERFORM _om_ok('pull status, one day: only m-1, which imported',
    (v_item ->> 'days_failed')::int = 0 AND (v_item ->> 'days_with_gap')::int = 0
    AND (v_item ->> 'unlinked_count')::int = 0 AND (v_item ->> 'pending_links')::int = 2
    AND (v_item ->> 'last_success_day')::date = m - 1);
  v_item := _om_item(_om_json(owner, 'SELECT platform_uber_pull_status_list(31, 100, 0)::text'), one);
  PERFORM _om_ok('pull status, 31 days: the failure on m-9 is counted too',
    (v_item ->> 'days_failed')::int = 3 AND (v_item ->> 'days_with_gap')::int = 1);

  -- The history rebuild.
  v_hist := _om_json(owner, 'SELECT platform_uber_history_list(100, 0)::text');
  PERFORM _om_ok('history: every unfinished plan is listed, the finished one is not',
    _om_item(v_hist, one) IS NOT NULL AND _om_item(v_hist, two) IS NOT NULL
    AND _om_item(v_hist, three) IS NOT NULL AND _om_item(v_hist, five) IS NOT NULL
    AND _om_item(v_hist, four) IS NULL
    AND (v_hist ->> 'total')::int
      = (SELECT count(*) FROM app_private.uber_history_plans WHERE finished_at IS NULL));

  PERFORM _om_ok('history, Eins: stage, two weeks, none applied, one refused day',
    _om_item(v_hist, one) - 'since' - 'company_name'
      = jsonb_build_object('company_id', one, 'state', 'stage', 'weeks_total', 2, 'weeks_applied', 0,
                           'days_incomplete', 1, 'hand_copy_groups', 0));
  PERFORM _om_ok('history, Zwei: waiting for the company''s yes',
    _om_item(v_hist, two) - 'since' - 'company_name'
      = jsonb_build_object('company_id', two, 'state', 'wait_approval', 'weeks_total', 2, 'weeks_applied', 0,
                           'days_incomplete', 0, 'hand_copy_groups', 0));
  PERFORM _om_ok('history, Drei: not measured, so no weeks yet',
    _om_item(v_hist, three) - 'since' - 'company_name'
      = jsonb_build_object('company_id', three, 'state', 'measure', 'weeks_total', 0, 'weeks_applied', 0,
                           'days_incomplete', 0, 'hand_copy_groups', 0));
  PERFORM _om_ok('history, Fünf: applying, one week applied, one refused day, two archived hand copy groups',
    _om_item(v_hist, five) - 'since' - 'company_name'
      = jsonb_build_object('company_id', five, 'state', 'apply', 'weeks_total', 2, 'weeks_applied', 1,
                           'days_incomplete', 1, 'hand_copy_groups', 2));
  PERFORM _om_ok('history: since is the plan''s creation',
    (_om_item(v_hist, one) ->> 'since')::timestamptz
      = (SELECT created_at FROM app_private.uber_history_plans WHERE company_id = one));

  -- The phase is uber_history_state's own rule. Zwei is eligible, so it is
  -- asked directly; the rule is restated for every plan, with the staged count
  -- the state function itself reads.
  PERFORM _om_ok('history: Zwei''s phase is what uber_history_state answers',
    _om_item(v_hist, two) ->> 'state' = public.uber_history_state(two) ->> 'phase');
  FOR p IN SELECT * FROM app_private.uber_history_plans WHERE finished_at IS NULL
                                                          AND company_id::text LIKE 'c2000000-%'
  LOOP
    v_rule := CASE
      WHEN p.measured_at IS NULL THEN 'measure'
      WHEN app_private.uber_history_staged_count(p.company_id)
           < CASE WHEN p.oldest_day IS NULL OR p.stage_end IS NULL THEN 0
                  ELSE p.stage_end - p.oldest_day + 1 END THEN 'stage'
      WHEN p.had_uber_rows AND p.approved_at IS NULL THEN 'wait_approval'
      ELSE 'apply' END;
    PERFORM _om_ok(format('history: the phase of %s follows uber_history_state''s rule (%s)',
                          (SELECT name FROM companies WHERE id = p.company_id), v_rule),
      _om_item(v_hist, p.company_id) ->> 'state' = v_rule);
  END LOOP;

  -- The connection.
  v_conn := _om_json(owner, 'SELECT platform_partner_connection_list(100, 0)::text');
  PERFORM _om_ok('connection: every approved active company, and only those',
    (v_conn ->> 'total')::int
      = (SELECT count(*) FROM companies WHERE approval_status = 'approved' AND status = 'active')
    AND (v_conn -> 'summary' ->> 'companies')::int = (v_conn ->> 'total')::int
    AND _om_item(v_conn, five) IS NULL);
  PERFORM _om_ok('connection: the summary counts the connected ones by the candidates'' own test',
    (v_conn -> 'summary' ->> 'connected')::int
      = (SELECT count(*) FROM companies c
          WHERE c.approval_status = 'approved' AND c.status = 'active'
            AND EXISTS (SELECT 1 FROM app_private.partner_credentials pc
                         WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                           AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL)));
  PERFORM _om_ok('connection, Eins: connected since its credential, last pulled by the unsettled claim',
    _om_item(v_conn, one)
      = jsonb_build_object('company_id', one, 'company_name', 'Test Ops Eins', 'connected', true,
                           'connected_since', now() - interval '10 days',
                           'last_pull_at', now() - interval '30 minutes', 'last_pull_outcome', NULL));
  PERFORM _om_ok('connection, Zwei: connected, last pull unchanged',
    (_om_item(v_conn, two) ->> 'connected')::boolean
    AND _om_item(v_conn, two) ->> 'last_pull_outcome' = 'unchanged'
    AND (_om_item(v_conn, two) ->> 'last_pull_at')::timestamptz = now() - interval '2 hours');
  PERFORM _om_ok('connection, Drei: an unsealed live credential and a disabled sealed one are not a connection',
    _om_item(v_conn, three)
      = jsonb_build_object('company_id', three, 'company_name', 'Test Ops Drei', 'connected', false,
                           'connected_since', NULL, 'last_pull_at', NULL, 'last_pull_outcome', NULL));
  PERFORM _om_ok('connection, Vier: no credential, not connected',
    NOT (_om_item(v_conn, four) ->> 'connected')::boolean);

  -- The live test is the candidates' fragment, character for character.
  PERFORM _om_ok('the live credential test is uber_pull_daily_candidates'' own, in both statements that need it',
    position('pc.company_id = c.id AND pc.partner = ''reidey'' AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL' IN
             regexp_replace((SELECT prosrc FROM pg_proc WHERE oid = 'public.uber_pull_daily_candidates(integer,uuid)'::regprocedure), '\s+', ' ', 'g')) > 0
    AND position('pc.company_id = c.id AND pc.partner = ''reidey'' AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL' IN
             regexp_replace(app_private.platform_uber_pull_status_list_statement(), '\s+', ' ', 'g')) > 0
    AND position('pc.company_id = c.id AND pc.partner = ''reidey'' AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL' IN
             regexp_replace(app_private.platform_partner_connection_list_statement(), '\s+', ' ', 'g')) > 0);
END $$;

-- ─── 7. paging ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  owner constant uuid := '4c000000-0000-4000-8000-000000000001';
  one   constant uuid := 'c2000000-0000-4000-8000-000000000001';
  two   constant uuid := 'c2000000-0000-4000-8000-000000000002';
  three constant uuid := 'c2000000-0000-4000-8000-000000000003';
  four  constant uuid := 'c2000000-0000-4000-8000-000000000004';
  five  constant uuid := 'c2000000-0000-4000-8000-000000000005';
  r      record;
  v_all  jsonb;
  v_page jsonb;
  k      integer;
BEGIN
  -- A page of one at each offset is the full list's item at that offset.
  FOR r IN
    SELECT * FROM (VALUES
      ('platform_uber_pull_status_list(7, %s, %s)'),
      ('platform_uber_history_list(%s, %s)'),
      ('platform_partner_connection_list(%s, %s)')
    ) AS t(call)
  LOOP
    v_all := _om_json(owner, format('SELECT ' || r.call || '::text', 100, 0));
    FOR k IN 0 .. jsonb_array_length(v_all -> 'items') - 1 LOOP
      v_page := _om_json(owner, format('SELECT ' || r.call || '::text', 1, k));
      IF (v_page -> 'items') IS DISTINCT FROM jsonb_build_array(v_all -> 'items' -> k)
         OR (v_page -> 'total') IS DISTINCT FROM (v_all -> 'total')
         OR (v_page ->> 'limit')::int <> 1 OR (v_page ->> 'offset')::int <> k THEN
        RAISE EXCEPTION 'FAIL: % — page % of one is not item % of the whole list', r.call, k, k;
      END IF;
    END LOOP;
    v_page := _om_json(owner, format('SELECT ' || r.call || '::text', 1, jsonb_array_length(v_all -> 'items')));
    PERFORM _om_ok(format('%s: a page of one walks the list in order, and past its end is empty', r.call),
      jsonb_array_length(v_page -> 'items') = 0 AND (v_page -> 'total') = (v_all -> 'total'));
  END LOOP;

  -- The documented orders, among this file's companies.
  v_all := _om_json(owner, 'SELECT platform_uber_pull_status_list(7, 100, 0)::text');
  PERFORM _om_ok('pull status: a company with a problem comes first, then by name',
    _om_pos(v_all, one) < _om_pos(v_all, five) AND _om_pos(v_all, five) < _om_pos(v_all, two));
  v_all := _om_json(owner, 'SELECT platform_uber_history_list(100, 0)::text');
  PERFORM _om_ok('history: waiting for a yes first, then the oldest plan',
    _om_pos(v_all, two) = 1
    AND _om_pos(v_all, three) < _om_pos(v_all, one) AND _om_pos(v_all, one) < _om_pos(v_all, five));
  v_all := _om_json(owner, 'SELECT platform_partner_connection_list(100, 0)::text');
  PERFORM _om_ok('connection: the companies not connected first, then by name',
    _om_pos(v_all, three) < _om_pos(v_all, four)
    AND _om_pos(v_all, four) < _om_pos(v_all, one) AND _om_pos(v_all, one) < _om_pos(v_all, two)
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_all -> 'items') WITH ORDINALITY a(i, o),
                    jsonb_array_elements(v_all -> 'items') WITH ORDINALITY b(i, o)
       WHERE (a.i ->> 'connected')::boolean AND NOT (b.i ->> 'connected')::boolean AND a.o < b.o));
END $$;

-- ─── 8. per company ─────────────────────────────────────────────────────────

DO $$
DECLARE
  owner    constant uuid := '4c000000-0000-4000-8000-000000000001';
  readonly constant uuid := '4c000000-0000-4000-8000-000000000004';
  one      constant uuid := 'c2000000-0000-4000-8000-000000000001';
  five     constant uuid := 'c2000000-0000-4000-8000-000000000005';
  seed_a   constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_pull jsonb;
  v_hist jsonb;
  v_conn jsonb;
  v_one  jsonb;
BEGIN
  v_pull := _om_json(owner, 'SELECT platform_uber_pull_status_list(7, 100, 0)::text');
  v_hist := _om_json(owner, 'SELECT platform_uber_history_list(100, 0)::text');
  v_conn := _om_json(owner, 'SELECT platform_partner_connection_list(100, 0)::text');

  v_one := _om_json(readonly, format('SELECT platform_company_operations(%L)::text', one));
  PERFORM _om_ok('per company, Eins: exactly the three list rows of that company, over seven days',
    (v_one ->> 'ok')::boolean AND v_one ->> 'company_id' = one::text AND (v_one ->> 'days')::int = 7
    AND v_one -> 'uber_pull'  = _om_item(v_pull, one)
    AND v_one -> 'history'    = _om_item(v_hist, one)
    AND v_one -> 'connection' = _om_item(v_conn, one));

  v_one := _om_json(owner, format('SELECT platform_company_operations(%L)::text', five));
  PERFORM _om_ok('per company, Fünf: a pending company has a pull row and a plan but no connection row',
    v_one -> 'uber_pull' = _om_item(v_pull, five)
    AND v_one -> 'history' = _om_item(v_hist, five)
    AND jsonb_typeof(v_one -> 'connection') = 'null');

  v_one := _om_json(owner, format('SELECT platform_company_operations(%L)::text', seed_a));
  PERFORM _om_ok('per company, a company with no credential and no plan: only its connection row, not connected',
    jsonb_typeof(v_one -> 'uber_pull') = 'null'
    AND jsonb_typeof(v_one -> 'history') = 'null'
    AND v_one -> 'connection' = _om_item(v_conn, seed_a)
    AND NOT (v_one -> 'connection' ->> 'connected')::boolean);
END $$;

-- ─── 9. the plans ───────────────────────────────────────────────────────────

/*
  Each statement is EXPLAINed exactly as its function runs it. Whatever the
  data, none reads a ride, a receipt, an income row or a driver: the counts come
  from the runs, the links, the plans and the credentials. The runs table is
  read once for the window and once for the last success over the page — a
  per-company subquery would show up as more scans.
*/
DO $$
DECLARE
  v_plan text;
  w      text;
BEGIN
  PERFORM _om_reset();
  FOREACH w IN ARRAY ARRAY['pull', 'pull_one', 'history', 'connection'] LOOP
    v_plan := _om_plan(w);
    RAISE NOTICE '% plan:%', w, E'\n' || v_plan;
    PERFORM _om_ok(format('%s: the plan reads no fahrtenbuch_trips, receipts, income or drivers', w),
      _om_scans(v_plan, 'fahrtenbuch_trips') = 0 AND _om_scans(v_plan, 'receipts') = 0
      AND _om_scans(v_plan, 'income') = 0 AND _om_scans(v_plan, 'drivers') = 0
      AND v_plan !~ 'SubPlan');
  END LOOP;

  v_plan := _om_plan('pull');
  PERFORM _om_ok('pull: uber_pull_runs is read at most twice, partner_driver_links and the schedules once',
    _om_scans(v_plan, 'uber_pull_runs') BETWEEN 1 AND 2
    AND _om_scans(v_plan, 'partner_driver_links') = 1
    AND _om_scans(v_plan, 'uber_pull_schedules') = 1);
  v_plan := _om_plan('history');
  PERFORM _om_ok('history: each history table is read once for the whole page',
    _om_scans(v_plan, 'uber_history_plans') = 1
    AND _om_scans(v_plan, 'uber_history_hand_archive') = 1);
  v_plan := _om_plan('connection');
  PERFORM _om_ok('connection: uber_pull_runs is read once for the page',
    _om_scans(v_plan, 'uber_pull_runs') = 1);
END $$;

ROLLBACK;
