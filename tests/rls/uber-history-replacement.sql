-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: a replacement, never a deletion (20261201100000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  One company that already holds Uber rows, so applying waits for the yes.
--  Each driver of week one is one case:
--
--    7001  two weekly rows whose types Uber's days match to the cent: convert
--    7002  a weekly row Uber's days fall short of (a day missing): kept
--    7003  a type on Uber's side only: kept
--    7004  a type on the stored side only: kept
--    7005  a day Uber reported with no figure: its stored row stays, the
--          driver's other changed day is replaced
--    7006  a fall on one day in week one and a smaller one in week two: the
--          report keeps the largest, not the sum
--    7007  two spans whose errors cancel over the week: kept
--    7008  two overlapping spans that each match alone: kept, and so is
--          its single day outside both spans that Uber changed: a
--          driver the sum rule holds is not rebuilt at all
--    7009  a hand-typed copy beside a weekly row that does not match: held
--    7010  a hand-typed copy beside a reported day with no figure: held
--    7011  a weekly row beside a kept one, matched on the days the kept one
--          leaves: converts
--    7012  a stored day holding a tip Uber's day does not hold: the day is
--          kept, its rows untouched, and counted
--    7013  a stored day whose tip sums to 0, which Uber's day does not hold:
--          the zero type goes and the day is replaced
--    7014  a weekly row over a day that would lose a type: the day replaces
--          nothing, so the row is held by the sum rule, and so is the day
--    7015  a hand-typed copy beside a day that would lose a type: the week
--          is not rebuilt, so the copy and the day both stay
--
--  Then the guard is shown firing: the week function's text is changed so the
--  selection chooses what the guard refuses, apply is refused with
--  replacement_mismatch and nothing moves, and the text is put back.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `2e` so a failure names a row.

BEGIN;

CREATE OR REPLACE FUNCTION _rp_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSE
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  END IF;
END $$;

-- A scalar, or `ERR <state> <hint>: <message>`.
CREATE OR REPLACE FUNCTION _rp_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text; v_msg text;
BEGIN
  IF p_who <> 'owner' THEN
    PERFORM _rp_as(p_who);
  ELSE
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', '', true);
    PERFORM set_config('request.jwt.claim.amr', '', true);
  END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)') || ': ' || v_msg;
END $$;

CREATE TEMP SEQUENCE _rp_n;
CREATE TEMP TABLE _rp_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _rp_rec(p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_rp_n');
BEGIN
  v_ok := coalesce(CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END, false);
  INSERT INTO _rp_out VALUES (v_n, p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _rp_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

-- Week one's Monday: whole weeks one and two lie before the morning's window.
CREATE OR REPLACE FUNCTION _rp_m0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_rp_morning() - 20)::timestamp)::date
$$;

CREATE OR REPLACE FUNCTION _rp_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_json LIKE '{%' THEN p_json::jsonb #>> string_to_array(p_path, '.') ELSE p_json END
$$;

