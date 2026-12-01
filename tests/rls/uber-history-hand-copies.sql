-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: hand-typed copies archived and removed (20261130130000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The rule under test: a hand-typed group (company, driver, business week,
--  type) is a copy when its sum equals, to the cent, the staged Uber figures of
--  the same driver, week and type summed over the week. A driver-week's hand
--  rows go only when every group of it is a copy, the week lies wholly in the
--  measured range with all seven days staged complete, the week is rebuilt in
--  full for that driver, and root recorded the owner's yes. A copy is archived
--  whole before it is deleted, and can be put back. Everything else is held
--  exactly as before, and the report says why.
--
--  What this file separates:
--
--    §1  who may call what: the archive is reachable by no API role, the
--        restore by nobody the API authenticates as, and the archive refuses a
--        row that is not a hand-typed row of its company and week.
--    §2  the report before the yes: the copies on a line of their own (rows,
--        groups, driver-weeks, cents and euros), each held class with its rows
--        and cents, no name, no key and no row id, and it writes nothing.
--    §3  apply before the yes is refused and archives nothing.
--    §4  week one after the yes: exactly the copies are archived whole and
--        removed, the driver's week is rebuilt by day and sums to Uber's figure
--        once, every held row is the very row it was, another company's row is
--        untouched, and the week did exactly what the report previewed.
--    §5  week two holds an incomplete day: nothing in it is a copy.
--    §6  the restore puts the very row back, once, and refuses what it must.
--    §7  a plan that applies without approval keeps its copies, held.
--
--  The mutation controls are run from outside this file: each one weakens one
--  rule of the migration and this file must then fail (HANDOFF of the PR).
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `2e` so a failure names a row.

BEGIN;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _hc_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  -- The anon and service keys carry no subject: a subject left set by an
  -- earlier call in this transaction must not ride along.
  IF p_who IN ('anon', 'service') THEN
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.amr', '', true);
  END IF;
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service' THEN
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

-- Runs p_sql as p_who ('owner', 'anon', 'service' or a user id), returns the
-- scalar or `ERR <sqlstate> <constraint-or-hint>`.
CREATE OR REPLACE FUNCTION _hc_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text; v_constraint text;
BEGIN
  IF p_who <> 'owner' THEN
    PERFORM _hc_as(p_who);
  ELSE
    -- root at psql: no JWT at all.
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', '', true);
    PERFORM set_config('request.jwt.claim.amr', '', true);
  END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_constraint, ''), nullif(v_hint, ''), '(no hint)');
END $$;

CREATE TEMP SEQUENCE _hc_n;
CREATE TEMP TABLE _hc_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _hc_rec(p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_hc_n');
BEGIN
  v_ok := coalesce(CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END, false);
  INSERT INTO _hc_out VALUES (v_n, p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _hc_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

-- The main plan's oldest day: the Monday of the week 20 days before the
-- morning, so weeks one and two always lie wholly in the staged range.
CREATE OR REPLACE FUNCTION _hc_m0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_hc_morning() - 20)::timestamp)::date
$$;

-- The second plan's oldest day: its first week lies wholly in the range too.
CREATE OR REPLACE FUNCTION _hc_g0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_hc_morning() - 13)::timestamp)::date
$$;

-- A refusal is `ERR ...`, not JSON: it reads as itself, so a probe fails with
-- the refusal in its actual value rather than the file aborting on a cast.
CREATE OR REPLACE FUNCTION _hc_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_json LIKE '{%' THEN p_json::jsonb #>> string_to_array(p_path, '.') ELSE p_json END
$$;

