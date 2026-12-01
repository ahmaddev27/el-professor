-- ════════════════════════════════════════════════════════════════════════════
--  Uber history rebuilt by day (20261130120000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The rule under test: the DAY is the only unit of Uber income. A company's
--  plan measures the oldest Uber day, stages every day to yesterday, and only
--  then applies week by week, oldest first. A weekly row is replaced by day
--  rows only when every day of its span is staged and complete, Reidey provably
--  reaches back that far, the driver is linked, holds no hand-typed income in
--  the week and was reported on at least one day of the span. Everything else
--  stays exactly as it is.
--
--  What this file separates:
--
--    §1  who may call what: the five public functions answer service_role and
--        nobody else, the approval and the restart answer nobody the API
--        authenticates as, and neither table can be read or written.
--    §2  eligibility is the morning pull's predicate: a company with no sealed
--        credential, and one the platform paused, are refused with a returned
--        reason. A control lifts the pause and the same call answers.
--    §3  had_uber_rows is decided once, when the plan is created: day rows of
--        the morning window alone say false (the boundary day included), an
--        older row or a multi-day row says true, and a later insert changes
--        nothing.
--    §4  the measuring contract, and "done with no data" finishing the plan.
--    §5  what a staged day may not be (22023), and what it is refused with as a
--        returned value (out of range, already applied).
--    §6  the gates of apply: not staged, not approved; the owner's approval is
--        a private function and its refusals are stable reasons.
--    §7  the report: counts and cents only, no name and no driver key, and it
--        writes nothing.
--    §8  week one: a weekly row becomes day rows with the right totals, and
--        each of the five reasons a multi-day row is kept keeps it. Hand-typed
--        income, rows before the oldest day, rows after the staged range and
--        another company's rows are untouched.
--    §9  week two: an unchanged driver-day keeps its row id, a changed one is
--        replaced, a driver Uber did not report that day keeps its row, a
--        driver-day with a row newer than the staged data is skipped, and an
--        incomplete day keeps the row spanning it.
--   §10  the report's preview is the sum of what the weeks then did, the last
--        week finishes the plan and a finished plan answers finished.
--   §11  a company that held no Uber income is filled without approval.
--
--  A refusal of the functions is a returned value ({ok:false, reason}); a
--  refusal of a privilege is an error; a broken argument contract is 22023.
--  They are read apart on purpose.
--
--  The mutation controls are run from outside this file: each one weakens one
--  rule of the migration and this file must then fail (HANDOFF of the PR).
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `2e` so a failure names a row.

BEGIN;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _uh_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service' THEN
    -- The service key carries a role and nothing else: no sub, no amr.
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

/* Runs p_sql as p_who ('owner', 'anon', 'service' or a user id), returns the
   scalar or `ERR <sqlstate> <hint-or-constraint>[ <detail>]`. */
CREATE OR REPLACE FUNCTION _uh_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_detail text; v_state text; v_constraint text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _uh_as(p_who); END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_detail = PG_EXCEPTION_DETAIL,
                          v_state = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_constraint, ''), nullif(v_hint, ''), '(no hint)')
         || CASE WHEN nullif(v_constraint, '') IS NULL THEN coalesce(' ' || nullif(v_detail, ''), '') ELSE '' END;
END $$;

CREATE TEMP SEQUENCE _uh_n;
CREATE TEMP TABLE _uh_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _uh_rec(p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_uh_n');
BEGIN
  v_ok := coalesce(CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END, false);
  INSERT INTO _uh_out VALUES (v_n, p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

/* The date of the morning, as the migration computes it. */
CREATE OR REPLACE FUNCTION _uh_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

/* The main plan's oldest day: the Monday of the week 20 days before the morning,
   so the range is three or four weeks long. */
CREATE OR REPLACE FUNCTION _uh_m0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_uh_morning() - 20)::timestamp)::date
$$;

CREATE OR REPLACE FUNCTION _uh_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT p_json::jsonb #>> string_to_array(p_path, '.')
$$;

