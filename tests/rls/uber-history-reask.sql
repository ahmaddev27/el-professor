-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: an incomplete day is asked again, and a week applies only as
--  it was approved (20261201120000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  One company that already holds Uber rows, so applying waits for the yes.
--  Three days come back refused when the plan is first staged:
--
--    week one    9003  a stored day Uber changed: the week moves. Its refused
--                      day is asked again after the yes and refused again,
--                      so the week's slice is the one approved: it applies.
--    week two    9001  a weekly row over a refused day: kept, the week moves
--                      nothing when approved. The day comes back complete
--                      after the yes, so the week now moves: held.
--    week three  9002  a stored day Uber changed: the week moves. Its refused
--                      day comes back complete after the yes with a new
--                      figure, so the slice is not the one approved: held.
--
--  Then the plan is back in wait_approval, a day of the applied week cannot be
--  staged again, a second yes applies both held weeks and finishes the plan,
--  and the backfill of approvals recorded before this release is called on a
--  second company.
--
--  Inside one transaction now() does not move, so "an hour later" is written
--  as a `pulled_at` or `examined_at` moved back by hand, as the owner.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `3e` so a failure names a row.

BEGIN;

CREATE OR REPLACE FUNCTION _rk_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
END $$;

-- A scalar, or `ERR <state> <hint>: <message>`.
CREATE OR REPLACE FUNCTION _rk_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text; v_msg text;
BEGIN
  IF p_who <> 'owner' THEN
    PERFORM _rk_as(p_who);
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

CREATE TEMP SEQUENCE _rk_n;
CREATE TEMP TABLE _rk_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _rk_rec(p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_rk_n');
BEGIN
  v_ok := coalesce(CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END, false);
  INSERT INTO _rk_out VALUES (v_n, p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _rk_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

-- Week one's Monday: weeks one to three lie well before the morning's window,
-- and the range holds more than one batch of days (35 at least).
CREATE OR REPLACE FUNCTION _rk_m0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_rk_morning() - 35)::timestamp)::date
$$;

CREATE OR REPLACE FUNCTION _rk_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_json LIKE '{%' THEN p_json::jsonb #>> string_to_array(p_path, '.') ELSE p_json END
$$;

CREATE OR REPLACE FUNCTION _rk_row(p_ext text, p_type text, p_amount text, p_day date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

CREATE OR REPLACE FUNCTION _rk_inc(p_co uuid, p_key text, p_name text, p_type text, p_amount numeric,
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

CREATE OR REPLACE FUNCTION _rk_svc(p_sql text) RETURNS text
LANGUAGE sql AS $$ SELECT _rk_call('service', p_sql) $$;

CREATE OR REPLACE FUNCTION _rk_state(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _rk_svc(format('SELECT uber_history_state(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _rk_report(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _rk_svc(format('SELECT uber_history_report(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _rk_apply(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _rk_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', p_co)) $$;

-- Stages one day as the job does: complete with Reidey's rows, or refused.
CREATE OR REPLACE FUNCTION _rk_stage(p_co uuid, p_day date, p_rows jsonb, p_reported jsonb, p_complete boolean)
RETURNS text
LANGUAGE sql AS $$
  SELECT _rk_svc(format(
    'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, %L::boolean)::text',
    p_co, p_day, p_rows::text, p_reported::text, p_complete))
$$;

-- The day's staged row as the owner reads it: complete, rows, seconds before now().
CREATE OR REPLACE FUNCTION _rk_day(p_co uuid, p_day date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT d.complete::text || '/' || jsonb_array_length(d.rows)::text || '/'
                          || extract(epoch FROM now() - d.pulled_at)::bigint::text
                     FROM app_private.uber_history_days d WHERE d.company_id = p_co AND d.day = p_day), 'none')
$$;

CREATE OR REPLACE FUNCTION _rk_age(p_co uuid, p_day date, p_age interval) RETURNS void
LANGUAGE sql AS $$
  UPDATE app_private.uber_history_days d SET pulled_at = now() - p_age WHERE d.company_id = p_co AND d.day = p_day
$$;

CREATE OR REPLACE FUNCTION _rk_week(p_co uuid, p_monday date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT coalesce(w.approved_moves::text, '-') || '/' || coalesce(w.held_reason, '-') || '/'
                          || (w.applied_at IS NOT NULL)::text || '/' || w.restaged_after_apply::text
                     FROM app_private.uber_history_weeks w WHERE w.company_id = p_co AND w.monday = p_monday), 'none')
$$;

-- The days Reidey answers, by day. A day missing here is answered empty.
CREATE TEMP TABLE _rk_data (
  co uuid NOT NULL, day date NOT NULL, rows jsonb NOT NULL, reported jsonb NOT NULL,
  PRIMARY KEY (co, day)
);
-- The days Reidey refuses when the plan is first staged.
CREATE TEMP TABLE _rk_refused (co uuid NOT NULL, day date NOT NULL, PRIMARY KEY (co, day));

CREATE OR REPLACE FUNCTION _rk_prepare(p_co uuid, p_oldest date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; v_ans text; v_rows jsonb; v_rep jsonb;
BEGIN
  v_ans := _rk_state(p_co);
  IF v_ans NOT LIKE '{"ok": true%' THEN v_bad := v_bad + 1; END IF;
  v_ans := _rk_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                          p_co, '{}', p_oldest));
  IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'measure refused: %', v_ans; END IF;
  FOR v_n IN 0 .. (_rk_morning() - 1 - p_oldest) LOOP
    v_day := p_oldest + v_n;
    IF EXISTS (SELECT 1 FROM _rk_refused r WHERE r.co = p_co AND r.day = v_day) THEN
      v_ans := _rk_stage(p_co, v_day, '[]', '[]', false);
    ELSE
      SELECT x.rows, x.reported INTO v_rows, v_rep FROM _rk_data x WHERE x.co = p_co AND x.day = v_day;
      IF NOT FOUND THEN v_rows := '[]'; v_rep := '[]'; END IF;
      v_ans := _rk_stage(p_co, v_day, v_rows, v_rep, true);
    END IF;
    IF v_ans NOT LIKE '%"ok": true%' THEN
      v_bad := v_bad + 1;
      RAISE WARNING 'stage % refused: %', v_day, v_ans;
    END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

-- Applies until the plan finishes or goes back to wait_approval (twenty calls at most).
CREATE TEMP TABLE _rk_applied (round integer NOT NULL, n integer NOT NULL, res jsonb NOT NULL, PRIMARY KEY (round, n));

CREATE OR REPLACE FUNCTION _rk_apply_round(p_co uuid, p_round integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_n integer; v_ans text;
BEGIN
  FOR v_n IN 1 .. 20 LOOP
    v_ans := _rk_apply(p_co);
    IF v_ans NOT LIKE '{%' THEN RETURN v_ans; END IF;
    INSERT INTO _rk_applied VALUES (p_round, v_n, v_ans::jsonb);
    IF (v_ans::jsonb->>'ok') IS DISTINCT FROM 'true' THEN RETURN 'refused ' || (v_ans::jsonb->>'reason'); END IF;
    IF (v_ans::jsonb->>'finished') = 'true' THEN RETURN 'finished'; END IF;
    IF (v_ans::jsonb->>'reopened') = 'true' THEN RETURN 'reopened'; END IF;
  END LOOP;
  RETURN 'still applying';
END $$;

CREATE OR REPLACE FUNCTION _rk_outcome(p_round integer, p_monday date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_agg(a.res->>'outcome', ',' ORDER BY a.n), 'none')
    FROM _rk_applied a WHERE a.round = p_round AND (a.res->>'monday')::date = p_monday
$$;

-- One apply after a forged change to a week's approval, then everything is
-- rolled back. Answers the outcome for that week.
CREATE OR REPLACE FUNCTION _rk_forged(p_co uuid, p_monday date, p_update text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    EXECUTE p_update || format(' WHERE w.company_id = %L AND w.monday = %L', p_co, p_monday);
    v_out := _rk_apply(p_co);
    v_out := CASE WHEN v_out LIKE '{%' AND (v_out::jsonb->>'monday')::date = p_monday
                  THEN v_out::jsonb->>'outcome' ELSE 'other: ' || v_out END;
    RAISE EXCEPTION 'undo' USING ERRCODE = 'RK000';
  EXCEPTION WHEN SQLSTATE 'RK000' THEN NULL;
  END;
  RETURN v_out;
END $$;

CREATE TEMP TABLE _rk_ids (label text PRIMARY KEY, id uuid NOT NULL);
CREATE TEMP TABLE _rk_snap (id uuid PRIMARY KEY, j jsonb NOT NULL);

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
BEGIN
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (co, 'Test K (re-ask)', 'test-k-reask', 'approved', 'active', 'basic', 'active');
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co, 'reidey', md5('reask-k') || md5('k'), 'v1.reask.run');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('3e000000-0000-4000-8000-0000000009a1', co, 'Weekly Wanda'),
    ('3e000000-0000-4000-8000-0000000009a2', co, 'Late Lena'),
    ('3e000000-0000-4000-8000-0000000009a3', co, 'Changed Carl');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  SELECT co, 'reidey', k, ('3e000000-0000-4000-8000-0000000009a' || s)::uuid, 'linked', now()
    FROM (VALUES ('9001', '1'), ('9002', '2'), ('9003', '3')) v(k, s);

  INSERT INTO _rk_ids VALUES
    ('carl_1',  _rk_inc(co, '9003', 'Changed Carl', 'umsatz', 5.00, m0 + 1, m0 + 1)),
    ('wanda_w', _rk_inc(co, '9001', 'Weekly Wanda', 'umsatz', 70.00, m0 + 7, m0 + 13)),
    ('lena_15', _rk_inc(co, '9002', 'Late Lena', 'umsatz', 5.00, m0 + 15, m0 + 15));

  INSERT INTO _rk_data
  SELECT co, m0 + 7 + n, jsonb_build_array(_rk_row('9001', 'umsatz', '10.00', m0 + 7 + n)), '["9001"]'
    FROM generate_series(0, 6) n WHERE n <> 2;
  INSERT INTO _rk_data VALUES
    (co, m0 + 1, jsonb_build_array(_rk_row('9003', 'umsatz', '6.00', m0 + 1)), '["9003"]'),
    (co, m0 + 15, jsonb_build_array(_rk_row('9002', 'umsatz', '6.00', m0 + 15)), '["9002"]');
  INSERT INTO _rk_refused VALUES (co, m0 + 5), (co, m0 + 9), (co, m0 + 16);

  INSERT INTO _rk_snap SELECT i.id, to_jsonb(i) FROM income i WHERE i.company_id = co;
END $$;

-- ─── 1. staged with three refused days ─────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_s text;
BEGIN
  PERFORM _rk_rec('the plan is measured and every day stages', _rk_prepare(co, m0), '0');
  v_s := _rk_state(co);
  PERFORM _rk_rec('a company holding Uber rows waits for the yes', _rk_jx(v_s, 'phase'), 'wait_approval');
  PERFORM _rk_rec('three days are incomplete', _rk_jx(v_s, 'days_incomplete'), '3');
  PERFORM _rk_rec('a day refused in this run is not offered again in it', _rk_jx(v_s, 'next_stage_days'), '[]');
  PERFORM _rk_rec('... nor listed as a re-ask', _rk_jx(v_s, 'reask_days'), '[]');
  PERFORM _rk_rec('... nor counted as due', _rk_jx(v_s, 'days_reask_due'), '0');
END $$;

-- ─── 2. the hour, the order, the batch ─────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_s text; v_cap text; v_fp1 text; v_fp2 text;
BEGIN
  PERFORM _rk_age(co, m0 + 9, interval '59 minutes 59 seconds');
  v_s := _rk_state(co);
  PERFORM _rk_rec('a refused day one second short of the hour is not offered', _rk_jx(v_s, 'next_stage_days'), '[]');

  PERFORM _rk_age(co, m0 + 9, interval '1 hour');
  v_s := _rk_state(co);
  PERFORM _rk_rec('at the hour it is offered, while the plan waits for the yes',
    _rk_jx(v_s, 'next_stage_days'), format('["%s"]', m0 + 9));
  PERFORM _rk_rec('... listed with when it was staged', _rk_jx(v_s, 'reask_days.0.day'), (m0 + 9)::text);
  PERFORM _rk_rec('... and counted as due', _rk_jx(v_s, 'days_reask_due'), '1');

  -- A day never staged comes first, then the re-asks, the one staged longest
  -- ago first (20261201140000; this line read "oldest day first" until then).
  PERFORM _rk_age(co, m0 + 16, interval '3 hours');
  PERFORM _rk_age(co, m0 + 5, interval '2 hours');
  PERFORM _rk_age(co, m0 + 22, interval '5 hours');
  DELETE FROM app_private.uber_history_days d WHERE d.company_id = co AND d.day = m0 + 20;
  v_s := _rk_state(co);
  PERFORM _rk_rec('days never staged first, then the incomplete ones staged longest ago first; a complete day is never asked again',
    _rk_jx(v_s, 'next_stage_days'), format('["%s", "%s", "%s", "%s"]', m0 + 20, m0 + 16, m0 + 5, m0 + 9));
  PERFORM _rk_age(co, m0 + 22, interval '0');
  PERFORM _rk_rec('a missing day puts the plan back to staging', _rk_jx(v_s, 'phase'), 'stage');
  PERFORM _rk_rec('the day stages again', _rk_jx(_rk_stage(co, m0 + 20, '[]', '[]', true), 'ok'), 'true');

  -- The clock is not part of what is approved.
  v_fp1 := _rk_call('owner', format(
    'SELECT app_private.uber_history_fingerprint(%L::uuid, public.uber_history_report(%L::uuid))', co, co));
  PERFORM _rk_rec('the report counts the three due re-asks', _rk_jx(_rk_report(co), 'days_reask_due'), '3');
  PERFORM _rk_age(co, m0 + 5, interval '0');
  PERFORM _rk_age(co, m0 + 9, interval '0');
  PERFORM _rk_age(co, m0 + 16, interval '0');
  v_fp2 := _rk_call('owner', format(
    'SELECT app_private.uber_history_fingerprint(%L::uuid, public.uber_history_report(%L::uuid))', co, co));
  PERFORM _rk_rec('the fingerprint does not move when a re-ask falls due', (v_fp1 = v_fp2 AND v_fp1 ~ '^[0-9a-f]{64}$')::text, 'true');

  -- Thirty at most, new and re-asked together, and the new days are not the
  -- ones cut: the thirty oldest days are made due re-asks and every later day
  -- is never staged, inside a block that is rolled back.
  BEGIN
    UPDATE app_private.uber_history_days d
       SET complete = false, rows = '[]', reported = '[]', pulled_at = now() - interval '2 hours'
     WHERE d.company_id = co AND d.day < m0 + 30;
    DELETE FROM app_private.uber_history_days d WHERE d.company_id = co AND d.day >= m0 + 30;
    v_s := _rk_state(co);
    v_cap := jsonb_array_length(v_s::jsonb->'next_stage_days')::text || '/' || (v_s::jsonb->>'days_reask_due')
             || '/' || (v_s::jsonb#>>'{next_stage_days,0}')
             || '/' || (v_s::jsonb->'next_stage_days'->>(_rk_morning() - m0 - 30))
             || '/' || jsonb_array_length(v_s::jsonb->'reask_days')::text;
    RAISE EXCEPTION 'undo' USING ERRCODE = 'RK000';
  EXCEPTION WHEN SQLSTATE 'RK000' THEN NULL;
  END;
  PERFORM _rk_rec('thirty days a batch: every new day, then the oldest re-asks',
    v_cap, format('30/30/%s/%s/%s', m0 + 30, m0, 30 - (_rk_morning() - m0 - 30)));
  PERFORM _rk_rec('the batch probe left the days as they were', _rk_day(co, m0 + 7), 'true/1/0');

  -- Refused again: still incomplete, staged now, so the hour starts again.
  PERFORM _rk_age(co, m0 + 5, interval '2 hours');
  PERFORM _rk_rec('a re-ask refused again stages', _rk_jx(_rk_stage(co, m0 + 5, '[]', '[]', false), 'ok'), 'true');
  PERFORM _rk_rec('... stays incomplete with pulled_at moved forward', _rk_day(co, m0 + 5), 'false/0/0');
  PERFORM _rk_rec('... and is not offered again within the hour', _rk_jx(_rk_state(co), 'reask_days'), '[]');
END $$;

-- ─── 3. the yes stores what was approved, week by week ─────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_weeks integer := (SELECT count(*)::int FROM generate_series(_rk_m0(), _rk_morning() - 1, interval '7 days'));
BEGIN
  PERFORM _rk_rec('week two moves nothing while its day is refused',
    _rk_jx(_rk_svc(format('SELECT uber_history_report(%L::uuid)->''weeks''->1', co)), 'rows_inserted'), '0');
  PERFORM _rk_rec('root says yes',
    _rk_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'kit yes one')->>'ok'$q$, co)), 'true');
  PERFORM _rk_rec('one approval, open, with its fingerprint and every week',
    (SELECT count(*)::text || '/' || bool_and(a.closed_at IS NULL)::text || '/' || bool_and(a.fingerprint ~ '^[0-9a-f]{64}$')::text
            || '/' || min(a.weeks)::text
       FROM app_private.uber_history_approvals a WHERE a.company_id = co),
    format('1/true/true/%s', v_weeks));
  PERFORM _rk_rec('the plan names it',
    (SELECT (p.approval_id = a.id)::text FROM app_private.uber_history_plans p
       JOIN app_private.uber_history_approvals a ON a.company_id = p.company_id WHERE p.company_id = co), 'true');
  PERFORM _rk_rec('one week row per week of the report',
    (SELECT count(*)::text FROM app_private.uber_history_weeks w WHERE w.company_id = co AND w.approval_id IS NOT NULL),
    v_weeks::text);
  PERFORM _rk_rec('week one approved as moving', _rk_week(co, m0), 'true/-/false/0');
  PERFORM _rk_rec('week two approved as moving nothing', _rk_week(co, m0 + 7), 'false/-/false/0');
  PERFORM _rk_rec('week three approved as moving', _rk_week(co, m0 + 14), 'true/-/false/0');
  PERFORM _rk_rec('the stored hash is the hash of the week the report showed',
    (SELECT (w.approved_hash = app_private.uber_history_week_hash(co, app_private.uber_history_week(co, m0, false)))::text
       FROM app_private.uber_history_weeks w WHERE w.company_id = co AND w.monday = m0), 'true');
END $$;

-- ─── 4. the re-asks after the yes ──────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_s text;
BEGIN
  PERFORM _rk_age(co, m0 + 5, interval '61 minutes');
  PERFORM _rk_age(co, m0 + 9, interval '61 minutes');
  PERFORM _rk_age(co, m0 + 16, interval '61 minutes');
  v_s := _rk_state(co);
  PERFORM _rk_rec('an approved plan still offers its due re-asks',
    _rk_jx(v_s, 'next_stage_days'), format('["%s", "%s", "%s"]', m0 + 5, m0 + 9, m0 + 16));
  PERFORM _rk_rec('... and the apply is next', _rk_jx(v_s, 'phase'), 'apply');

  PERFORM _rk_rec('week one''s day is refused again',
    _rk_jx(_rk_stage(co, m0 + 5, '[]', '[]', false), 'ok'), 'true');
  PERFORM _rk_rec('week two''s day comes back complete',
    _rk_jx(_rk_stage(co, m0 + 9, jsonb_build_array(_rk_row('9001', 'umsatz', '10.00', m0 + 9)), '["9001"]', true), 'ok'),
    'true');
  PERFORM _rk_rec('... and replaces its own staged row', _rk_day(co, m0 + 9), 'true/1/0');
  PERFORM _rk_rec('... one row for the day',
    (SELECT count(*)::text FROM app_private.uber_history_days d WHERE d.company_id = co AND d.day = m0 + 9), '1');
  PERFORM _rk_rec('week three''s day comes back complete with a new figure',
    _rk_jx(_rk_stage(co, m0 + 16, jsonb_build_array(_rk_row('9002', 'umsatz', '4.00', m0 + 16)), '["9002"]', true), 'ok'),
    'true');
  PERFORM _rk_rec('one day is still incomplete', _rk_jx(_rk_state(co), 'days_incomplete'), '1');
END $$;

-- ─── 5. round one: a week applies only as approved ─────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_weeks integer := (SELECT count(*)::int FROM generate_series(_rk_m0(), _rk_morning() - 1, interval '7 days'));
  v_r text;
BEGIN
  PERFORM _rk_rec('round one ends back at the yes', _rk_apply_round(co, 1), 'reopened');
  PERFORM _rk_rec('week one, unchanged since the yes, applies', _rk_outcome(1, m0), 'applied');
  PERFORM _rk_rec('... its changed day is replaced',
    (SELECT count(*)::text || '/' || string_agg(i.amount::text, ',')
       FROM income i WHERE i.company_id = co AND i.date = m0 + 1 AND i.source = 'uber'), '1/6.00');
  PERFORM _rk_rec('... the old row is gone',
    (SELECT count(*)::text FROM income i JOIN _rk_ids k ON k.id = i.id WHERE k.label = 'carl_1'), '0');
  PERFORM _rk_rec('week two, which now moves, is held', _rk_outcome(1, m0 + 7), 'held');
  PERFORM _rk_rec('week three, whose slice changed, is held', _rk_outcome(1, m0 + 14), 'held');
  PERFORM _rk_rec('every later week moves nothing',
    (SELECT count(*)::text FROM _rk_applied a WHERE a.round = 1 AND a.res->>'outcome' = 'nothing'),
    (v_weeks - 3)::text);
  PERFORM _rk_rec('a held week is recorded as changed since the yes', _rk_week(co, m0 + 7), 'false/changed_since_approval/false/0');
  PERFORM _rk_rec('... both of them', _rk_week(co, m0 + 14), 'true/changed_since_approval/false/0');
  PERFORM _rk_rec('a held week deletes nothing and writes nothing: weeks two and three are the very rows they were',
    (SELECT count(*)::text FROM income i WHERE i.company_id = co AND i.date BETWEEN m0 + 7 AND m0 + 20) || '/'
      || (SELECT count(*)::text FROM income i JOIN _rk_snap s ON s.id = i.id
           WHERE i.company_id = co AND i.date BETWEEN m0 + 7 AND m0 + 20 AND to_jsonb(i) = s.j),
    '2/2');

  -- Back at the yes, with the first approval kept.
  PERFORM _rk_rec('the plan waits for a new yes', _rk_jx(_rk_state(co), 'phase'), 'wait_approval');
  PERFORM _rk_rec('... with no approval on it',
    (SELECT (p.approved_at IS NULL AND p.approval_id IS NULL AND p.approval_note IS NULL AND p.finished_at IS NULL)::text
       FROM app_private.uber_history_plans p WHERE p.company_id = co), 'true');
  PERFORM _rk_rec('the first approval is closed as reopened, who and when kept',
    (SELECT a.closed_reason || '/' || (a.approved_at IS NOT NULL)::text || '/' || a.approval_note
       FROM app_private.uber_history_approvals a WHERE a.company_id = co), 'reopened/true/kit yes one');
  PERFORM _rk_rec('the apply waits too', _rk_jx(_rk_apply(co), 'reason'), 'not_approved');
  v_r := _rk_report(co);
  PERFORM _rk_rec('the new report counts the held weeks', _rk_jx(v_r, 'weeks_changed_since_approval'), '2');
  PERFORM _rk_rec('... the applied week', _rk_jx(v_r, 'weeks_applied'), '1');
  PERFORM _rk_rec('... the earlier approval', _rk_jx(v_r, 'approvals_before'), '1');
  PERFORM _rk_rec('... and no longer shows the applied week',
    jsonb_array_length(v_r::jsonb->'weeks')::text || '/' || (v_r::jsonb#>>'{weeks,0,monday}'),
    format('%s/%s', v_weeks - 1, m0 + 7));
  PERFORM _rk_rec('the administrator''s view counts them as well',
    _rk_call('owner', format(
      $q$SELECT (v->>'weeks_changed_since_approval') || '/' || (v->>'approvals_before')
           FROM app_private.uber_history_company_view(public.uber_history_report(%L::uuid)) v$q$, co)), '2/1');
END $$;

-- ─── 6. a day of an applied week is never staged again ─────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_before text := (SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id)::text FROM income i WHERE i.company_id = co);
BEGIN
  PERFORM _rk_age(co, m0 + 5, interval '3 hours');
  PERFORM _rk_rec('a refused day of an applied week is not offered, however old',
    _rk_jx(_rk_state(co), 'reask_days'), '[]');
  PERFORM _rk_rec('staging it is refused',
    _rk_jx(_rk_stage(co, m0 + 5, jsonb_build_array(_rk_row('9003', 'umsatz', '3.00', m0 + 5)), '["9003"]', true), 'reason'),
    'already_applied');
  PERFORM _rk_rec('... the staged day is the one it was', _rk_day(co, m0 + 5), 'false/0/10800');
  PERFORM _rk_rec('... no income row moved',
    ((SELECT jsonb_agg(to_jsonb(i) ORDER BY i.id)::text FROM income i WHERE i.company_id = co) = v_before)::text, 'true');
  PERFORM _rk_rec('... and the attempt is counted on the week', _rk_week(co, m0), 'true/-/true/1');
  PERFORM _rk_rec('... and in the report', _rk_jx(_rk_report(co), 'days_restaged_in_applied_week'), '1');
END $$;

-- ─── 7. a week examined is examined again when a day of it is staged again ──

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
BEGIN
  -- Staged two minutes ago, examined one minute ago: nothing newer than the look.
  UPDATE app_private.uber_history_days d SET pulled_at = now() - interval '2 minutes'
   WHERE d.company_id = co AND d.day BETWEEN m0 + 21 AND m0 + 27;
  UPDATE app_private.uber_history_weeks w SET examined_at = now() - interval '1 minute'
   WHERE w.company_id = co AND w.monday = m0 + 21;
  -- A held week waits for a new yes, whatever is staged in it after the look.
  UPDATE app_private.uber_history_weeks w SET examined_at = now() - interval '1 minute'
   WHERE w.company_id = co AND w.monday = m0 + 7;
  PERFORM _rk_rec('with every week examined or held there is none to examine',
    coalesce(_rk_call('owner', format('SELECT app_private.uber_history_next_week(%L::uuid)::text', co)), 'null'), 'null');
  PERFORM _rk_rec('a day of an examined week stages again', _rk_jx(_rk_stage(co, m0 + 22, '[]', '[]', true), 'ok'), 'true');
  PERFORM _rk_rec('... and the week is examined again',
    _rk_call('owner', format('SELECT app_private.uber_history_next_week(%L::uuid)::text', co)), (m0 + 21)::text);
END $$;

-- ─── 8. round two: the second yes applies the held weeks and finishes ───────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
  m0 date := _rk_m0();
  v_forged text;
BEGIN
  PERFORM _rk_rec('root says yes again',
    _rk_call('owner', format($q$SELECT app_private.uber_history_approve(%L, 'kit yes two')->>'ok'$q$, co)), 'true');
  PERFORM _rk_rec('two approvals, the first still closed as reopened',
    (SELECT string_agg(coalesce(a.closed_reason, 'open') || ':' || a.approval_note, ',' ORDER BY a.id)
       FROM app_private.uber_history_approvals a WHERE a.company_id = co), 'reopened:kit yes one,open:kit yes two');
  PERFORM _rk_rec('the held weeks are approved as they are now', _rk_week(co, m0 + 7) || ' ' || _rk_week(co, m0 + 14),
    'true/-/false/0 true/-/false/0');
  PERFORM _rk_rec('the applied week keeps its first approval',
    (SELECT (w.approval_id = (SELECT min(a.id) FROM app_private.uber_history_approvals a WHERE a.company_id = co))::text
       FROM app_private.uber_history_weeks w WHERE w.company_id = co AND w.monday = m0), 'true');
  -- A yes recorded over a report that names the applied week (the report never
  -- does) leaves it as it was. In a block that is rolled back.
  BEGIN
    UPDATE app_private.uber_history_approvals a SET closed_at = now(), closed_reason = 'superseded'
     WHERE a.company_id = co AND a.closed_at IS NULL;
    v_forged := _rk_call('owner', format(
      $q$SELECT app_private.uber_history_record_approval(%L::uuid,
               jsonb_build_object('weeks', jsonb_build_array(jsonb_build_object('monday', %L::date, 'rows_deleted', 1,
                 'rows_inserted', 1, 'hand_copies', jsonb_build_object('rows', 0)))), 'forged', NULL, NULL) IS NOT NULL$q$,
      co, m0)) || '/' || _rk_week(co, m0) || '/'
      || (SELECT (w.approval_id = (SELECT min(a.id) FROM app_private.uber_history_approvals a WHERE a.company_id = co)
                  AND w.examined_at IS NOT NULL)::text
            FROM app_private.uber_history_weeks w WHERE w.company_id = co AND w.monday = m0);
    RAISE EXCEPTION 'undo' USING ERRCODE = 'RK000';
  EXCEPTION WHEN SQLSTATE 'RK000' THEN NULL;
  END;
  PERFORM _rk_rec('... even when a recorded yes names it', v_forged, 'true/true/-/true/1/true');

  -- A week applies only when the plan's approval names it as moving and its
  -- slice is the approved one. Each wall is taken away alone, in a block that
  -- is rolled back, and week two must still be held.
  PERFORM _rk_rec('a week whose approval says it moved nothing is held, though its slice matches',
    _rk_forged(co, m0 + 7, 'UPDATE app_private.uber_history_weeks w SET approved_moves = false'), 'held');
  PERFORM _rk_rec('a week approved under an earlier yes is held, though its slice matches',
    _rk_forged(co, m0 + 7, format('UPDATE app_private.uber_history_weeks w SET approval_id = %s',
      (SELECT min(a.id) FROM app_private.uber_history_approvals a WHERE a.company_id = co))), 'held');
  PERFORM _rk_rec('... and unforged, the same week applies',
    _rk_forged(co, m0 + 7, 'UPDATE app_private.uber_history_weeks w SET approved_moves = approved_moves'), 'applied');
  PERFORM _rk_rec('round two finishes', _rk_apply_round(co, 2), 'finished');
  PERFORM _rk_rec('week two applies', _rk_outcome(2, m0 + 7), 'applied');
  PERFORM _rk_rec('... its weekly row became seven days',
    (SELECT count(*)::text || '/' || sum(i.amount)::text FROM income i
      WHERE i.company_id = co AND i.date BETWEEN m0 + 7 AND m0 + 13 AND i.source = 'uber'), '7/70.00');
  PERFORM _rk_rec('week three applies', _rk_outcome(2, m0 + 14), 'applied');
  PERFORM _rk_rec('... with the day that came back',
    (SELECT string_agg(i.date - m0 || ':' || i.amount::text, ',' ORDER BY i.date) FROM income i
      WHERE i.company_id = co AND i.date BETWEEN m0 + 14 AND m0 + 20 AND i.source = 'uber'), '15:6.00,16:4.00');
  PERFORM _rk_rec('week one is not examined again', _rk_outcome(2, m0), 'none');
  PERFORM _rk_rec('the plan is finished and its approval closed as finished',
    (SELECT (p.finished_at IS NOT NULL)::text || '/' || a.closed_reason FROM app_private.uber_history_plans p
       JOIN app_private.uber_history_approvals a ON a.id = p.approval_id WHERE p.company_id = co), 'true/finished');
  UPDATE app_private.uber_history_days d
     SET complete = false, rows = '[]', reported = '[]', pulled_at = now() - interval '5 hours'
   WHERE d.company_id = co AND d.day = m0 + 23;
  PERFORM _rk_rec('a finished plan asks nothing again, even a refused day of a week that moved nothing',
    (SELECT (w.applied_at IS NULL)::text FROM app_private.uber_history_weeks w WHERE w.company_id = co AND w.monday = m0 + 21)
      || '/' || (SELECT count(*)::text FROM app_private.uber_history_reask_days(co)) || '/' || _rk_jx(_rk_state(co), 'phase'),
    'true/0/done');
END $$;

-- ─── 9. the backfill of an approval recorded before this release ────────────

DO $$
DECLARE
  cb constant uuid := 'c0000000-0000-4000-8000-0000000000f6';
  m0 date := _rk_m0();
BEGIN
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (cb, 'Test B (backfill)', 'test-b-backfill', 'approved', 'active', 'basic', 'active');
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (cb, 'reidey', md5('reask-b') || md5('b'), 'v1.backfill.run');
  PERFORM _rk_rec('a second plan is measured',
    _rk_jx(_rk_state(cb), 'ok') || '/'
      || _rk_jx(_rk_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                                cb, '{}', m0)), 'ok'), 'true/true');
  PERFORM _rk_rec('nothing to backfill on a plan nobody approved',
    _rk_call('owner', format('SELECT app_private.uber_history_backfill_approval(%L::uuid)', cb)), 'none');
END $$;

-- The shape an approval had before this release: approved, no approval row.
ALTER TABLE app_private.uber_history_plans DROP CONSTRAINT uber_history_plans_approval_id_pair;

DO $$
DECLARE
  cb constant uuid := 'c0000000-0000-4000-8000-0000000000f6';
  m0 date := _rk_m0();
BEGIN
  UPDATE app_private.uber_history_plans p
     SET approved_at = now() - interval '1 day', approval_note = 'root yes before', applied_through = m0 + 7
   WHERE p.company_id = cb;
  PERFORM _rk_rec('an unfinished approved plan is superseded',
    _rk_call('owner', format('SELECT app_private.uber_history_backfill_approval(%L::uuid)', cb)), 'superseded');
  PERFORM _rk_rec('... its yes kept in the history, closed',
    (SELECT a.closed_reason || '/' || a.approval_note || '/' || (a.approved_at = now() - interval '1 day')::text
            || '/' || (a.fingerprint IS NULL)::text
       FROM app_private.uber_history_approvals a WHERE a.company_id = cb), 'superseded/root yes before/true/true');
  PERFORM _rk_rec('... and the plan asks again',
    (SELECT (p.approved_at IS NULL AND p.approval_note IS NULL AND p.approval_id IS NULL)::text
       FROM app_private.uber_history_plans p WHERE p.company_id = cb), 'true');
  PERFORM _rk_rec('... the weeks it applied stay frozen',
    (SELECT string_agg((w.monday - m0)::text || ':' || (w.applied_at IS NOT NULL)::text, ',' ORDER BY w.monday)
       FROM app_private.uber_history_weeks w WHERE w.company_id = cb), '0:true,7:true');
  PERFORM _rk_rec('a second call changes nothing',
    _rk_call('owner', format('SELECT app_private.uber_history_backfill_approval(%L::uuid)', cb)) || '/'
      || (SELECT count(*)::text FROM app_private.uber_history_approvals a WHERE a.company_id = cb), 'none/1');

  UPDATE app_private.uber_history_plans p
     SET approved_at = now() - interval '2 days', approval_note = 'root yes finished', finished_at = now()
   WHERE p.company_id = cb;
  PERFORM _rk_rec('a finished approved plan keeps its approval',
    _rk_call('owner', format('SELECT app_private.uber_history_backfill_approval(%L::uuid)', cb)), 'finished');
  PERFORM _rk_rec('... the plan names the closed row',
    (SELECT a.closed_reason || '/' || a.approval_note FROM app_private.uber_history_plans p
       JOIN app_private.uber_history_approvals a ON a.id = p.approval_id WHERE p.company_id = cb),
    'finished/root yes finished');
END $$;

ALTER TABLE app_private.uber_history_plans
  ADD CONSTRAINT uber_history_plans_approval_id_pair CHECK ((approval_id IS NULL) = (approved_at IS NULL));

-- ─── 10. what counts as moving ──────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _rk_rec('a week that deletes, writes and removes nothing moves nothing',
    app_private.uber_history_week_moves('{"rows_deleted":0,"rows_inserted":0,"hand_copies":{"rows":0}}')::text, 'false');
  PERFORM _rk_rec('hand copies alone move a week',
    app_private.uber_history_week_moves('{"rows_deleted":0,"rows_inserted":0,"hand_copies":{"rows":2}}')::text, 'true');
  PERFORM _rk_rec('a week missing a count moves (fail closed)',
    app_private.uber_history_week_moves('{"rows_deleted":0,"rows_inserted":0}')::text, 'true');
END $$;

-- ─── 11. nothing of it is reachable from the API ───────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f5';
BEGIN
  PERFORM _rk_rec('the service role cannot record an approval',
    _rk_svc(format($q$SELECT app_private.uber_history_record_approval(%L, '{}', 'x', NULL, NULL)::text$q$, co)),
    'ERR 42501 %', true);
  PERFORM _rk_rec('... nor read the week hashes',
    _rk_svc('SELECT count(*)::text FROM app_private.uber_history_weeks'), 'ERR 42501 %', true);
  PERFORM _rk_rec('... nor call the backfill',
    _rk_svc(format('SELECT app_private.uber_history_backfill_approval(%L::uuid)', co)), 'ERR 42501 %', true);
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _rk_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _rk_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history re-ask: % of % probes failed, first #%', v_bad, v_all,
      (SELECT min(n) FROM _rk_out WHERE NOT matched);
  END IF;
  RAISE NOTICE 'uber history re-ask: all % probes matched', v_all;
END $$;

ROLLBACK;