CREATE OR REPLACE FUNCTION _hc_row(p_ext text, p_type text, p_amount text, p_day date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

CREATE OR REPLACE FUNCTION _hc_inc(p_co uuid, p_key text, p_name text, p_type text, p_amount numeric,
                                   p_s date, p_e date, p_created timestamptz DEFAULT now()) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO income (description, amount, type, driver_name, date, week, company_id, created_at,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', p_amount, p_type, p_name, p_s, 1, p_co, p_created, 'uber', p_s, p_e, p_key)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- A hand-typed row: no source, as the Umsätze screen writes it.
CREATE OR REPLACE FUNCTION _hc_hand(p_co uuid, p_name text, p_type text, p_amount numeric, p_day date) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('Woche 1', p_amount, p_type, p_name, p_day, p_co)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION _hc_svc(p_sql text) RETURNS text
LANGUAGE sql AS $$ SELECT _hc_call('service', p_sql) $$;

CREATE OR REPLACE FUNCTION _hc_state(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _hc_svc(format('SELECT uber_history_state(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _hc_apply(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _hc_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _hc_report(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _hc_svc(format('SELECT uber_history_report(%L::uuid)::text', p_co)) $$;

CREATE TEMP TABLE _hc_data (
  co uuid NOT NULL, day date NOT NULL, rows jsonb NOT NULL, reported jsonb NOT NULL,
  complete boolean NOT NULL DEFAULT true, PRIMARY KEY (co, day)
);

-- Measures the plan at p_oldest and stages every day to yesterday; returns the
-- number of calls that were not accepted.
CREATE OR REPLACE FUNCTION _hc_prepare(p_co uuid, p_oldest date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; v_ans text;
  v_rows jsonb; v_rep jsonb; v_complete boolean;
BEGIN
  v_ans := _hc_state(p_co);
  IF v_ans NOT LIKE '{"ok": true%' THEN v_bad := v_bad + 1; END IF;
  v_ans := _hc_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                          p_co, '{}', p_oldest));
  IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'measure refused: %', v_ans; END IF;
  FOR v_n IN 0 .. (_hc_morning() - 1 - p_oldest) LOOP
    v_day := p_oldest + v_n;
    SELECT x.rows, x.reported, x.complete INTO v_rows, v_rep, v_complete
      FROM _hc_data x WHERE x.co = p_co AND x.day = v_day;
    IF NOT FOUND THEN
      v_rows := '[]'; v_rep := '[]'; v_complete := true;
    END IF;
    v_ans := _hc_svc(format(
      'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, %L::boolean)::text',
      p_co, v_day, v_rows::text, v_rep::text, v_complete));
    IF v_ans NOT LIKE '%"ok": true%' THEN
      v_bad := v_bad + 1;
      RAISE WARNING 'stage % refused: %', v_day, v_ans;
    END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

CREATE TEMP TABLE _hc_ids (label text PRIMARY KEY, id uuid NOT NULL);
CREATE TEMP TABLE _hc_snap (id uuid PRIMARY KEY, j jsonb NOT NULL);
CREATE TEMP TABLE _hc_keep (label text PRIMARY KEY, val text NOT NULL);

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────

DO $$
DECLARE
  co_h constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  co_g constant uuid := 'c0000000-0000-4000-8000-0000000000f2';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  m0 date := _hc_m0();
  g0 date := _hc_g0();
  w1 date := _hc_m0() + 6;   -- every week-one hand row is typed on its Sunday
BEGIN
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (co_h, 'Test H (hand copies)', 'test-h-hand-copies', 'approved', 'active', 'basic', 'active'),
    (co_g, 'Test G (hand copies)', 'test-g-hand-copies', 'approved', 'active', 'basic', 'active');
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co_h, 'reidey', md5('hand-copies-h') || md5('h'), 'v1.hand.copies'),
    (co_g, 'reidey', md5('hand-copies-g') || md5('g'), 'v1.hand.copies');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('2e000000-0000-4000-8000-0000000005a1', co_h, 'Copy Carla'),
    ('2e000000-0000-4000-8000-0000000005a2', co_h, 'Twice Tom'),
    ('2e000000-0000-4000-8000-0000000005a3', co_h, 'Differ Dana'),
    ('2e000000-0000-4000-8000-0000000005a4', co_h, 'Mixed Max'),
    ('2e000000-0000-4000-8000-0000000005a5', co_h, 'Absent Abe'),
    ('2e000000-0000-4000-8000-0000000005a7', co_h, 'Shared Sam'),
    ('2e000000-0000-4000-8000-0000000005b7', co_h, 'shared sam '),
    ('2e000000-0000-4000-8000-0000000005a8', co_h, 'Unlinked Uli'),
    ('2e000000-0000-4000-8000-0000000005a9', co_h, 'Stale Stan'),
    ('2e000000-0000-4000-8000-0000000005aa', co_h, 'Kept Kim'),
    ('2e000000-0000-4000-8000-0000000006a1', co_g, 'New Nora');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at) VALUES
    (co_h, 'reidey', '5001', '2e000000-0000-4000-8000-0000000005a1', 'linked', now()),
    (co_h, 'reidey', '5002', '2e000000-0000-4000-8000-0000000005a2', 'linked', now()),
    (co_h, 'reidey', '5003', '2e000000-0000-4000-8000-0000000005a3', 'linked', now()),
    (co_h, 'reidey', '5004', '2e000000-0000-4000-8000-0000000005a4', 'linked', now()),
    (co_h, 'reidey', '5005', '2e000000-0000-4000-8000-0000000005a5', 'linked', now()),
    (co_h, 'reidey', '5007', '2e000000-0000-4000-8000-0000000005a7', 'linked', now()),
    (co_h, 'reidey', '5009', '2e000000-0000-4000-8000-0000000005a9', 'linked', now()),
    (co_h, 'reidey', '5010', '2e000000-0000-4000-8000-0000000005aa', 'linked', now()),
    (co_g, 'reidey', '6001', '2e000000-0000-4000-8000-0000000006a1', 'linked', now());

  -- Stored Uber rows of co_h: a weekly row that converts, a row newer than the
  -- staged data, and a weekly row that reaches before the oldest day.
  -- Carla's weekly rows carry both types Uber stages for her, so they sum to
  -- her days to the cent and convert (20261201100000's sum rule).
  INSERT INTO _hc_ids VALUES
    ('carla_weekly', _hc_inc(co_h, '5001', 'Copy Carla', 'umsatz', 50.00, m0, m0 + 6)),
    ('carla_weekly_a', _hc_inc(co_h, '5001', 'Copy Carla', 'aktionen', 5.00, m0, m0 + 6)),
    ('stan_fresher', _hc_inc(co_h, '5009', 'Stale Stan', 'umsatz', 7.00, m0 + 2, m0 + 2, now() + interval '1 hour')),
    ('kim_weekly',   _hc_inc(co_h, '5010', 'Kept Kim', 'umsatz', 6.00, m0 - 3, m0 + 3));

  -- Hand-typed rows of week one, one per class, and one of week two. Carla's
  -- aktionen row is spelled the way a person types it: case and spaces differ.
  INSERT INTO _hc_ids VALUES
    ('carla_u',   _hc_hand(co_h, 'Copy Carla', 'umsatz', 50.00, w1)),
    ('carla_a',   _hc_hand(co_h, '  COPY CARLA ', 'aktionen', 5.00, w1)),
    ('tom_1',     _hc_hand(co_h, 'Twice Tom', 'umsatz', 20.00, w1)),
    ('tom_2',     _hc_hand(co_h, 'Twice Tom', 'umsatz', 20.00, m0 + 1)),
    ('dana',      _hc_hand(co_h, 'Differ Dana', 'umsatz', 29.99, w1)),
    ('max_u',     _hc_hand(co_h, 'Mixed Max', 'umsatz', 15.00, w1)),
    ('max_t',     _hc_hand(co_h, 'Mixed Max', 'trinkgeld', 5.00, w1)),
    ('abe',       _hc_hand(co_h, 'Absent Abe', 'umsatz', 12.00, w1)),
    ('nobody',    _hc_hand(co_h, 'Nobody Here', 'umsatz', 3.00, w1)),
    ('sam',       _hc_hand(co_h, 'Shared Sam', 'umsatz', 8.00, w1)),
    ('uli',       _hc_hand(co_h, 'Unlinked Uli', 'umsatz', 9.00, w1)),
    ('stan',      _hc_hand(co_h, 'Stale Stan', 'umsatz', 7.00, w1)),
    ('kim',       _hc_hand(co_h, 'Kept Kim', 'umsatz', 6.00, w1)),
    ('carla_w2',  _hc_hand(co_h, 'Copy Carla', 'umsatz', 10.00, m0 + 8)),
    -- Another company: the same name, type, amount and week.
    ('co_b_hand', _hc_hand(co_b, 'Copy Carla', 'umsatz', 50.00, w1)),
    -- co_g holds no Uber row, so its plan applies with no approval.
    ('nora',      _hc_hand(co_g, 'New Nora', 'umsatz', 10.00, g0 + 2));

  INSERT INTO _hc_snap SELECT i.id, to_jsonb(i) FROM income i WHERE i.source IS NULL
     AND i.company_id IN (co_h, co_g, co_b);

  -- What Reidey says for co_h. Carla: 10,00 umsatz and 1,00 aktionen on five
  -- days, 55,00 in the week. Every other driver's figure is set against the
  -- hand row its class needs.
  INSERT INTO _hc_data (co, day, rows, reported, complete) VALUES
    (co_h, m0,
     jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0), _hc_row('5001', 'aktionen', '1.00', m0)),
     '["5001"]', true),
    (co_h, m0 + 1,
     jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0 + 1), _hc_row('5001', 'aktionen', '1.00', m0 + 1),
                       _hc_row('5002', 'umsatz', '20.00', m0 + 1), _hc_row('5007', 'umsatz', '8.00', m0 + 1)),
     '["5001", "5002", "5007"]', true),
    (co_h, m0 + 2,
     jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0 + 2), _hc_row('5001', 'aktionen', '1.00', m0 + 2),
                       _hc_row('5003', 'umsatz', '30.00', m0 + 2), _hc_row('5009', 'umsatz', '7.00', m0 + 2)),
     '["5001", "5003", "5009"]', true),
    (co_h, m0 + 3,
     jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0 + 3), _hc_row('5001', 'aktionen', '1.00', m0 + 3),
                       _hc_row('5004', 'umsatz', '15.00', m0 + 3), _hc_row('5004', 'trinkgeld', '2.00', m0 + 3)),
     '["5001", "5004"]', true),
    (co_h, m0 + 4,
     jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0 + 4), _hc_row('5001', 'aktionen', '1.00', m0 + 4)),
     '["5001"]', true),
    (co_h, m0 + 5, jsonb_build_array(_hc_row('5010', 'umsatz', '6.00', m0 + 5)), '["5010"]', true),
    (co_h, m0 + 8, jsonb_build_array(_hc_row('5001', 'umsatz', '10.00', m0 + 8)), '["5001"]', true),
    (co_h, m0 + 12, '[]', '[]', false),
    (co_g, g0 + 1, jsonb_build_array(_hc_row('6001', 'umsatz', '10.00', g0 + 1)), '["6001"]', true);