CREATE OR REPLACE FUNCTION _uh_row(p_ext text, p_type text, p_amount text, p_day date,
                                   p_trips int DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', p_trips, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

/* An Uber income row of the owner's fixture. created_at defaults to the
   transaction's now(), which is also every pulled_at: not newer. */
CREATE OR REPLACE FUNCTION _uh_inc(p_co uuid, p_key text, p_name text, p_type text, p_amount numeric,
                                   p_s date, p_e date, p_created timestamptz DEFAULT now(),
                                   p_trips int DEFAULT NULL) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO income (description, amount, type, driver_name, date, week, trip_count, company_id, created_at,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', p_amount, p_type, p_name, p_s, 1, p_trips, p_co, p_created, 'uber', p_s, p_e, p_key)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION _uh_state(p_co uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT _uh_call('service', format('SELECT uber_history_state(%L::uuid)::text', p_co))
$$;

CREATE OR REPLACE FUNCTION _uh_stage(p_co uuid, p_day date, p_rows jsonb, p_reported jsonb,
                                     p_complete boolean DEFAULT true) RETURNS text
LANGUAGE sql AS $$
  SELECT _uh_call('service', format(
    'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, %L::boolean)::text',
    p_co, p_day, p_rows::text, p_reported::text, p_complete))
$$;

CREATE OR REPLACE FUNCTION _uh_apply(p_co uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT _uh_call('service', format('SELECT uber_history_apply_week(%L::uuid)::text', p_co))
$$;

CREATE OR REPLACE FUNCTION _uh_report(p_co uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT _uh_call('service', format('SELECT uber_history_report(%L::uuid)::text', p_co))
$$;

CREATE OR REPLACE FUNCTION _uh_measure(p_co uuid, p_state jsonb, p_done boolean, p_oldest date) RETURNS text
LANGUAGE sql AS $$
  SELECT _uh_call('service', format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, %L::boolean, %L::date)::text',
                                    p_co, p_state::text, p_done, p_oldest))
$$;

/* What a scenario wants Reidey to have said on a day; days with no entry are
   staged empty and complete. */
CREATE TEMP TABLE _uh_data (
  co uuid NOT NULL, day date NOT NULL, rows jsonb NOT NULL, reported jsonb NOT NULL,
  complete boolean NOT NULL DEFAULT true, PRIMARY KEY (co, day)
);

/* Stages every day from p_oldest to the day before the morning; returns the
   number of days the function did not accept. */
CREATE OR REPLACE FUNCTION _uh_stage_all(p_co uuid, p_oldest date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; d record; v_ans text;
BEGIN
  FOR v_n IN 0 .. (_uh_morning() - 1 - p_oldest) LOOP
    v_day := p_oldest + v_n;
    SELECT x.rows, x.reported, x.complete INTO d FROM _uh_data x WHERE x.co = p_co AND x.day = v_day;
    IF NOT FOUND THEN
      v_ans := _uh_stage(p_co, v_day, '[]'::jsonb, '[]'::jsonb, true);
    ELSE
      v_ans := _uh_stage(p_co, v_day, d.rows, d.reported, d.complete);
    END IF;
    IF v_ans NOT LIKE '%"ok": true%' THEN
      v_bad := v_bad + 1;
      RAISE WARNING 'stage % refused: %', v_day, v_ans;
    END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

CREATE TEMP TABLE _uh_ids (label text PRIMARY KEY, id uuid NOT NULL);

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  co_n constant uuid := 'c0000000-0000-4000-8000-0000000000e1';
  co_o constant uuid := 'c0000000-0000-4000-8000-0000000000e2';
  co_m constant uuid := 'c0000000-0000-4000-8000-0000000000e3';
  co_z constant uuid := 'c0000000-0000-4000-8000-0000000000e4';
  co_p constant uuid := 'c0000000-0000-4000-8000-0000000000e5';
  m0 date := _uh_m0();
  mo date := _uh_morning();
BEGIN
  UPDATE companies SET approval_status = 'approved', status = 'active',
                       subscription_status = 'active', subscription_expires_at = NULL
   WHERE id IN (co_a, co_b);
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (co_n, 'Test N (history)', 'test-n-history', 'approved', 'active', 'basic', 'active'),
    (co_o, 'Test O (history)', 'test-o-history', 'approved', 'active', 'basic', 'active'),
    (co_m, 'Test M (history)', 'test-m-history', 'approved', 'active', 'basic', 'active'),
    (co_z, 'Test Z (history)', 'test-z-history', 'approved', 'active', 'basic', 'active'),
    (co_p, 'Test P (history)', 'test-p-history', 'approved', 'active', 'basic', 'active');

  -- A sealed credential for every company but co_b: that is what the morning
  -- pull needs, and so what a history needs.
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co_a, 'reidey', repeat('a', 64), 'v1.history.run'),
    (co_n, 'reidey', repeat('1', 64), 'v1.history.run'),
    (co_o, 'reidey', repeat('2', 64), 'v1.history.run'),
    (co_m, 'reidey', repeat('3', 64), 'v1.history.run'),
    (co_z, 'reidey', repeat('4', 64), 'v1.history.run'),
    (co_p, 'reidey', repeat('5', 64), 'v1.history.run');
  INSERT INTO uber_pull_schedules (company_id, enabled) VALUES (co_p, false);

  -- co_a, the main scenario. The double space in a name is the probe that it is
  -- never copied into a report.
  INSERT INTO drivers (id, company_id, name) VALUES
    ('2e000000-0000-4000-8000-000000000101', co_a, 'Zoë  Müller'),
    ('2e000000-0000-4000-8000-000000000102', co_a, 'Omar Khalil'),
    ('2e000000-0000-4000-8000-000000000104', co_a, 'Hand Typed'),
    ('2e000000-0000-4000-8000-000000000105', co_a, 'Fresh Fran'),
    ('2e000000-0000-4000-8000-000000000106', co_a, 'Cross Carl'),
    ('2e000000-0000-4000-8000-000000000107', co_a, 'Reach Rita'),
    ('2e000000-0000-4000-8000-000000000108', co_a, 'Newcomer Ned'),
    ('2e000000-0000-4000-8000-0000000001b1', co_b, 'Zoë  Müller'),
    ('2e000000-0000-4000-8000-0000000002e1', co_n, 'Nina  Newco');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at) VALUES
    (co_a, 'reidey', '1001', '2e000000-0000-4000-8000-000000000101', 'linked', now()),
    (co_a, 'reidey', '1002', '2e000000-0000-4000-8000-000000000102', 'linked', now()),
    (co_a, 'reidey', '1004', '2e000000-0000-4000-8000-000000000104', 'linked', now()),
    (co_a, 'reidey', '1005', '2e000000-0000-4000-8000-000000000105', 'linked', now()),
    (co_a, 'reidey', '1006', '2e000000-0000-4000-8000-000000000106', 'linked', now()),
    (co_a, 'reidey', '1007', '2e000000-0000-4000-8000-000000000107', 'linked', now()),
    (co_a, 'reidey', '1008', '2e000000-0000-4000-8000-000000000108', 'linked', now()),
    (co_b, 'reidey', '1001', '2e000000-0000-4000-8000-0000000001b1', 'linked', now()),
    (co_n, 'reidey', '2001', '2e000000-0000-4000-8000-0000000002e1', 'linked', now());
  -- Proposed by the partner and not confirmed by a person: not a link.
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, status, proposed_name)
  VALUES (co_a, 'reidey', '1003', 'pending', 'Pending Person');

  -- Before the plan exists. All of it is Uber income of a company that already
  -- holds some, so had_uber_rows is true and the owner's yes is needed.
  PERFORM _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 1.00, m0 - 7, m0 - 1);       -- before the oldest day
  PERFORM _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 2.00, mo, mo);               -- after the staged range
  PERFORM _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 50.00, m0 + 2, m0 + 6);      -- week 1: converts
  PERFORM _uh_inc(co_a, '1001', 'Zoë  Müller', 'aktionen', 5.00, m0 + 2, m0 + 6);
  PERFORM _uh_inc(co_a, '1002', 'Omar Khalil', 'umsatz', 30.00, m0 + 2, m0 + 6);      -- never reported: kept
  PERFORM _uh_inc(co_a, '1003', 'Pending Person', 'umsatz', 20.00, m0 + 2, m0 + 6);   -- not linked: kept
  PERFORM _uh_inc(co_a, '1004', 'Hand Typed', 'umsatz', 25.00, m0 + 2, m0 + 6);       -- hand-typed week: kept
  PERFORM _uh_inc(co_a, '1006', 'Cross Carl', 'umsatz', 15.00, m0 - 3, m0 + 3);       -- crosses the oldest day: kept
  PERFORM _uh_inc(co_a, '1007', 'Reach Rita', 'umsatz', 12.00, m0, m0 + 1);           -- before Uber's reach: kept
  INSERT INTO _uh_ids VALUES
    ('before_oldest',  (SELECT id FROM income WHERE company_id = co_a AND source_period_start = m0 - 7)),
    ('after_range',    (SELECT id FROM income WHERE company_id = co_a AND source_period_start = mo)),
    ('w1_1002', (SELECT id FROM income WHERE company_id = co_a AND source_driver_key = '1002')),
    ('w1_1003', (SELECT id FROM income WHERE company_id = co_a AND source_driver_key = '1003')),
    ('w1_1004', (SELECT id FROM income WHERE company_id = co_a AND source_driver_key = '1004')),
    ('w1_1006', (SELECT id FROM income WHERE company_id = co_a AND source_driver_key = '1006')),
    ('w1_1007', (SELECT id FROM income WHERE company_id = co_a AND source_driver_key = '1007'));


  -- Hand-typed: no source, never deleted, and it holds Hand Typed's week.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('hand typed', 40.00, 'bargeld', 'Hand Typed', m0 + 4, co_a);
  INSERT INTO _uh_ids VALUES ('hand_typed', (SELECT id FROM income WHERE company_id = co_a AND source IS NULL));

  -- Week two: stored day rows, a weekly row over the incomplete day, and a row
  -- newer than anything the job will stage.
  INSERT INTO _uh_ids VALUES
    ('d1001_7', _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 10.00, m0 + 7, m0 + 7)),
    ('d1001_8', _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 5.00,  m0 + 8, m0 + 8)),
    ('d1001_9', _uh_inc(co_a, '1001', 'Zoë  Müller', 'umsatz', 4.00,  m0 + 9, m0 + 9)),
    ('d1005_10', _uh_inc(co_a, '1005', 'Fresh Fran', 'umsatz', 50.00, m0 + 10, m0 + 10, now() + interval '1 hour')),
    ('w2_1002', _uh_inc(co_a, '1002', 'Omar Khalil', 'umsatz', 40.00, m0 + 7, m0 + 13));

  -- Another company holds the same driver key and the same week.
  INSERT INTO _uh_ids VALUES ('co_b_row', _uh_inc(co_b, '1001', 'Zoë  Müller', 'umsatz', 50.00, m0 + 2, m0 + 6));

  -- The boundary of had_uber_rows: a day row of the morning window (morning
  -- minus 7) says false, one day older says true, a multi-day row says true.
  PERFORM _uh_inc(co_n, '2002', 'Other Person', 'umsatz', 8.00, mo - 7, mo - 7);
  PERFORM _uh_inc(co_o, '3001', 'Other Person', 'umsatz', 8.00, mo - 8, mo - 8);
  PERFORM _uh_inc(co_m, '4001', 'Other Person', 'umsatz', 8.00, mo - 3, mo - 1);

  -- What Reidey says, day by day, for co_a.
  INSERT INTO _uh_data (co, day, rows, reported, complete)
  SELECT co_a, m0 + n,
         jsonb_build_array(_uh_row('1001', 'umsatz', '10.00', m0 + n), _uh_row('1001', 'aktionen', '1.00', m0 + n))
           || CASE WHEN n = 3 THEN jsonb_build_array(_uh_row('1003', 'umsatz', '7.00', m0 + n))
                   WHEN n = 4 THEN jsonb_build_array(_uh_row('1004', 'umsatz', '5.00', m0 + n))
                   ELSE '[]'::jsonb END,
         CASE WHEN n = 3 THEN '["1001", "1003"]'::jsonb
              WHEN n = 4 THEN '["1001", "1004"]'::jsonb
              ELSE '["1001"]'::jsonb END,
         true
    FROM generate_series(2, 6) n;
  INSERT INTO _uh_data (co, day, rows, reported, complete) VALUES
    (co_a, m0 + 7,  jsonb_build_array(_uh_row('1001', 'umsatz', '10.00', m0 + 7),
                                      _uh_row('1002', 'umsatz', '20.00', m0 + 7, 3)), '["1001", "1002"]', true),
    (co_a, m0 + 8,  jsonb_build_array(_uh_row('1001', 'umsatz', '6.00', m0 + 8)), '["1001"]', true),
    (co_a, m0 + 9,  jsonb_build_array(_uh_row('1008', 'umsatz', '3.00', m0 + 9)), '["1008"]', true),
    (co_a, m0 + 10, jsonb_build_array(_uh_row('1005', 'umsatz', '99.00', m0 + 10)), '["1005"]', true),
    (co_a, m0 + 12, '[]', '[]', false);