CREATE OR REPLACE FUNCTION _rp_row(p_ext text, p_type text, p_amount text, p_day date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

CREATE OR REPLACE FUNCTION _rp_inc(p_co uuid, p_key text, p_name text, p_type text, p_amount numeric,
                                   p_s date, p_e date) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO income (description, amount, type, driver_name, date, week, company_id, created_at,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', p_amount, p_type, p_name, p_s, 1, p_co, now(), 'uber', p_s, p_e, p_key)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION _rp_hand(p_co uuid, p_name text, p_type text, p_amount numeric, p_day date) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('Woche 1', p_amount, p_type, p_name, p_day, p_co)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION _rp_svc(p_sql text) RETURNS text
LANGUAGE sql AS $$ SELECT _rp_call('service', p_sql) $$;

CREATE OR REPLACE FUNCTION _rp_apply(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _rp_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _rp_report(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _rp_svc(format('SELECT uber_history_report(%L::uuid)::text', p_co)) $$;

CREATE TEMP TABLE _rp_data (
  co uuid NOT NULL, day date NOT NULL, rows jsonb NOT NULL, reported jsonb NOT NULL,
  PRIMARY KEY (co, day)
);

-- Measures the plan from p_oldest and stages every day up to the morning.
CREATE OR REPLACE FUNCTION _rp_prepare(p_co uuid, p_oldest date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; v_ans text; v_rows jsonb; v_rep jsonb;
BEGIN
  v_ans := _rp_svc(format('SELECT uber_history_state(%L::uuid)::text', p_co));
  IF v_ans NOT LIKE '{"ok": true%' THEN v_bad := v_bad + 1; END IF;
  v_ans := _rp_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                          p_co, '{}', p_oldest));
  IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'measure refused: %', v_ans; END IF;
  FOR v_n IN 0 .. (_rp_morning() - 1 - p_oldest) LOOP
    v_day := p_oldest + v_n;
    SELECT x.rows, x.reported INTO v_rows, v_rep FROM _rp_data x WHERE x.co = p_co AND x.day = v_day;
    IF NOT FOUND THEN v_rows := '[]'; v_rep := '[]'; END IF;
    v_ans := _rp_svc(format(
      'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, true)::text',
      p_co, v_day, v_rows::text, v_rep::text));
    IF v_ans NOT LIKE '%"ok": true%' THEN
      v_bad := v_bad + 1;
      RAISE WARNING 'stage % refused: %', v_day, v_ans;
    END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

-- The week function's text, kept so each mutation below can be undone.
CREATE TEMP TABLE _rp_def (def text NOT NULL);

-- Replaces p_old, which must occur exactly once, in the week function.
CREATE OR REPLACE FUNCTION _rp_mutate(p_old text, p_new text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_def text := (SELECT def FROM _rp_def);
  v_n   integer;
BEGIN
  v_n := (length(v_def) - length(replace(v_def, p_old, ''))) / length(p_old);
  IF v_n <> 1 THEN RETURN 'matched ' || v_n; END IF;
  EXECUTE replace(v_def, p_old, p_new);
  RETURN 'mutated';
END $$;

CREATE OR REPLACE FUNCTION _rp_restore() RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE (SELECT def FROM _rp_def);
  RETURN (pg_get_functiondef('app_private.uber_history_week(uuid, date, boolean)'::regprocedure)
          = (SELECT def FROM _rp_def))::text;
END $$;

CREATE TEMP TABLE _rp_ids (label text PRIMARY KEY, id uuid NOT NULL);
CREATE TEMP TABLE _rp_snap (id uuid PRIMARY KEY, j jsonb NOT NULL);
CREATE TEMP TABLE _rp_applied (n integer PRIMARY KEY, res jsonb NOT NULL);

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────

DO $$
DECLARE
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f3';
  m0 date := _rp_m0();
  w1 date := _rp_m0() + 6;   -- the hand-typed rows are typed on week one's Sunday
BEGIN
  INSERT INTO _rp_def VALUES (pg_get_functiondef('app_private.uber_history_week(uuid, date, boolean)'::regprocedure));

  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (co_r, 'Test R (replacement)', 'test-r-replacement', 'approved', 'active', 'basic', 'active');
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co_r, 'reidey', md5('replacement-r') || md5('r'), 'v1.replacement.run');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('2e000000-0000-4000-8000-0000000007a1', co_r, 'Exact Erik'),
    ('2e000000-0000-4000-8000-0000000007a2', co_r, 'Missing Mia'),
    ('2e000000-0000-4000-8000-0000000007a3', co_r, 'Extra Ella'),
    ('2e000000-0000-4000-8000-0000000007a4', co_r, 'Lost Lars'),
    ('2e000000-0000-4000-8000-0000000007a5', co_r, 'Empty Emil'),
    ('2e000000-0000-4000-8000-0000000007a6', co_r, 'Drop Dora'),
    ('2e000000-0000-4000-8000-0000000007a7', co_r, 'Split Sven'),
    ('2e000000-0000-4000-8000-0000000007a8', co_r, 'Overlap Olga'),
    ('2e000000-0000-4000-8000-0000000007a9', co_r, 'Held Hanna'),
    ('2e000000-0000-4000-8000-0000000007aa', co_r, 'Hollow Hugo'),
    ('2e000000-0000-4000-8000-0000000007ab', co_r, 'Kept Karl'),
    ('2e000000-0000-4000-8000-0000000007ac', co_r, 'Tip Tina'),
    ('2e000000-0000-4000-8000-0000000007ad', co_r, 'Zero Zack'),
    ('2e000000-0000-4000-8000-0000000007ae', co_r, 'Under Uwe'),
    ('2e000000-0000-4000-8000-0000000007af', co_r, 'Copy Cora');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  SELECT co_r, 'reidey', k, ('2e000000-0000-4000-8000-0000000007a' || s)::uuid, 'linked', now()
    FROM (VALUES ('7001', '1'), ('7002', '2'), ('7003', '3'), ('7004', '4'), ('7005', '5'), ('7006', '6'),
                 ('7007', '7'), ('7008', '8'), ('7009', '9'), ('7010', 'a'), ('7011', 'b'),
                 ('7012', 'c'), ('7013', 'd'), ('7014', 'e'), ('7015', 'f')) v(k, s);

  -- Stored Uber rows.
  INSERT INTO _rp_ids VALUES
    ('erik_u',  _rp_inc(co_r, '7001', 'Exact Erik', 'umsatz', 30.00, m0, m0 + 6)),
    ('erik_t',  _rp_inc(co_r, '7001', 'Exact Erik', 'trinkgeld', 3.00, m0, m0 + 6)),
    ('mia_u',   _rp_inc(co_r, '7002', 'Missing Mia', 'umsatz', 30.00, m0, m0 + 6)),
    ('ella_u',  _rp_inc(co_r, '7003', 'Extra Ella', 'umsatz', 20.00, m0, m0 + 6)),
    ('lars_u',  _rp_inc(co_r, '7004', 'Lost Lars', 'umsatz', 20.00, m0, m0 + 6)),
    ('lars_b',  _rp_inc(co_r, '7004', 'Lost Lars', 'bargeld', 5.00, m0, m0 + 6)),
    ('emil_0',  _rp_inc(co_r, '7005', 'Empty Emil', 'umsatz', 12.00, m0, m0)),
    ('emil_1',  _rp_inc(co_r, '7005', 'Empty Emil', 'umsatz', 9.00, m0 + 1, m0 + 1)),
    ('dora_0',  _rp_inc(co_r, '7006', 'Drop Dora', 'umsatz', 50.00, m0, m0)),
    ('dora_7',  _rp_inc(co_r, '7006', 'Drop Dora', 'umsatz', 40.00, m0 + 7, m0 + 7)),
    ('sven_a',  _rp_inc(co_r, '7007', 'Split Sven', 'umsatz', 25.00, m0, m0 + 2)),
    ('sven_b',  _rp_inc(co_r, '7007', 'Split Sven', 'umsatz', 15.00, m0 + 3, m0 + 6)),
    ('olga_a',  _rp_inc(co_r, '7008', 'Overlap Olga', 'umsatz', 20.00, m0, m0 + 3)),
    ('olga_b',  _rp_inc(co_r, '7008', 'Overlap Olga', 'umsatz', 20.00, m0 + 2, m0 + 5)),
    ('olga_6',  _rp_inc(co_r, '7008', 'Overlap Olga', 'umsatz', 4.00, m0 + 6, m0 + 6)),
    ('hanna_u', _rp_inc(co_r, '7009', 'Held Hanna', 'umsatz', 30.00, m0, m0 + 6)),
    ('hugo_2',  _rp_inc(co_r, '7010', 'Hollow Hugo', 'umsatz', 8.00, m0 + 2, m0 + 2)),
    ('karl_a',  _rp_inc(co_r, '7011', 'Kept Karl', 'umsatz', 6.00, m0 - 3, m0 + 3)),
    ('karl_b',  _rp_inc(co_r, '7011', 'Kept Karl', 'umsatz', 20.00, m0 + 2, m0 + 6)),
    ('tina_u',  _rp_inc(co_r, '7012', 'Tip Tina', 'umsatz', 9.00, m0 + 1, m0 + 1)),
    ('tina_t',  _rp_inc(co_r, '7012', 'Tip Tina', 'trinkgeld', 2.00, m0 + 1, m0 + 1)),
    ('zack_u',  _rp_inc(co_r, '7013', 'Zero Zack', 'umsatz', 9.00, m0 + 1, m0 + 1)),
    ('zack_t',  _rp_inc(co_r, '7013', 'Zero Zack', 'trinkgeld', 0.00, m0 + 1, m0 + 1)),
    ('uwe_w',   _rp_inc(co_r, '7014', 'Under Uwe', 'umsatz', 20.00, m0, m0 + 6)),
    ('uwe_1u',  _rp_inc(co_r, '7014', 'Under Uwe', 'umsatz', 4.00, m0 + 1, m0 + 1)),
    ('uwe_1t',  _rp_inc(co_r, '7014', 'Under Uwe', 'trinkgeld', 3.00, m0 + 1, m0 + 1)),
    ('cora_2u', _rp_inc(co_r, '7015', 'Copy Cora', 'umsatz', 5.00, m0 + 2, m0 + 2)),
    ('cora_2t', _rp_inc(co_r, '7015', 'Copy Cora', 'trinkgeld', 1.00, m0 + 2, m0 + 2));

  -- Hand-typed rows, each equal to Uber's staged week for that driver.
  INSERT INTO _rp_ids VALUES
    ('hanna_hand', _rp_hand(co_r, 'Held Hanna', 'umsatz', 20.00, w1)),
    ('hugo_hand',  _rp_hand(co_r, 'Hollow Hugo', 'umsatz', 7.00, w1)),
    ('cora_hand',  _rp_hand(co_r, 'Copy Cora', 'umsatz', 6.00, w1));

  -- What Reidey says, day by day. 7005 and 7010 are reported with no figure
  -- on m0 and m0 + 2.
  INSERT INTO _rp_data VALUES
    (co_r, m0, jsonb_build_array(
       _rp_row('7001', 'umsatz', '10.00', m0), _rp_row('7001', 'trinkgeld', '1.00', m0),
       _rp_row('7002', 'umsatz', '10.00', m0),
       _rp_row('7003', 'umsatz', '10.00', m0), _rp_row('7003', 'trinkgeld', '2.00', m0),
       _rp_row('7004', 'umsatz', '10.00', m0),
       _rp_row('7006', 'umsatz', '20.00', m0),
       _rp_row('7007', 'umsatz', '10.00', m0),
       _rp_row('7008', 'umsatz', '5.00', m0),
       _rp_row('7009', 'umsatz', '10.00', m0),
       _rp_row('7014', 'umsatz', '10.00', m0)),
     '["7001", "7002", "7003", "7004", "7005", "7006", "7007", "7008", "7009", "7014"]'),
    (co_r, m0 + 1, jsonb_build_array(
       _rp_row('7001', 'umsatz', '10.00', m0 + 1), _rp_row('7001', 'trinkgeld', '1.00', m0 + 1),
       _rp_row('7002', 'umsatz', '10.00', m0 + 1),
       _rp_row('7003', 'umsatz', '10.00', m0 + 1),
       _rp_row('7004', 'umsatz', '10.00', m0 + 1),
       _rp_row('7005', 'umsatz', '11.00', m0 + 1),
       _rp_row('7007', 'umsatz', '10.00', m0 + 1),
       _rp_row('7008', 'umsatz', '5.00', m0 + 1),
       _rp_row('7009', 'umsatz', '10.00', m0 + 1),
       _rp_row('7012', 'umsatz', '10.00', m0 + 1),
       _rp_row('7013', 'umsatz', '10.00', m0 + 1),
       _rp_row('7014', 'umsatz', '10.00', m0 + 1)),
     '["7001", "7002", "7003", "7004", "7005", "7007", "7008", "7009", "7012", "7013", "7014"]'),
    (co_r, m0 + 2, jsonb_build_array(
       _rp_row('7001', 'umsatz', '10.00', m0 + 2), _rp_row('7001', 'trinkgeld', '1.00', m0 + 2),
       _rp_row('7008', 'umsatz', '5.00', m0 + 2),
       _rp_row('7011', 'umsatz', '10.00', m0 + 2),
       _rp_row('7015', 'umsatz', '6.00', m0 + 2)),
     '["7001", "7008", "7010", "7011", "7015"]'),
    (co_r, m0 + 3, jsonb_build_array(
       _rp_row('7007', 'umsatz', '10.00', m0 + 3),
       _rp_row('7008', 'umsatz', '5.00', m0 + 3),
       _rp_row('7010', 'umsatz', '7.00', m0 + 3)),
     '["7007", "7008", "7010"]'),
    (co_r, m0 + 4, jsonb_build_array(
       _rp_row('7007', 'umsatz', '10.00', m0 + 4),
       _rp_row('7008', 'umsatz', '5.00', m0 + 4),
       _rp_row('7011', 'umsatz', '10.00', m0 + 4)),
     '["7007", "7008", "7011"]'),
    (co_r, m0 + 5, jsonb_build_array(
       _rp_row('7008', 'umsatz', '5.00', m0 + 5),
       _rp_row('7011', 'umsatz', '10.00', m0 + 5)),
     '["7008", "7011"]'),
    (co_r, m0 + 6, jsonb_build_array(_rp_row('7008', 'umsatz', '6.00', m0 + 6)), '["7008"]'),
    (co_r, m0 + 7, jsonb_build_array(_rp_row('7006', 'umsatz', '30.00', m0 + 7)), '["7006"]');

  INSERT INTO _rp_snap SELECT i.id, to_jsonb(i) FROM income i WHERE i.company_id = co_r;
END $$;

-- ─── 1. who may call what ───────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _rp_rec('no API role may run the guard''s rule',
    (SELECT coalesce(string_agg(r, ','), 'none') FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r
      WHERE has_function_privilege(r, 'app_private.uber_history_replacement_problem(jsonb, jsonb, jsonb)', 'EXECUTE')),
    'none');
  PERFORM _rp_rec('only the job reads the report',
    (SELECT string_agg(r || '=' || has_function_privilege(r, 'public.uber_history_report(uuid)', 'EXECUTE')::text, ','
                       ORDER BY r) FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) r),
    'anon=false,authenticated=false,service_role=true');
  PERFORM _rp_rec('anon is refused the report',
    _rp_call('anon', $q$SELECT uber_history_report('c0000000-0000-4000-8000-0000000000f3')::text$q$), 'ERR 42501%', true);
END $$;

-- ─── 2. the guard's rule, case by case ─────────────────────────────────────

DO $$
DECLARE
  v_sql constant text := 'SELECT coalesce(app_private.uber_history_replacement_problem(%L::jsonb, %L::jsonb, %L::jsonb), ''ok'')';
BEGIN
  PERFORM _rp_rec('a removed weekly row matched to the cent by its days, a removed day by its day: no problem',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]',
      '[{"key":"k","day":"2026-11-30","type":"umsatz","cents":500}]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":10.00},{"key":"k","day":"2026-11-25","type":"umsatz","amount":20.00},{"key":"k","day":"2026-11-30","type":"umsatz","amount":4.00}]')),
    'ok');
  PERFORM _rp_rec('a day short of the weekly row: span_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]', '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":20.00}]')),
    'span_sum');
  PERFORM _rp_rec('a type on the stored side only: span_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000},{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"bargeld","cents":500}]', '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":30.00}]')),
    'span_sum');
  PERFORM _rp_rec('a day of another driver does not stand in for the weekly row: span_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz","cents":3000}]', '[]',
      '[{"key":"j","day":"2026-11-23","type":"umsatz","amount":30.00}]')),
    'span_sum');
  PERFORM _rp_rec('a day outside the span does not stand in for it: span_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-25","type":"umsatz","cents":3000}]', '[]',
      '[{"key":"k","day":"2026-11-26","type":"umsatz","amount":30.00}]')),
    'span_sum');
  PERFORM _rp_rec('two spans whose errors cancel: span_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-25","type":"umsatz","cents":2500},{"key":"k","s":"2026-11-26","e":"2026-11-29","type":"umsatz","cents":1500}]', '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":20.00},{"key":"k","day":"2026-11-26","type":"umsatz","amount":20.00}]')),
    'span_sum');
  PERFORM _rp_rec('two overlapping spans that each match alone: key_sum',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-26","type":"umsatz","cents":2000},{"key":"k","s":"2026-11-25","e":"2026-11-28","type":"umsatz","cents":2000}]', '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-24","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-25","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-26","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-27","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-28","type":"umsatz","amount":5.00}]')),
    'key_sum');
  PERFORM _rp_rec('a removed day with no row of its own: day_not_replaced',
    _rp_call('owner', format(v_sql, '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500}]',
      '[{"key":"k","day":"2026-11-24","type":"umsatz","amount":5.00}]')),
    'day_not_replaced');
  PERFORM _rp_rec('a removed day another driver''s row cannot replace: day_not_replaced',
    _rp_call('owner', format(v_sql, '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500}]',
      '[{"key":"j","day":"2026-11-23","type":"umsatz","amount":5.00}]')),
    'day_not_replaced');
  PERFORM _rp_rec('a removed day''s tip with a figure that got no tip row: type_not_replaced',
    _rp_call('owner', format(v_sql, '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":200}]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":5.00}]')),
    'type_not_replaced');
  PERFORM _rp_rec('a removed day''s type that sums to 0 may go: no problem',
    _rp_call('owner', format(v_sql, '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":200},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":-200}]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":6.00}]')),
    'ok');
  PERFORM _rp_rec('a tip row of another day does not stand in: type_not_replaced',
    _rp_call('owner', format(v_sql, '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","cents":500},{"key":"k","day":"2026-11-23","type":"trinkgeld","cents":200}]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":5.00},{"key":"k","day":"2026-11-24","type":"trinkgeld","amount":2.00}]')),
    'type_not_replaced');
  PERFORM _rp_rec('a field the comparison cannot read: malformed',
    _rp_call('owner', format(v_sql,
      '[{"key":"k","s":"2026-11-23","e":"2026-11-29","type":"umsatz"}]', '[]',
      '[{"key":"k","day":"2026-11-23","type":"umsatz","amount":30.00}]')),
    'malformed');
  PERFORM _rp_rec('a list that is not an array is a broken contract',
    _rp_call('owner', format(v_sql, '{}', '[]', '[]')), 'ERR 22023%', true);