END $$;

-- ─── 1. who may call what ───────────────────────────────────────────────────

DO $$
DECLARE
  co_h    constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  v_tom   uuid := (SELECT id FROM _hc_ids WHERE label = 'tom_1');
BEGIN
  PERFORM _hc_rec('no API role holds any privilege on the archive',
    ((SELECT string_agg(r, ',') FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
       WHERE has_table_privilege(r, 'app_private.uber_history_hand_archive',
                                 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) IS NULL)::text,
    'true');
  PERFORM _hc_rec('the job cannot restore a row: that is root''s alone',
    _hc_call('service', format($q$SELECT app_private.uber_history_hand_restore(%L)::text$q$, v_tom)), 'ERR 42501%', true);
  PERFORM _hc_rec('an administrator cannot restore a row',
    _hc_call(admin_a, format($q$SELECT app_private.uber_history_hand_restore(%L)::text$q$, v_tom)), 'ERR 42501%', true);
  PERFORM _hc_rec('anon cannot run the report''s line helper',
    _hc_call('anon', $q$SELECT app_private.uber_history_hand_line('{}'::jsonb)::text$q$), 'ERR 42501%', true);

  -- The archive takes only a hand-typed row of its own company and week.
  PERFORM _hc_rec('the archive refuses a row that carries a source',
    _hc_call('owner', format($q$INSERT INTO app_private.uber_history_hand_archive
        (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, i.company_id, %L::date, to_jsonb(i) || '{"source": "uber"}', 4000, 4000, now(), now(), 'x'
        FROM income i WHERE i.id = %L RETURNING 'stored'$q$, _hc_m0(), v_tom)),
    'ERR 23514 uber_history_hand_archive_row');
  PERFORM _hc_rec('the archive refuses a row of another company',
    _hc_call('owner', format($q$INSERT INTO app_private.uber_history_hand_archive
        (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, 'c0000000-0000-4000-8000-00000000000b', %L::date, to_jsonb(i), 4000, 4000, now(), now(), 'x'
        FROM income i WHERE i.id = %L RETURNING 'stored'$q$, _hc_m0(), v_tom)),
    'ERR 23514 uber_history_hand_archive_row');
  PERFORM _hc_rec('the archive refuses a row of another week',
    _hc_call('owner', format($q$INSERT INTO app_private.uber_history_hand_archive
        (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, i.company_id, %L::date, to_jsonb(i), 4000, 4000, now(), now(), 'x'
        FROM income i WHERE i.id = %L RETURNING 'stored'$q$, _hc_m0() + 7, v_tom)),
    'ERR 23514 uber_history_hand_archive_row');
  PERFORM _hc_rec('the archive refuses a group that did not equal Uber',
    _hc_call('owner', format($q$INSERT INTO app_private.uber_history_hand_archive
        (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, i.company_id, %L::date, to_jsonb(i), 4000, 2000, now(), now(), 'x'
        FROM income i WHERE i.id = %L RETURNING 'stored'$q$, _hc_m0(), v_tom)),
    'ERR 23514 uber_history_hand_archive_copy');
  PERFORM _hc_rec('CONTROL: a well-formed archive row is stored (and removed again by the owner)',
    _hc_call('owner', format($q$WITH s AS (INSERT INTO app_private.uber_history_hand_archive
        (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
      SELECT i.id, i.company_id, %L::date, to_jsonb(i), 2000, 2000, now(), now(), 'x'
        FROM income i WHERE i.id = %L RETURNING archive_id)
      SELECT count(*)::text FROM s$q$, _hc_m0(), v_tom)),
    '1');
  DELETE FROM app_private.uber_history_hand_archive WHERE income_id = v_tom;
END $$;

-- ─── 2. the report before the yes ───────────────────────────────────────────

DO $$
DECLARE
  co_h constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  m0 date := _hc_m0();
  v_r  text;
  v_w1 jsonb;
  v_income_before bigint := (SELECT count(*) FROM income WHERE company_id = co_h);
BEGIN
  PERFORM _hc_rec('the plan is measured and every day stages', _hc_prepare(co_h, m0), '0');
  PERFORM _hc_rec('a company that holds Uber rows waits for the owner''s yes',
    _hc_jx(_hc_state(co_h), 'had_uber_rows') || ' ' || _hc_jx(_hc_state(co_h), 'phase'), 'true wait_approval');

  v_r := _hc_report(co_h);
  INSERT INTO _hc_keep VALUES ('report', v_r);
  v_w1 := CASE WHEN v_r LIKE '{%' THEN (v_r::jsonb)->'weeks'->0 ELSE '{}'::jsonb END;
  INSERT INTO _hc_keep VALUES ('report_w1', v_w1::text);

  PERFORM _hc_rec('the copies are a line of their own: rows, groups, driver-weeks',
    _hc_jx(v_r, 'hand_copies.rows') || ' ' || _hc_jx(v_r, 'hand_copies.groups') || ' ' || _hc_jx(v_r, 'hand_copies.driver_weeks'),
    '2 2 1');
  PERFORM _hc_rec('the copies in cents, per type and in total, and in euros',
    _hc_jx(v_r, 'hand_copies.cents.umsatz') || ' ' || _hc_jx(v_r, 'hand_copies.cents.aktionen') || ' '
      || _hc_jx(v_r, 'hand_copies.cents.trinkgeld') || ' ' || _hc_jx(v_r, 'hand_copies.cents.bargeld') || ' '
      || _hc_jx(v_r, 'hand_copies.total_cents') || ' ' || _hc_jx(v_r, 'hand_copies.eur'),
    '5000 500 0 0 5500 55.00');
  PERFORM _hc_rec('the flat numbers the edge reads',
    _hc_jx(v_r, 'hand_copy_rows') || ' ' || _hc_jx(v_r, 'hand_copy_cents') || ' ' || _hc_jx(v_r, 'hand_held_rows'),
    '2 5500 12');
  PERFORM _hc_rec('a group typed twice (2x Uber) is held as typed_twice',
    _hc_jx(v_r, 'hand_held.typed_twice.groups') || ' ' || _hc_jx(v_r, 'hand_held.typed_twice.rows') || ' '
      || _hc_jx(v_r, 'hand_held.typed_twice.cents'), '1 2 4000');
  PERFORM _hc_rec('a group off by a cent, and a type Uber has another figure for, are held as differs',
    _hc_jx(v_r, 'hand_held.differs.groups') || ' ' || _hc_jx(v_r, 'hand_held.differs.cents'), '2 3499');
  PERFORM _hc_rec('a copy beside a group that differs is held as mixed_week',
    _hc_jx(v_r, 'hand_held.mixed_week.groups') || ' ' || _hc_jx(v_r, 'hand_held.mixed_week.cents'), '1 1500');
  PERFORM _hc_rec('a driver Uber did not report, and a name no driver has, are held as no_uber',
    _hc_jx(v_r, 'hand_held.no_uber.groups') || ' ' || _hc_jx(v_r, 'hand_held.no_uber.cents'), '2 1500');
  PERFORM _hc_rec('a name two drivers share is held as name_shared',
    _hc_jx(v_r, 'hand_held.name_shared.groups') || ' ' || _hc_jx(v_r, 'hand_held.name_shared.cents'), '1 800');
  PERFORM _hc_rec('a driver with no confirmed link is held as not_linked',
    _hc_jx(v_r, 'hand_held.not_linked.groups') || ' ' || _hc_jx(v_r, 'hand_held.not_linked.cents'), '1 900');
  PERFORM _hc_rec('a copy whose week would not be rebuilt in full (a fresher row, a kept weekly row) is held as not_rebuilt',
    _hc_jx(v_r, 'hand_held.not_rebuilt.groups') || ' ' || _hc_jx(v_r, 'hand_held.not_rebuilt.cents'), '2 1300');
  PERFORM _hc_rec('a copy in a week with an incomplete day is held as week_not_whole',
    _hc_jx(v_r, 'hand_held.week_not_whole.groups') || ' ' || _hc_jx(v_r, 'hand_held.week_not_whole.cents'), '1 1000');
  PERFORM _hc_rec('before the yes the report previews what the yes does: nothing waits for approval',
    _hc_jx(v_r, 'hand_held.copy_needs_approval.groups'), '0');

  PERFORM _hc_rec('the report names no driver, no key and no row',
    (SELECT count(*)::text FROM unnest(ARRAY['Carla', 'CARLA', 'Tom', 'Dana', 'Max', 'Abe', 'Nobody', 'Sam', 'Uli',
                                             'Stan', 'Kim', '5001', '5002', '5009', '2e000000']) w
      WHERE strpos(v_r, w) > 0), '0');
  PERFORM _hc_rec('the report wrote nothing',
    (SELECT count(*) FROM income WHERE company_id = co_h)::text || ' '
      || (SELECT count(*) FROM app_private.uber_history_hand_archive)::text,
    v_income_before::text || ' 0');
END $$;

-- ─── 3. apply before the yes ────────────────────────────────────────────────

DO $$
DECLARE
  co_h constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
BEGIN
  PERFORM _hc_rec('apply before the yes is refused',
    _hc_jx(_hc_apply(co_h), 'reason'), 'not_approved');
  PERFORM _hc_rec('and archives and removes nothing',
    (SELECT count(*) FROM app_private.uber_history_hand_archive)::text || ' '
      || (SELECT count(*) FROM income i JOIN _hc_ids k ON k.id = i.id WHERE k.label IN ('carla_u', 'carla_a'))::text,
    '0 2');
END $$;

-- ─── 4. week one after the yes ──────────────────────────────────────────────

DO $$
DECLARE
  co_h constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  m0 date := _hc_m0();
  v_r text;
  v_w jsonb;
BEGIN
  PERFORM _hc_rec('root records the owner''s yes',
    _hc_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'owner yes 30.11 (kit)')->>'ok'$q$, co_h)), 'true');

  v_r := _hc_apply(co_h);
  v_w := CASE WHEN v_r LIKE '{%' THEN (v_r::jsonb)->'week' ELSE '{}'::jsonb END;
  PERFORM _hc_rec('week one is applied',
    CASE WHEN v_r LIKE '{%' THEN _hc_jx(v_r, 'ok') || ' ' || _hc_jx(v_r, 'monday') ELSE v_r END, format('true %s', m0));
  PERFORM _hc_rec('the week did exactly what the report previewed, every key',
    (v_w = (SELECT val::jsonb FROM _hc_keep WHERE label = 'report_w1'))::text, 'true');

  PERFORM _hc_rec('exactly the two copies are archived, under the plan''s approval',
    (SELECT string_agg(k.label || ':' || a.group_cents || '=' || a.uber_cents, ',' ORDER BY k.label)
       FROM app_private.uber_history_hand_archive a JOIN _hc_ids k ON k.id = a.income_id
      WHERE a.restored_at IS NULL AND a.monday = m0 AND a.company_id = co_h
        AND a.approval_note = 'owner yes 30.11 (kit)'
        AND a.plan_approved_at = (SELECT approved_at FROM app_private.uber_history_plans WHERE company_id = co_h)
        AND a.plan_created_at = (SELECT created_at FROM app_private.uber_history_plans WHERE company_id = co_h)),
    'carla_a:500=500,carla_u:5000=5000');
  PERFORM _hc_rec('the archive holds each row whole, exactly as it was',
    (SELECT count(*)::text FROM app_private.uber_history_hand_archive a JOIN _hc_snap s ON s.id = a.income_id
      WHERE a.income_row = s.j), '2');
  PERFORM _hc_rec('the copies are gone from income',
    (SELECT count(*)::text FROM income i JOIN _hc_ids k ON k.id = i.id WHERE k.label IN ('carla_u', 'carla_a')), '0');
  PERFORM _hc_rec('every held hand row is the very row it was',
    (SELECT count(*)::text FROM income i JOIN _hc_snap s ON s.id = i.id
      WHERE to_jsonb(i) = s.j AND i.company_id = co_h), '12');
  PERFORM _hc_rec('another company''s row of the same name, type, amount and week is untouched',
    (SELECT count(*)::text FROM income i JOIN _hc_ids k ON k.id = i.id WHERE k.label = 'co_b_hand'), '1');

  PERFORM _hc_rec('the copy''s driver-week is rebuilt by day: the weekly rows out, ten day rows in',
    (v_w->>'multi_day_converted') || ' ' || (v_w->>'rows_deleted') || ' ' || (v_w->>'rows_inserted') || ' '
      || (SELECT count(*)::text FROM income i JOIN _hc_ids k ON k.id = i.id
           WHERE k.label IN ('carla_weekly', 'carla_weekly_a')),
    '2 2 10 0');
  PERFORM _hc_rec('the driver''s week now holds Uber''s figure once, and only Uber''s',
    (SELECT string_agg(type || '=' || total, ',' ORDER BY type) FROM (
       SELECT type, sum(amount)::text || '/' || count(*) FILTER (WHERE source = 'uber' AND source_period_start = source_period_end)
              || '/' || count(*) FILTER (WHERE source IS NULL) AS total
         FROM income WHERE company_id = co_h AND lower(btrim(driver_name)) = 'copy carla'
          AND coalesce(source_period_start, date) BETWEEN m0 AND m0 + 6
        GROUP BY type) x),
    'aktionen=5.00/5/0,umsatz=50.00/5/0');
  PERFORM _hc_rec('the other drivers of the week are still held as before',
    v_w->>'driver_weeks_manual_held', '6');
  PERFORM _hc_rec('a held driver got no day row, and the fresher row and the kept weekly row are untouched',
    (SELECT count(*)::text FROM income WHERE company_id = co_h AND source = 'uber' AND source_period_start = source_period_end
        AND source_driver_key IN ('5002', '5003', '5004', '5007', '5010')) || ' '
      || (SELECT count(*)::text FROM income i JOIN _hc_ids k ON k.id = i.id WHERE k.label IN ('stan_fresher', 'kim_weekly')),
    '0 2');
END $$;

-- ─── 5. week two holds an incomplete day ────────────────────────────────────

DO $$
DECLARE
  co_h constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  m0 date := _hc_m0();
  v_r text;
  v_i integer := 0;
BEGIN
  v_r := _hc_apply(co_h);
  PERFORM _hc_rec('week two is applied, and in it the equal hand row is not a copy',
    _hc_jx(v_r, 'monday') || ' ' || _hc_jx(v_r, 'week.hand_copies.rows') || ' '
      || _hc_jx(v_r, 'week.hand_held.week_not_whole.rows'),
    format('%s 0 1', m0 + 7));
  PERFORM _hc_rec('the hand row of week two is the very row, and the driver''s day there was held',
    (SELECT count(*)::text FROM income i JOIN _hc_snap s ON s.id = i.id JOIN _hc_ids k ON k.id = i.id
      WHERE k.label = 'carla_w2' AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_h AND source = 'uber'
             AND source_driver_key = '5001' AND source_period_start = m0 + 8),
    '1 0');

  LOOP
    EXIT WHEN _hc_jx(v_r, 'finished') = 'true' OR v_i >= 6;
    v_r := _hc_apply(co_h);
    v_i := v_i + 1;
    EXIT WHEN v_r NOT LIKE '{"ok": true%';
  END LOOP;
  PERFORM _hc_rec('the plan finishes and the archive still holds the two copies only',
    _hc_jx(_hc_state(co_h), 'phase') || ' ' || (SELECT count(*)::text FROM app_private.uber_history_hand_archive),
    'done 2');
END $$;

-- ─── 6. the restore ────────────────────────────────────────────────────────

DO $$
DECLARE
  v_carla uuid := (SELECT id FROM _hc_ids WHERE label = 'carla_u');
  v_tom   uuid := (SELECT id FROM _hc_ids WHERE label = 'tom_1');
BEGIN
  PERFORM _hc_rec('root puts an archived row back',
    _hc_call('owner', format($q$SELECT app_private.uber_history_hand_restore(%L)->>'ok'$q$, v_carla)), 'true');
  PERFORM _hc_rec('the row is back exactly as it was, and the archive says when',
    (SELECT (to_jsonb(i) = s.j)::text FROM income i JOIN _hc_snap s ON s.id = i.id WHERE i.id = v_carla) || ' '
      || (SELECT (restored_at IS NOT NULL)::text FROM app_private.uber_history_hand_archive WHERE income_id = v_carla),
    'true true');
  PERFORM _hc_rec('a second restore of the same row is refused',
    _hc_call('owner', format($q$SELECT app_private.uber_history_hand_restore(%L)->>'reason'$q$, v_carla)), 'not_archived');
  PERFORM _hc_rec('a row never archived is refused',
    _hc_call('owner', format($q$SELECT app_private.uber_history_hand_restore(%L)->>'reason'$q$, gen_random_uuid())), 'not_archived');
  PERFORM _hc_rec('a NULL id is a broken contract',
    _hc_call('owner', $q$SELECT app_private.uber_history_hand_restore(NULL)::text$q$), 'ERR 22023 (no hint)');

  -- An archive entry whose row is still in income: the restore writes nothing.
  INSERT INTO app_private.uber_history_hand_archive
         (income_id, company_id, monday, income_row, group_cents, uber_cents, plan_created_at, plan_approved_at, approval_note)
  SELECT i.id, i.company_id, _hc_m0(), to_jsonb(i), 2000, 2000, now(), now(), 'kit'
    FROM income i WHERE i.id = v_tom;
  PERFORM _hc_rec('a row that is still there is refused, and not duplicated',
    _hc_call('owner', format($q$SELECT app_private.uber_history_hand_restore(%L)->>'reason'$q$, v_tom)) || ' '
      || (SELECT count(*)::text FROM income WHERE id = v_tom),
    'row_exists 1');
END $$;

-- ─── 7. a plan that applies without approval keeps its copies ───────────────

DO $$
DECLARE
  co_g constant uuid := 'c0000000-0000-4000-8000-0000000000f2';
  g0 date := _hc_g0();
  v_r text;
  v_s text;
  v_w1 text;
  v_i integer := 0;
BEGIN
  PERFORM _hc_rec('the second plan is measured and every day stages', _hc_prepare(co_g, g0), '0');
  v_s := _hc_state(co_g);
  PERFORM _hc_rec('it held no Uber row, so it applies with no approval',
    _hc_jx(v_s, 'had_uber_rows') || ' ' || _hc_jx(v_s, 'phase'), 'false apply');
  v_r := _hc_report(co_g);
  PERFORM _hc_rec('its equal hand row is reported as waiting for approval, not as a copy',
    _hc_jx(v_r, 'hand_copy_rows') || ' ' || _hc_jx(v_r, 'hand_held.copy_needs_approval.rows') || ' '
      || _hc_jx(v_r, 'hand_held.copy_needs_approval.cents'),
    '0 1 1000');

  LOOP
    v_r := _hc_apply(co_g);
    v_i := v_i + 1;
    IF v_i = 1 THEN v_w1 := v_r; END IF;
    EXIT WHEN v_r NOT LIKE '{"ok": true%' OR _hc_jx(v_r, 'finished') = 'true' OR v_i >= 4;
  END LOOP;
  PERFORM _hc_rec('the plan finishes', _hc_jx(v_r, 'ok') || ' ' || _hc_jx(v_r, 'finished'), 'true true');
  PERFORM _hc_rec('the hand row is the very row, nothing is archived, and the driver-week was held as before',
    (SELECT count(*)::text FROM income i JOIN _hc_snap s ON s.id = i.id JOIN _hc_ids k ON k.id = i.id
      WHERE k.label = 'nora' AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM app_private.uber_history_hand_archive WHERE company_id = co_g) || ' '
      || _hc_jx(v_w1, 'week.driver_weeks_manual_held') || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_g AND source = 'uber'),
    '1 0 1 0');
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _hc_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _hc_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history hand copies: % of % probes did not match', v_bad, v_all;
  END IF;
  RAISE NOTICE 'uber history hand copies: all % probes matched', v_all;
END $$;

ROLLBACK;