END $$;

-- ─── 1. who may call what ───────────────────────────────────────────────────

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  v_fn    text;
  v_n     integer := 0;
BEGIN
  -- A missing privilege is 42501 with no hint: the GRANT refuses, not a gate inside.
  FOREACH v_fn IN ARRAY ARRAY[
    $q$SELECT uber_history_state('c0000000-0000-4000-8000-00000000000a')::text$q$,
    $q$SELECT uber_history_measure_save('c0000000-0000-4000-8000-00000000000a', '{}'::jsonb, false, NULL)::text$q$,
    $q$SELECT uber_history_day_stage('c0000000-0000-4000-8000-00000000000a', current_date, '[]'::jsonb, '[]'::jsonb, 0, true)::text$q$,
    $q$SELECT uber_history_apply_week('c0000000-0000-4000-8000-00000000000a')::text$q$,
    $q$SELECT uber_history_report('c0000000-0000-4000-8000-00000000000a')::text$q$
  ] LOOP
    v_n := v_n + 1;
    PERFORM _uh_rec('anon cannot execute public function ' || v_n, _uh_call('anon', v_fn), 'ERR 42501%', true);
    PERFORM _uh_rec('an administrator cannot execute public function ' || v_n, _uh_call(admin_a, v_fn), 'ERR 42501%', true);
  END LOOP;

  -- The owner's yes and the restart are root's alone: not even the job holds them.
  PERFORM _uh_rec('service_role cannot approve',
    _uh_call('service', format($q$SELECT app_private.uber_history_approve(%L, 'x')::text$q$, co_a)), 'ERR 42501%', true);
  PERFORM _uh_rec('service_role cannot restart',
    _uh_call('service', format($q$SELECT app_private.uber_history_restart(%L)::text$q$, co_a)), 'ERR 42501%', true);
  PERFORM _uh_rec('an administrator cannot approve',
    _uh_call(admin_a, format($q$SELECT app_private.uber_history_approve(%L, 'x')::text$q$, co_a)), 'ERR 42501%', true);
  PERFORM _uh_rec('anon cannot run the week itself',
    _uh_call('anon', format($q$SELECT app_private.uber_history_week(%L, current_date, false)::text$q$, co_a)), 'ERR 42501%', true);

  PERFORM _uh_rec('no API role holds any privilege on the two tables',
    ((SELECT string_agg(r || ':' || t, ',' ORDER BY r, t)
       FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r,
            unnest(ARRAY['app_private.uber_history_plans', 'app_private.uber_history_days']) t
      WHERE has_table_privilege(r, t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) IS NULL
      AND NOT has_schema_privilege('service_role', 'app_private', 'USAGE'))::text,
    'true');
END $$;

-- ─── 2. eligibility is the morning pull's predicate ─────────────────────────

DO $$
DECLARE
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  co_p constant uuid := 'c0000000-0000-4000-8000-0000000000e5';
BEGIN
  PERFORM _uh_rec('a company with no sealed credential is refused',
    _uh_jx(_uh_state(co_b), 'reason'), 'company_not_eligible');
  PERFORM _uh_rec('a company the platform paused is refused',
    _uh_jx(_uh_state(co_p), 'reason'), 'company_not_eligible');
  PERFORM _uh_rec('an unknown company is refused',
    _uh_jx(_uh_state(gen_random_uuid()), 'reason'), 'company_not_eligible');
  PERFORM _uh_rec('a refused company gets no plan',
    (SELECT count(*)::text FROM app_private.uber_history_plans WHERE company_id IN (co_b, co_p)), '0');
  PERFORM _uh_rec('a NULL company is a broken contract', _uh_state(NULL), 'ERR 22023 (no hint)');

  DELETE FROM uber_pull_schedules WHERE company_id = co_p;
  PERFORM _uh_rec('CONTROL: the same company answers once the pause is lifted',
    _uh_jx(_uh_state(co_p), 'phase'), 'measure');
END $$;

-- ─── 3. had_uber_rows is decided once, at the plan's creation ───────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_n constant uuid := 'c0000000-0000-4000-8000-0000000000e1';
  co_o constant uuid := 'c0000000-0000-4000-8000-0000000000e2';
  co_m constant uuid := 'c0000000-0000-4000-8000-0000000000e3';
  mo date := _uh_morning();
BEGIN
  PERFORM _uh_rec('a day row of the morning window alone (morning - 7) does not count',
    _uh_jx(_uh_state(co_n), 'had_uber_rows'), 'false');
  PERFORM _uh_rec('a day row one day older (morning - 8) does',
    _uh_jx(_uh_state(co_o), 'had_uber_rows'), 'true');
  PERFORM _uh_rec('a multi-day row does, however recent',
    _uh_jx(_uh_state(co_m), 'had_uber_rows'), 'true');
  PERFORM _uh_rec('an older weekly row does',
    _uh_jx(_uh_state(co_a), 'had_uber_rows'), 'true');

  PERFORM _uh_inc(co_n, '2003', 'Other Person', 'umsatz', 1.00, mo - 40, mo - 34);
  PERFORM _uh_rec('a row stored after the plan exists changes nothing',
    _uh_jx(_uh_state(co_n), 'had_uber_rows'), 'false');
  DELETE FROM income WHERE company_id = co_n AND source_driver_key = '2003';

  PERFORM _uh_rec('the state names yesterday as the end of the range',
    _uh_jx(_uh_state(co_a), 'stage_end_now'), (mo - 1)::text);
  PERFORM _uh_rec('the state names the Monday of the oldest stored row',
    _uh_jx(_uh_state(co_a), 'oldest_stored_monday'), (_uh_m0() - 7)::text);
  PERFORM _uh_rec('a fresh plan is waiting to be measured',
    _uh_jx(_uh_state(co_a), 'phase') || ' ' || _uh_jx(_uh_state(co_a), 'finished'), 'measure false');
END $$;

-- ─── 4. the measuring contract ──────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_z constant uuid := 'c0000000-0000-4000-8000-0000000000e4';
  m0 date := _uh_m0();
  mo date := _uh_morning();
  v_s text;
BEGIN
  PERFORM _uh_rec('staging before the measuring is a returned refusal',
    _uh_jx(_uh_stage(co_a, m0, '[]', '[]'), 'reason'), 'not_measured');
  PERFORM _uh_rec('applying before the measuring is a returned refusal',
    _uh_jx(_uh_apply(co_a), 'reason'), 'not_measured');
  PERFORM _uh_rec('a state that is not an object is a broken contract',
    _uh_measure(co_a, '[]'::jsonb, false, NULL), 'ERR 22023 (no hint)');
  PERFORM _uh_rec('an oldest day that is not a Monday is a broken contract',
    _uh_measure(co_a, '{}', true, m0 + 1), 'ERR 22023 (no hint)');
  PERFORM _uh_rec('an oldest day after yesterday is a broken contract',
    _uh_measure(co_a, '{}', true, date_trunc('week', (mo + 7)::timestamp)::date), 'ERR 22023 (no hint)');
  PERFORM _uh_rec('a NULL flag is a broken contract',
    _uh_call('service', format($q$SELECT uber_history_measure_save(%L, '{}'::jsonb, NULL, NULL)::text$q$, co_a)),
    'ERR 22023 (no hint)');

  PERFORM _uh_rec('probes saved with done = false leave the plan unmeasured',
    _uh_jx(_uh_measure(co_a, '{"probe": 1}', false, NULL), 'measured') || ' ' || _uh_jx(_uh_state(co_a), 'phase'),
    'false measure');
  PERFORM _uh_rec('the probes come back in the state',
    _uh_jx(_uh_state(co_a), 'measure_state.probe'), '1');

  v_s := _uh_measure(co_a, '{"probe": 2}', true, m0);
  PERFORM _uh_rec('done with an oldest day measures the plan and does not finish it',
    _uh_jx(v_s, 'measured') || ' ' || _uh_jx(v_s, 'finished'), 'true false');
  PERFORM _uh_rec('a measured plan is not measured twice',
    _uh_jx(_uh_measure(co_a, '{}', true, m0), 'reason'), 'already_measured');
  v_s := _uh_state(co_a);
  PERFORM _uh_rec('the range runs from the oldest Monday to yesterday',
    _uh_jx(v_s, 'phase') || ' ' || _uh_jx(v_s, 'oldest_day') || ' ' || _uh_jx(v_s, 'stage_end') || ' '
      || _uh_jx(v_s, 'days_total') || ' ' || _uh_jx(v_s, 'days_staged') || ' ' || _uh_jx(v_s, 'next_apply_monday'),
    format('stage %s %s %s 0 %s', m0, mo - 1, mo - m0, m0));
  PERFORM _uh_rec('the first days to stage are listed oldest first',
    _uh_jx(v_s, 'next_stage_days.0') || ' ' || _uh_jx(v_s, 'next_stage_days.1'), format('%s %s', m0, m0 + 1));

  -- Done with no data finishes the plan on the spot.
  PERFORM _uh_state(co_z);
  v_s := _uh_measure(co_z, '{"probe": "empty"}', true, NULL);
  PERFORM _uh_rec('done with no data finishes the plan',
    _uh_jx(v_s, 'measured') || ' ' || _uh_jx(v_s, 'finished'), 'true true');
  v_s := _uh_state(co_z);
  PERFORM _uh_rec('a finished plan reads done',
    _uh_jx(v_s, 'phase') || ' ' || _uh_jx(v_s, 'finished') || ' ' || coalesce(_uh_jx(v_s, 'next_apply_monday'), 'null'),
    'done true null');
  PERFORM _uh_rec('a finished plan stages nothing',
    _uh_jx(_uh_stage(co_z, mo - 1, '[]', '[]'), 'reason'), 'finished');
  PERFORM _uh_rec('a finished plan applies nothing',
    _uh_jx(_uh_apply(co_z), 'reason'), 'finished');
  PERFORM _uh_rec('a finished plan takes no approval',
    _uh_jx(_uh_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'x')::text$q$, co_z)), 'reason'),
    'finished');