END $$;

-- ─── 3. the report before the yes ──────────────────────────────────────────

DO $$
DECLARE
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f3';
  v_r text;
BEGIN
  PERFORM _rp_rec('the plan is measured and every day stages', _rp_prepare(co_r, _rp_m0()), '0');
  v_r := _rp_report(co_r);
  PERFORM _rp_rec('the plan waits for the yes', _rp_jx(v_r, 'phase'), 'wait_approval');
  PERFORM _rp_rec('weekly rows held because Uber''s days do not sum to them',
    _rp_jx(v_r, 'multi_day_held_sum_differs'), '9');
  PERFORM _rp_rec('their stored and Uber''s cents, in total',
    _rp_jx(v_r, 'sum_differs_stored_cents') || ' ' || _rp_jx(v_r, 'sum_differs_uber_cents'), '17500 14200');
  PERFORM _rp_rec('their stored cents per type',
    _rp_jx(v_r, 'preview.cents_sum_differs_stored.umsatz') || ' ' || _rp_jx(v_r, 'preview.cents_sum_differs_stored.aktionen') || ' '
      || _rp_jx(v_r, 'preview.cents_sum_differs_stored.trinkgeld') || ' ' || _rp_jx(v_r, 'preview.cents_sum_differs_stored.bargeld'),
    '17000 0 0 500');
  PERFORM _rp_rec('Uber''s cents per type over the same days',
    _rp_jx(v_r, 'preview.cents_sum_differs_uber.umsatz') || ' ' || _rp_jx(v_r, 'preview.cents_sum_differs_uber.aktionen') || ' '
      || _rp_jx(v_r, 'preview.cents_sum_differs_uber.trinkgeld') || ' ' || _rp_jx(v_r, 'preview.cents_sum_differs_uber.bargeld'),
    '14000 0 200 0');
  PERFORM _rp_rec('driver-weeks held by the sum rule',
    _rp_jx(v_r, 'preview.driver_weeks_sum_differs'), '6');
  PERFORM _rp_rec('weekly rows converted: the exact match and the one beside a kept row',
    _rp_jx(v_r, 'preview.multi_day_converted'), '3');
  PERFORM _rp_rec('a day reported with no figure is kept and counted',
    _rp_jx(v_r, 'driver_days_kept_reported_empty'), '1');
  PERFORM _rp_rec('a day that would lose a type with a figure is kept and counted',
    _rp_jx(v_r, 'driver_days_kept_type_missing'), '1');
  PERFORM _rp_rec('the changed days and their cents before and after',
    _rp_jx(v_r, 'changed_driver_days') || ' ' || _rp_jx(v_r, 'changed_cents_before') || ' ' || _rp_jx(v_r, 'changed_cents_after'),
    '4 10800 7100');
  PERFORM _rp_rec('the largest fall is the largest of the weeks'', not their sum',
    _rp_jx(v_r, 'largest_drop_cents') || ' ' || _rp_jx(v_r, 'preview.largest_drop_cents'), '3000 3000');
  PERFORM _rp_rec('the two hand-typed copies are held, not removed',
    _rp_jx(v_r, 'hand_held.not_rebuilt.groups') || ' ' || _rp_jx(v_r, 'hand_held.not_rebuilt.cents') || ' '
      || _rp_jx(v_r, 'hand_copy_rows'),
    '3 3300 0');
  PERFORM _rp_rec('the report names no driver, no key and no row',
    (SELECT count(*)::text FROM unnest(ARRAY['Erik', 'Mia', 'Ella', 'Lars', 'Emil', 'Dora', 'Sven', 'Olga', 'Hanna',
                                             'Hugo', 'Karl', 'Tina', 'Zack', 'Uwe', 'Cora', '7001', '7005', '7008',
                                             '7011', '7012', '7015', '2e000000']) w
      WHERE strpos(v_r, w) > 0), '0');
  PERFORM _rp_rec('the report wrote nothing',
    (SELECT count(*)::text FROM income i JOIN _rp_snap s ON s.id = i.id WHERE to_jsonb(i) = s.j)
      || ' ' || (SELECT count(*) FROM income WHERE company_id = 'c0000000-0000-4000-8000-0000000000f3')::text,
    (SELECT count(*)::text || ' ' || count(*)::text FROM _rp_snap));
  INSERT INTO _rp_applied VALUES (0, v_r::jsonb);