END $$;

-- ─── 5. what a staged day may not be ────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0 date := _uh_m0();
  mo date := _uh_morning();
  d  date := _uh_m0() + 2;
  v_ok constant text := 'ERR 22023 (no hint)';
BEGIN
  PERFORM _uh_rec('a day before the oldest day is out of range',
    _uh_jx(_uh_stage(co_a, m0 - 1, '[]', '[]'), 'reason'), 'out_of_range');
  PERFORM _uh_rec('the morning itself is out of range',
    _uh_jx(_uh_stage(co_a, mo, '[]', '[]'), 'reason'), 'out_of_range');

  PERFORM _uh_rec('a row whose driver is not in reported is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1.00', d)), '[]'), v_ok);
  PERFORM _uh_rec('the same driver and type twice is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1.00', d), _uh_row('1001', 'umsatz', '2.00', d)),
              '["1001"]'), v_ok);
  PERFORM _uh_rec('an incomplete day with rows is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1.00', d)), '["1001"]', false), v_ok);
  PERFORM _uh_rec('an incomplete day naming a driver is refused',
    _uh_stage(co_a, d, '[]', '["1001"]', false), v_ok);
  PERFORM _uh_rec('a row dated another day is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1.00', d + 1)), '["1001"]'), v_ok);
  PERFORM _uh_rec('an amount with a comma is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1,00', d)), '["1001"]'), v_ok);
  PERFORM _uh_rec('a negative cash figure is refused',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'bargeld', '-1.00', d)), '["1001"]'), v_ok);
  PERFORM _uh_rec('a row with no description is refused (a missing field is not a pass)',
    _uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '1.00', d) - 'description'), '["1001"]'), v_ok);
  PERFORM _uh_rec('a driver key that is not digits is refused',
    _uh_stage(co_a, d, '[]', '["Zoë"]'), v_ok);
  PERFORM _uh_rec('reported that is not an array is refused',
    _uh_call('service', format($q$SELECT uber_history_day_stage(%L, %L, '[]'::jsonb, '{}'::jsonb, 0, true)::text$q$, co_a, d)), v_ok);
  PERFORM _uh_rec('a negative unmatched count is refused',
    _uh_call('service', format($q$SELECT uber_history_day_stage(%L, %L, '[]'::jsonb, '[]'::jsonb, -1, true)::text$q$, co_a, d)), v_ok);
  PERFORM _uh_rec('a NULL completeness flag is refused',
    _uh_call('service', format($q$SELECT uber_history_day_stage(%L, %L, '[]'::jsonb, '[]'::jsonb, 0, NULL)::text$q$, co_a, d)), v_ok);
  PERFORM _uh_rec('nothing was stored by any refusal',
    (SELECT count(*)::text FROM app_private.uber_history_days WHERE company_id = co_a), '0');

  PERFORM _uh_rec('CONTROL: a well-formed day, a negative umsatz included, is stored',
    _uh_jx(_uh_stage(co_a, d, jsonb_build_array(_uh_row('1001', 'umsatz', '-1.00', d)), '["1001"]'), 'days_staged'), '1');
  PERFORM _uh_rec('apply is refused while days are missing',
    _uh_jx(_uh_apply(co_a), 'reason'), 'not_staged');
  PERFORM _uh_rec('the approval is refused while days are missing',
    _uh_jx(_uh_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'too early')::text$q$, co_a)), 'reason'),
    'not_staged');
END $$;

-- ─── 6. the gates of apply, and the owner's approval ────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  co_o constant uuid := 'c0000000-0000-4000-8000-0000000000e2';
  m0 date := _uh_m0();
  v_s text;
  v_ap text := $q$SELECT app_private.uber_history_approve(%L, %L)::text$q$;
BEGIN
  PERFORM _uh_rec('every day of the range stages (a wrong one would be named in a warning)',
    _uh_stage_all(co_a, m0), '0');
  v_s := _uh_state(co_a);
  PERFORM _uh_rec('fully staged and not approved: the plan waits',
    _uh_jx(v_s, 'phase') || ' ' || _uh_jx(v_s, 'days_staged') || '/' || _uh_jx(v_s, 'days_total') || ' ' || _uh_jx(v_s, 'approved'),
    format('wait_approval %s/%s false', _uh_morning() - m0, _uh_morning() - m0));
  PERFORM _uh_rec('apply is refused without the owner''s approval',
    _uh_jx(_uh_apply(co_a), 'reason'), 'not_approved');
  PERFORM _uh_rec('and nothing was deleted by the refusal',
    (SELECT count(*)::text FROM income WHERE company_id = co_a AND source = 'uber' AND source_period_start <> source_period_end),
    '9');

  PERFORM _uh_rec('an empty note is a broken contract',
    _uh_call('owner', format(v_ap, co_a, '  ')), 'ERR 22023 (no hint)');
  PERFORM _uh_rec('a note of 201 characters is a broken contract',
    _uh_call('owner', format(v_ap, co_a, repeat('x', 201))), 'ERR 22023 (no hint)');
  PERFORM _uh_rec('a company with no plan cannot be approved',
    _uh_jx(_uh_call('owner', format(v_ap, co_b, 'x')), 'reason'), 'no_plan');
  PERFORM _uh_rec('an unmeasured plan cannot be approved',
    _uh_jx(_uh_call('owner', format(v_ap, co_o, 'x')), 'reason'), 'not_measured');

  PERFORM _uh_rec('the owner approves a fully staged plan',
    _uh_call('owner', format(v_ap, co_a, 'owner said yes on the call')), '{"ok": true}');
  PERFORM _uh_rec('the approval is recorded with its note',
    (SELECT approval_note || ' ' || (approved_at IS NOT NULL)::text FROM app_private.uber_history_plans WHERE company_id = co_a),
    'owner said yes on the call true');
  PERFORM _uh_rec('a plan is not approved twice',
    _uh_jx(_uh_call('owner', format(v_ap, co_a, 'again')), 'reason'), 'already_approved');
  PERFORM _uh_rec('an approved plan is not thrown away',
    _uh_jx(_uh_call('owner', format($q$SELECT app_private.uber_history_restart(%L)::text$q$, co_a)), 'reason'), 'approved');
  PERFORM _uh_rec('after the approval the plan is ready to apply',
    _uh_jx(_uh_state(co_a), 'phase'), 'apply');

  PERFORM _uh_rec('an unapproved plan can be thrown away',
    _uh_call('owner', format($q$SELECT app_private.uber_history_restart(%L)::text$q$, co_o)), '{"ok": true}');
  PERFORM _uh_rec('and then it is no longer planned',
    _uh_jx(_uh_report(co_o), 'planned'), 'false');
  PERFORM _uh_rec('restarting a company with no plan is a returned refusal',
    _uh_jx(_uh_call('owner', format($q$SELECT app_private.uber_history_restart(%L)::text$q$, co_o)), 'reason'), 'no_plan');