END $$;

-- ─── 4. the guard fires when the selection is made to choose wrongly ───────

DO $$
DECLARE
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f3';
  v_n  text := (SELECT count(*)::text FROM _rp_snap);
  v_same constant text := 'SELECT count(*)::text FROM income i JOIN _rp_snap s ON s.id = i.id WHERE to_jsonb(i) = s.j';
  v_out text;
BEGIN
  PERFORM _rp_rec('the yes is recorded',
    _rp_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'owner yes 01.12 (kit)')->>'ok'$q$, co_r)), 'true');

  -- (b) A reported day with no figure chosen for clearing.
  PERFORM _rp_rec('mutation b: a reported day with no figure is chosen',
    _rp_mutate(E'     WHERE p.reported\n       AND EXISTS (SELECT 1 FROM inc n WHERE n.key = p.key AND n.day = p.day)\n',
               E'     WHERE p.reported\n'), 'mutated');
  PERFORM _rp_rec('the guard refuses it: day_not_replaced, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (day_not_replaced)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation b moved nothing', v_out, v_n);
  PERFORM _rp_rec('mutation b undone', _rp_restore(), 'true');

  -- (c) A day that would lose a type chosen for replacing.
  PERFORM _rp_rec('mutation c: a day that would lose a type is chosen',
    _rp_mutate(E'       AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = p.key AND t.day = p.day)\n', ''), 'mutated');
  PERFORM _rp_rec('the guard refuses it: type_not_replaced, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (type_not_replaced)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation c moved nothing', v_out, v_n);
  PERFORM _rp_rec('mutation c undone', _rp_restore(), 'true');

  -- (d) A day that would lose a type counted towards a weekly row's sum.
  PERFORM _rp_rec('mutation d: a weekly row is summed over a day that would lose a type',
    _rp_mutate(E'       AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = c.key AND t.day = w.day)\n', ''), 'mutated');
  PERFORM _rp_rec('the guard refuses it: span_sum, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (span_sum)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation d moved nothing', v_out, v_n);
  PERFORM _rp_rec('mutation d undone', _rp_restore(), 'true');

  -- (a, span) Every weekly row declared a match.
  PERFORM _rp_rec('mutation a-span: every weekly row declared a match',
    _rp_mutate('NOT EXISTS (SELECT 1 FROM mtype t WHERE t.key = c.key AND t.stored IS DISTINCT FROM t.uber) AS ok',
               'true AS ok'), 'mutated');
  PERFORM _rp_rec('the guard refuses every weekly row declared a match: span_sum, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (span_sum)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation a-span moved nothing, the hand-typed copies included', v_out || ' '
    || (SELECT count(*)::text FROM app_private.uber_history_hand_archive WHERE company_id = co_r), v_n || ' 0');
  PERFORM _rp_rec('mutation a-span undone', _rp_restore(), 'true');

  -- (a, key) Spans compared alone, never the key as a whole.
  PERFORM _rp_rec('mutation a-key: the key as a whole is not compared',
    _rp_mutate(E'    UNION\n    SELECT DISTINCT c.key, NULL::date, NULL::date FROM mcand c\n', ''), 'mutated');
  PERFORM _rp_rec('the guard refuses it: key_sum, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (key_sum)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation a-key moved nothing', v_out, v_n);
  PERFORM _rp_rec('mutation a-key undone', _rp_restore(), 'true');

  -- (0) The read before the delete no longer bounded by the delete's ids.
  PERFORM _rp_rec('mutation count: the read before the weekly delete is widened',
    _rp_mutate(E'                 AND i.id = ANY (v_multi_ids)\n                 FOR UPDATE) g;',
               E'                 FOR UPDATE) g;'), 'mutated');
  PERFORM _rp_rec('the guard refuses it: count, the week rolled back',
    _rp_apply(co_r), 'ERR P0001 replacement_mismatch: a replacement did not match what it replaced (count)');
  EXECUTE v_same INTO v_out;
  PERFORM _rp_rec('mutation count moved nothing', v_out, v_n);
  PERFORM _rp_rec('mutation count undone', _rp_restore(), 'true');