END $$;

-- ─── 7. the report: counts and cents, nothing else, and it writes nothing ───

CREATE TEMP TABLE _uh_keep (label text PRIMARY KEY, val text NOT NULL);
CREATE TEMP TABLE _uh_applied (n serial PRIMARY KEY, res jsonb NOT NULL);

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0 date := _uh_m0();
  v_r text;
  v_income_before bigint := (SELECT count(*) FROM income);
  v_plans_before text := (SELECT row_to_json(p)::text FROM app_private.uber_history_plans p WHERE company_id = co_a);
BEGIN
  v_r := _uh_report(co_a);
  INSERT INTO _uh_keep VALUES ('preview', v_r);

  PERFORM _uh_rec('the report names no driver, no key, no id',
    (v_r NOT LIKE '%Zoë%' AND v_r NOT LIKE '%Müller%' AND v_r NOT LIKE '%Omar%' AND v_r NOT LIKE '%Hand Typed%'
     AND v_r NOT LIKE '%Pending Person%' AND v_r NOT LIKE '%2e000000%' AND v_r NOT LIKE '%"1001"%'
     AND v_r NOT LIKE '%"1003"%')::text, 'true');
  PERFORM _uh_rec('the report writes nothing',
    ((SELECT count(*) FROM income) = v_income_before
     AND v_plans_before = (SELECT row_to_json(p)::text FROM app_private.uber_history_plans p WHERE company_id = co_a))::text,
    'true');
  PERFORM _uh_rec('the report says where Reidey starts to answer, and how many days it did',
    _uh_jx(v_r, 'reachable_from') || ' ' || _uh_jx(v_r, 'days_with_data') || ' ' || _uh_jx(v_r, 'days_incomplete'),
    format('%s 9 1', m0 + 2));
  PERFORM _uh_rec('the report counts what is stored outside the range',
    _uh_jx(v_r, 'stored.before_oldest.multi_day_rows') || ' ' || _uh_jx(v_r, 'stored.before_oldest.day_rows') || ' '
      || _uh_jx(v_r, 'stored.after_stage_end.day_rows'), '2 0 1');
  PERFORM _uh_rec('the report counts hand-typed income in the range',
    _uh_jx(v_r, 'hand_typed_in_range'), '1');
  PERFORM _uh_rec('the report previews every week still to apply',
    _uh_jx(v_r, 'phase') || ' ' || jsonb_array_length((v_r::jsonb)->'weeks')::text,
    format('apply %s', ceil((_uh_morning() - m0) / 7.0)::int));
  PERFORM _uh_rec('a company with no plan reports planned = false and creates none',
    _uh_jx(_uh_report('c0000000-0000-4000-8000-00000000000b'), 'planned') || ' '
      || (SELECT count(*)::text FROM app_private.uber_history_plans WHERE company_id = 'c0000000-0000-4000-8000-00000000000b'),
    'false 0');
END $$;

-- ─── 8. week one ────────────────────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  m0 date := _uh_m0();
  mo date := _uh_morning();
  v_r text;
  v_w text;
BEGIN
  v_r := _uh_apply(co_a);
  INSERT INTO _uh_applied (res) VALUES (CASE WHEN v_r LIKE '{%' THEN (v_r::jsonb)->'week' ELSE '{}'::jsonb END);
  v_w := ((v_r::jsonb)->>'week');

  PERFORM _uh_rec('week one is the oldest Monday and not the last',
    _uh_jx(v_r, 'ok') || ' ' || _uh_jx(v_r, 'monday') || ' ' || _uh_jx(v_r, 'finished'),
    format('true %s %s', m0, (m0 + 6 >= mo - 1)::text));
  PERFORM _uh_rec('the weekly row became day rows: two rows out, ten in',
    _uh_jx(v_w, 'rows_deleted') || ' ' || _uh_jx(v_w, 'rows_inserted') || ' ' || _uh_jx(v_w, 'multi_day_converted'), '2 10 2');
  PERFORM _uh_rec('the totals match to the cent, umsatz and aktionen',
    _uh_jx(v_w, 'cents_deleted.umsatz') || '/' || _uh_jx(v_w, 'cents_inserted.umsatz') || ' '
      || _uh_jx(v_w, 'cents_deleted.aktionen') || '/' || _uh_jx(v_w, 'cents_inserted.aktionen'),
    '5000/5000 500/500');
  PERFORM _uh_rec('each of the five reasons kept exactly one row',
    _uh_jx(v_w, 'multi_day_kept.span_not_staged') || _uh_jx(v_w, 'multi_day_kept.before_reachable')
      || _uh_jx(v_w, 'multi_day_kept.not_reported') || _uh_jx(v_w, 'multi_day_kept.manual_rows')
      || _uh_jx(v_w, 'multi_day_kept.not_linked'), '11111');
  PERFORM _uh_rec('one driver-week held for hand-typed income, one not linked, what Uber said for it is counted',
    _uh_jx(v_w, 'driver_weeks_manual_held') || ' ' || _uh_jx(v_w, 'driver_weeks_not_linked') || ' '
      || _uh_jx(v_w, 'cents_not_linked.umsatz'), '1 1 700');
  PERFORM _uh_rec('nothing was skipped as fresher, nothing incomplete, no day row kept',
    _uh_jx(v_w, 'driver_days_skipped_fresher') || _uh_jx(v_w, 'days_incomplete') || _uh_jx(v_w, 'day_rows_kept_not_reported'),
    '000');

  PERFORM _uh_rec('the converted driver holds ten day rows in the week, the old stretch is gone',
    (SELECT count(*) FILTER (WHERE source_period_start = source_period_end)::text || ' '
         || count(*) FILTER (WHERE source_period_start <> source_period_end)::text
       FROM income WHERE company_id = co_a AND source = 'uber' AND source_driver_key = '1001'
        AND source_period_start BETWEEN m0 + 2 AND m0 + 6),
    '10 0');
  PERFORM _uh_rec('a day row carries OUR driver''s name, the double space included',
    (SELECT driver_name || ' ' || amount::text FROM income
      WHERE company_id = co_a AND source_driver_key = '1001' AND source_period_start = m0 + 4 AND type = 'umsatz'),
    E'Zoë  Müller 10.00');
  PERFORM _uh_rec('the five kept weekly rows are the very rows that were there',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id
      WHERE k.label IN ('w1_1002', 'w1_1003', 'w1_1004', 'w1_1006', 'w1_1007')), '5');
  PERFORM _uh_rec('the hand-typed row is untouched',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'hand_typed' AND i.source IS NULL), '1');
  PERFORM _uh_rec('the row before the oldest day is untouched',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'before_oldest'), '1');
  PERFORM _uh_rec('the row after the staged range is untouched',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'after_range'), '1');
  PERFORM _uh_rec('another company''s row of the same key and week is untouched',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'co_b_row'), '1');
  PERFORM _uh_rec('no unlinked driver and no held driver got a day row',
    (SELECT count(*)::text FROM income WHERE company_id = co_a AND source = 'uber' AND source_driver_key IN ('1003', '1004')
        AND source_period_start = source_period_end), '0');

  PERFORM _uh_rec('a staged day of an applied week can no longer be re-staged',
    _uh_jx(_uh_stage(co_a, m0 + 3, '[]', '[]'), 'reason'), 'already_applied');
  PERFORM _uh_rec('the plan remembers how far it got',
    _uh_jx(_uh_state(co_a), 'next_apply_monday'), (m0 + 7)::text);
END $$;

-- ─── 9. week two ────────────────────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0 date := _uh_m0();
  v_r text;
  v_w text;
BEGIN
  v_r := _uh_apply(co_a);
  INSERT INTO _uh_applied (res) VALUES (CASE WHEN v_r LIKE '{%' THEN (v_r::jsonb)->'week' ELSE '{}'::jsonb END);
  v_w := ((v_r::jsonb)->>'week');

  PERFORM _uh_rec('week two is the next Monday',
    _uh_jx(v_r, 'ok') || ' ' || _uh_jx(v_r, 'monday'), format('true %s', m0 + 7));
  PERFORM _uh_rec('one driver-day replaced, one new driver-day inserted, one changed figure replaced',
    _uh_jx(v_w, 'rows_deleted') || ' ' || _uh_jx(v_w, 'rows_inserted') || ' ' || _uh_jx(v_w, 'multi_day_converted'), '1 2 0');
  PERFORM _uh_rec('the cents of the week',
    _uh_jx(v_w, 'cents_deleted.umsatz') || ' ' || _uh_jx(v_w, 'cents_inserted.umsatz'), '500 900');
  PERFORM _uh_rec('the weekly row over the incomplete day is kept, nothing else',
    _uh_jx(v_w, 'multi_day_kept.span_not_staged') || _uh_jx(v_w, 'multi_day_kept.before_reachable')
      || _uh_jx(v_w, 'multi_day_kept.not_reported') || _uh_jx(v_w, 'multi_day_kept.manual_rows')
      || _uh_jx(v_w, 'multi_day_kept.not_linked'), '10000');
  PERFORM _uh_rec('one day row kept because Uber did not report the driver that day, one driver-day skipped as fresher, one day incomplete',
    _uh_jx(v_w, 'day_rows_kept_not_reported') || _uh_jx(v_w, 'driver_days_skipped_fresher') || _uh_jx(v_w, 'days_incomplete'),
    '111');
  PERFORM _uh_rec('no driver is held or unlinked in week two',
    _uh_jx(v_w, 'driver_weeks_manual_held') || _uh_jx(v_w, 'driver_weeks_not_linked'), '00');

  PERFORM _uh_rec('an unchanged driver-day keeps its very row',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'd1001_7' AND i.amount = 10.00), '1');
  PERFORM _uh_rec('a changed driver-day is a new row with the new figure',
    (SELECT (SELECT count(*) FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'd1001_8')::text || ' '
         || string_agg(amount::text, ',') FROM income
      WHERE company_id = co_a AND source_driver_key = '1001' AND source_period_start = m0 + 8),
    '0 6.00');
  PERFORM _uh_rec('a day Uber did not report for the driver keeps the stored row',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'd1001_9' AND i.amount = 4.00), '1');
  PERFORM _uh_rec('a driver Uber reported for the first time on a day is written',
    (SELECT amount::text || ' ' || driver_name FROM income
      WHERE company_id = co_a AND source_driver_key = '1008' AND source_period_start = m0 + 9), '3.00 Newcomer Ned');
  PERFORM _uh_rec('a driver-day with a row newer than the staged data is not touched',
    (SELECT count(*)::text || ' ' || min(amount)::text FROM income
      WHERE company_id = co_a AND source_driver_key = '1005'), '1 50.00');
  PERFORM _uh_rec('the weekly row over the incomplete day is the very row, and no day row was made for it',
    (SELECT (SELECT count(*) FROM income i JOIN _uh_ids k ON k.id = i.id WHERE k.label = 'w2_1002')::text || ' '
         || count(*)::text FROM income
      WHERE company_id = co_a AND source_driver_key = '1002' AND source_period_start = source_period_end),
    '1 0');
END $$;

-- ─── 10. the rest of the weeks, the preview, and the end ────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0 date := _uh_m0();
  mo date := _uh_morning();
  v_r text;
  v_i integer := 0;
  v_pv jsonb := (SELECT val::jsonb FROM _uh_keep WHERE label = 'preview');
  v_weeks integer := ceil((mo - m0) / 7.0)::int;