END $$;

-- ─── 5. week one, applied ──────────────────────────────────────────────────

DO $$
DECLARE
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f3';
  m0 date := _rp_m0();
  v_r text;
  v_w jsonb;
BEGIN
  v_r := _rp_apply(co_r);
  v_w := CASE WHEN v_r LIKE '{%' THEN (v_r::jsonb)->'week' ELSE '{}'::jsonb END;
  PERFORM _rp_rec('week one applies', _rp_jx(v_r, 'ok') || ' ' || (v_w->>'monday'), 'true ' || m0::text);
  INSERT INTO _rp_applied VALUES (1, v_w);

  PERFORM _rp_rec('what week one did: converted, deleted, inserted',
    (v_w->>'multi_day_converted') || ' ' || (v_w->>'rows_deleted') || ' ' || (v_w->>'rows_inserted'), '3 7 11');
  PERFORM _rp_rec('what week one kept, by reason',
    (v_w#>>'{multi_day_kept,sum_differs}') || ' ' || (v_w#>>'{multi_day_kept,manual_rows}') || ' '
      || (v_w#>>'{multi_day_kept,span_not_staged}'), '9 1 1');

  PERFORM _rp_rec('the exact match: both weekly rows out, six day rows in',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id WHERE k.label IN ('erik_u', 'erik_t')) || ' '
      || (SELECT string_agg(type || '=' || n, ',' ORDER BY type) FROM (
            SELECT type, count(*)::text || '/' || sum(amount)::text AS n FROM income
             WHERE company_id = co_r AND source_driver_key = '7001' AND source_period_start = source_period_end
             GROUP BY type) x),
    '0 trinkgeld=3/3.00,umsatz=3/30.00');
  PERFORM _rp_rec('every weekly row the sum rule held is the very row it was',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('mia_u', 'ella_u', 'lars_u', 'lars_b', 'sven_a', 'sven_b', 'olga_a', 'olga_b', 'uwe_w')
        AND to_jsonb(i) = s.j),
    '9');
  PERFORM _rp_rec('a held driver-span gets none of Uber''s day rows',
    (SELECT count(*)::text FROM income WHERE company_id = co_r AND source = 'uber'
        AND source_period_start = source_period_end AND source_driver_key IN ('7002', '7003', '7004', '7007', '7008')
        AND id <> (SELECT k.id FROM _rp_ids k WHERE k.label = 'olga_6')),
    '0');
  PERFORM _rp_rec('a held driver''s day outside its weekly rows is the very row it was, though Uber changed it',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label = 'olga_6' AND to_jsonb(i) = s.j),
    '1');
  PERFORM _rp_rec('the day reported with no figure keeps its row; the changed day is replaced',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label = 'emil_0' AND to_jsonb(i) = s.j) || ' '
      || (SELECT string_agg(source_period_start::text || '=' || amount::text, ',' ORDER BY source_period_start)
            FROM income WHERE company_id = co_r AND source_driver_key = '7005'),
    format('1 %s=12.00,%s=11.00', m0, m0 + 1));
  PERFORM _rp_rec('the hand-typed copy beside a weekly row that does not match stays, with that row',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('hanna_u', 'hanna_hand') AND to_jsonb(i) = s.j), '2');
  PERFORM _rp_rec('the hand-typed copy beside a reported day with no figure stays, and so does the week',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('hugo_2', 'hugo_hand') AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_r AND source_driver_key = '7010'), '2 1');
  PERFORM _rp_rec('a day that would lose a type with a figure: its rows the very rows they were, nothing written',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('tina_u', 'tina_t') AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_r AND source_driver_key = '7012'),
    '2 2');
  PERFORM _rp_rec('the week counts that day as kept for a missing type',
    v_w->>'driver_days_kept_type_missing', '1');
  PERFORM _rp_rec('a type summing to 0 goes, and the day is replaced by Uber''s',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id WHERE k.label IN ('zack_u', 'zack_t')) || ' '
      || (SELECT string_agg(type || '=' || amount::text, ',' ORDER BY type)
            FROM income WHERE company_id = co_r AND source_driver_key = '7013'),
    '0 umsatz=10.00');
  PERFORM _rp_rec('a weekly row over a day that would lose a type is held, and so is the day',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('uwe_w', 'uwe_1u', 'uwe_1t') AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_r AND source_driver_key = '7014'),
    '3 3');
  PERFORM _rp_rec('a hand-typed copy beside a day that would lose a type stays, and so does the day',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label IN ('cora_2u', 'cora_2t', 'cora_hand') AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income WHERE company_id = co_r AND source_driver_key = '7015'),
    '3 2');
  PERFORM _rp_rec('nothing was archived',
    (SELECT count(*)::text FROM app_private.uber_history_hand_archive WHERE company_id = co_r), '0');
  PERFORM _rp_rec('beside a kept weekly row: the kept row stays, the other converts on the days it leaves',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label = 'karl_a' AND to_jsonb(i) = s.j) || ' '
      || (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id WHERE k.label = 'karl_b') || ' '
      || (SELECT string_agg(source_period_start::text || '=' || amount::text, ',' ORDER BY source_period_start)
            FROM income WHERE company_id = co_r AND source_driver_key = '7011' AND source_period_start = source_period_end),
    format('1 0 %s=10.00,%s=10.00', m0 + 4, m0 + 5));
  PERFORM _rp_rec('week one''s changed days, cents before and after, and its largest fall',
    (v_w->>'changed_days') || ' ' || (v_w#>>'{cents_changed_before,umsatz}') || ' ' || (v_w#>>'{cents_changed_after,umsatz}')
      || ' ' || (v_w->>'largest_drop_cents'), '3 6800 4100 3000');
  PERFORM _rp_rec('the week''s answer names no driver, no key and no row',
    (SELECT count(*)::text FROM unnest(ARRAY['Erik', 'Mia', 'Ella', 'Lars', 'Emil', 'Dora', 'Sven', 'Olga', 'Hanna',
                                             'Hugo', 'Karl', 'Tina', 'Zack', 'Uwe', 'Cora', '7001', '7005', '7008',
                                             '7011', '7012', '7015', '2e000000']) w
      WHERE strpos(v_r, w) > 0), '0');
END $$;

-- ─── 6. the rest of the plan, and the preview against what was done ────────

DO $$
DECLARE
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f3';
  m0 date := _rp_m0();
  v_r text;
  v_i integer := 1;
  v_pv jsonb := (SELECT res FROM _rp_applied WHERE n = 0);
BEGIN
  LOOP
    v_r := _rp_apply(co_r);
    v_i := v_i + 1;
    IF v_r LIKE '{"ok": true%' AND (v_r::jsonb) ? 'week' THEN
      INSERT INTO _rp_applied VALUES (v_i, (v_r::jsonb)->'week');
    END IF;
    EXIT WHEN v_r NOT LIKE '{"ok": true%' OR _rp_jx(v_r, 'finished') = 'true' OR v_i >= 6;
  END LOOP;
  PERFORM _rp_rec('the plan finishes', _rp_jx(v_r, 'ok') || ' ' || _rp_jx(v_r, 'finished'), 'true true');
  PERFORM _rp_rec('week two replaced the smaller fall',
    (SELECT (res->>'changed_days') || ' ' || (res->>'largest_drop_cents') FROM _rp_applied WHERE res->>'monday' = (m0 + 7)::text)
      || ' ' || (SELECT amount::text FROM income WHERE company_id = co_r AND source_driver_key = '7006' AND source_period_start = m0 + 7),
    '1 1000 30.00');
  PERFORM _rp_rec('the preview was what the weeks then did: held, changed and the largest fall',
    (SELECT sum((res#>>'{multi_day_kept,sum_differs}')::int)::text || ' ' || sum((res->>'changed_days')::int)::text || ' '
            || sum((res#>>'{cents_changed_before,umsatz}')::bigint)::text || ' ' || sum((res#>>'{cents_changed_after,umsatz}')::bigint)::text || ' '
            || max((res->>'largest_drop_cents')::bigint)::text || ' ' || sum((res->>'driver_days_kept_reported_empty')::int)::text
            || ' ' || sum((res->>'driver_days_kept_type_missing')::int)::text
       FROM _rp_applied WHERE n > 0),
    (v_pv->>'multi_day_held_sum_differs') || ' ' || (v_pv->>'changed_driver_days') || ' ' || (v_pv->>'changed_cents_before') || ' '
      || (v_pv->>'changed_cents_after') || ' ' || (v_pv->>'largest_drop_cents') || ' ' || (v_pv->>'driver_days_kept_reported_empty')
      || ' ' || (v_pv->>'driver_days_kept_type_missing'));
  PERFORM _rp_rec('the preview was what the weeks then did: rows and cents',
    (SELECT sum((res->>'rows_deleted')::int)::text || '/' || sum((res->>'rows_inserted')::int)::text || '/'
            || sum((res#>>'{cents_deleted,umsatz}')::bigint)::text || '/' || sum((res#>>'{cents_inserted,umsatz}')::bigint)::text
       FROM _rp_applied WHERE n > 0),
    (v_pv#>>'{preview,rows_deleted}') || '/' || (v_pv#>>'{preview,rows_inserted}') || '/'
      || (v_pv#>>'{preview,cents_deleted,umsatz}') || '/' || (v_pv#>>'{preview,cents_inserted,umsatz}'));
  PERFORM _rp_rec('after everything, every row the rules held is the very row it was',
    (SELECT count(*)::text FROM income i JOIN _rp_ids k ON k.id = i.id JOIN _rp_snap s ON s.id = i.id
      WHERE k.label NOT IN ('erik_u', 'erik_t', 'emil_1', 'dora_0', 'dora_7', 'karl_b', 'zack_u', 'zack_t')
        AND to_jsonb(i) = s.j),
    (SELECT (count(*) - 8)::text FROM _rp_ids));
  PERFORM _rp_rec('the week function is the migration''s own text',
    (pg_get_functiondef('app_private.uber_history_week(uuid, date, boolean)'::regprocedure) = (SELECT def FROM _rp_def))::text,
    'true');
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _rp_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _rp_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history replacement: % of % probes failed, first #%', v_bad, v_all,
      (SELECT min(n) FROM _rp_out WHERE NOT matched);
  END IF;
  RAISE NOTICE 'uber history replacement: all % probes matched', v_all;
END $$;

ROLLBACK;