BEGIN
  LOOP
    EXIT WHEN (SELECT count(*) FROM _uh_applied) >= 6;
    v_r := _uh_apply(co_a);
    EXIT WHEN v_r NOT LIKE '{"ok": true%';
    INSERT INTO _uh_applied (res) VALUES ((v_r::jsonb)->'week');
    v_i := v_i + 1;
    EXIT WHEN _uh_jx(v_r, 'finished') = 'true';
  END LOOP;

  PERFORM _uh_rec('the plan finishes after exactly the weeks the range holds',
    (SELECT count(*)::text FROM _uh_applied) || ' ' || _uh_jx(_uh_state(co_a), 'phase'),
    v_weeks::text || ' done');
  PERFORM _uh_rec('the preview was the sum of what the weeks then did: rows',
    (v_pv->'preview'->>'rows_deleted') || '/' || (v_pv->'preview'->>'rows_inserted') || '/' || (v_pv->'preview'->>'multi_day_converted'),
    (SELECT sum((res->>'rows_deleted')::int)::text || '/' || sum((res->>'rows_inserted')::int)::text || '/'
            || sum((res->>'multi_day_converted')::int)::text FROM _uh_applied));
  PERFORM _uh_rec('the preview was the sum of what the weeks then did: cents, per type',
    ((v_pv->'preview'->'cents_deleted') = (SELECT jsonb_build_object(
        'umsatz', sum((res#>>'{cents_deleted,umsatz}')::bigint), 'aktionen', sum((res#>>'{cents_deleted,aktionen}')::bigint),
        'trinkgeld', sum((res#>>'{cents_deleted,trinkgeld}')::bigint), 'bargeld', sum((res#>>'{cents_deleted,bargeld}')::bigint))
        FROM _uh_applied)
     AND (v_pv->'preview'->'cents_inserted') = (SELECT jsonb_build_object(
        'umsatz', sum((res#>>'{cents_inserted,umsatz}')::bigint), 'aktionen', sum((res#>>'{cents_inserted,aktionen}')::bigint),
        'trinkgeld', sum((res#>>'{cents_inserted,trinkgeld}')::bigint), 'bargeld', sum((res#>>'{cents_inserted,bargeld}')::bigint))
        FROM _uh_applied))::text, 'true');
  PERFORM _uh_rec('the preview was the sum of what the weeks then did: what was kept',
    (v_pv->'preview'->'multi_day_kept' = (SELECT jsonb_build_object(
        'span_not_staged', sum((res#>>'{multi_day_kept,span_not_staged}')::int),
        'before_reachable', sum((res#>>'{multi_day_kept,before_reachable}')::int),
        'not_reported', sum((res#>>'{multi_day_kept,not_reported}')::int),
        'manual_rows', sum((res#>>'{multi_day_kept,manual_rows}')::int),
        'not_linked', sum((res#>>'{multi_day_kept,not_linked}')::int),
        'sum_differs', sum((res#>>'{multi_day_kept,sum_differs}')::int)) FROM _uh_applied))::text, 'true');

  PERFORM _uh_rec('the last apply said finished, and the plan carries the time',
    (SELECT (finished_at IS NOT NULL)::text || ' ' || applied_through::text FROM app_private.uber_history_plans WHERE company_id = co_a),
    format('true %s', m0 + 7 * (v_weeks - 1)));
  PERFORM _uh_rec('apply after the last week answers finished and writes nothing',
    _uh_jx(_uh_apply(co_a), 'reason') || ' ' || (SELECT count(*)::text FROM income WHERE company_id = co_a AND source = 'uber'),
    format('finished %s', (SELECT count(*) FROM income WHERE company_id = co_a AND source = 'uber')));
  PERFORM _uh_rec('a finished plan stages nothing',
    _uh_jx(_uh_stage(co_a, mo - 1, '[]', '[]'), 'reason'), 'finished');
  PERFORM _uh_rec('a finished plan''s report has nothing left to preview',
    _uh_jx(_uh_report(co_a), 'phase') || ' ' || jsonb_array_length((_uh_report(co_a)::jsonb)->'weeks')::text, 'done 0');
  PERFORM _uh_rec('after everything the hand-typed row, the old rows and the other company are still there',
    (SELECT count(*)::text FROM income i JOIN _uh_ids k ON k.id = i.id
      WHERE k.label IN ('hand_typed', 'before_oldest', 'after_range', 'co_b_row', 'w1_1002', 'w1_1003', 'w1_1004',
                        'w1_1006', 'w1_1007', 'd1001_7', 'd1001_9', 'd1005_10', 'w2_1002')), '13');
END $$;

-- ─── 11. a company that held no Uber income is filled without approval ──────

DO $$
DECLARE
  co_n constant uuid := 'c0000000-0000-4000-8000-0000000000e1';
  v_old date := date_trunc('week', (_uh_morning() - 6)::timestamp)::date;
  v_day date := date_trunc('week', (_uh_morning() - 6)::timestamp)::date + 1;
  v_s text;
  v_r text;
  v_i integer := 0;
BEGIN
  PERFORM _uh_rec('the plan measures', _uh_jx(_uh_measure(co_n, '{"probe": "n"}', true, v_old), 'measured'), 'true');
  INSERT INTO _uh_data VALUES (co_n, v_day, jsonb_build_array(_uh_row('2001', 'umsatz', '11.00', v_day, 4)), '["2001"]', true);
  PERFORM _uh_rec('every day stages', _uh_stage_all(co_n, v_old), '0');
  v_s := _uh_state(co_n);
  PERFORM _uh_rec('a company with no Uber income waits for no approval',
    _uh_jx(v_s, 'phase') || ' ' || _uh_jx(v_s, 'approved') || ' ' || _uh_jx(v_s, 'had_uber_rows'), 'apply false false');

  -- The platform pauses it between staging and applying: the apply refuses.
  INSERT INTO uber_pull_schedules (company_id, enabled) VALUES (co_n, false);
  PERFORM _uh_rec('a company paused after staging is refused at apply',
    _uh_jx(_uh_apply(co_n), 'reason'), 'company_not_eligible');
  DELETE FROM uber_pull_schedules WHERE company_id = co_n;

  LOOP
    v_r := _uh_apply(co_n);
    v_i := v_i + 1;
    EXIT WHEN v_r NOT LIKE '{"ok": true%' OR _uh_jx(v_r, 'finished') = 'true' OR v_i >= 4;
  END LOOP;
  PERFORM _uh_rec('the plan finishes with no approval', _uh_jx(v_r, 'ok') || ' ' || _uh_jx(v_r, 'finished'), 'true true');
  -- Filtered on the key (20261201100000): the other driver's row sits at
  -- mo - 7, which is v_day whenever the morning is a Tuesday, and the probe
  -- then read two rows.
  PERFORM _uh_rec('the driver''s day is written with OUR driver''s name',
    (SELECT driver_name || ' ' || amount::text || ' ' || trip_count::text || ' ' || source_driver_key FROM income
      WHERE company_id = co_n AND source = 'uber' AND source_period_start = v_day AND type = 'umsatz'
        AND source_driver_key = '2001'),
    E'Nina  Newco 11.00 4 2001');
  PERFORM _uh_rec('the morning window''s own row of another driver is untouched',
    (SELECT count(*)::text FROM income WHERE company_id = co_n AND source_driver_key = '2002'), '1');
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _uh_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _uh_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history by day: % of % probes did not match', v_bad, v_all;
  END IF;
  RAISE NOTICE 'uber history by day: all % probes matched', v_all;
END $$;

ROLLBACK;
