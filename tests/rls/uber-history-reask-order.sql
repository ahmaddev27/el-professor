-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: the re-asks take turns and have a limit, and a plan that
--  needs no yes waits for them before it finishes (20261201140000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  Three invented companies:
--
--    co_r  holds an Uber row, so it waits for the yes. Every day is refused.
--          More re-asks are due than one batch holds: the batch that was
--          refused again goes to the back (1). A day at the limit is not
--          offered (2). A never-staged day of an applied week is neither
--          offered nor counted as missing (3).
--    co_n  no Uber row, so no yes. One day of week one is refused: the other
--          weeks apply, week one waits and the plan is not finished; asked
--          again and refused, it still waits; back complete, the week applies
--          with it and the plan finishes (4).
--    co_l  the same, but its refused day reaches the limit: the week stops
--          waiting and the plan finishes as it did before this release (5).
--
--  Inside one transaction now() does not move, so "an hour later" is written
--  as a `pulled_at` moved back by hand, as the owner.
--
--  Runs inside BEGIN ... ROLLBACK.

BEGIN;

CREATE OR REPLACE FUNCTION _ro_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
END $$;

-- A scalar, or `ERR <state> <hint>: <message>`.
CREATE OR REPLACE FUNCTION _ro_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text; v_msg text;
BEGIN
  IF p_who <> 'owner' THEN
    PERFORM _ro_as(p_who);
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

CREATE TEMP SEQUENCE _ro_n;
CREATE TEMP TABLE _ro_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _ro_rec(p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_ro_n');
BEGIN
  v_ok := coalesce(CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END, false);
  INSERT INTO _ro_out VALUES (v_n, p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _ro_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

-- Week one's Monday: weeks one to three lie well before the morning's window,
-- and the range holds more than one batch of days (35 at least).
CREATE OR REPLACE FUNCTION _ro_m0() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (_ro_morning() - 35)::timestamp)::date
$$;

CREATE OR REPLACE FUNCTION _ro_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_json LIKE '{%' THEN p_json::jsonb #>> string_to_array(p_path, '.') ELSE p_json END
$$;

CREATE OR REPLACE FUNCTION _ro_row(p_ext text, p_type text, p_amount text, p_day date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

CREATE OR REPLACE FUNCTION _ro_inc(p_co uuid, p_key text, p_name text, p_type text, p_amount numeric,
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

CREATE OR REPLACE FUNCTION _ro_svc(p_sql text) RETURNS text
LANGUAGE sql AS $$ SELECT _ro_call('service', p_sql) $$;

CREATE OR REPLACE FUNCTION _ro_state(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _ro_svc(format('SELECT uber_history_state(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _ro_report(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _ro_svc(format('SELECT uber_history_report(%L::uuid)::text', p_co)) $$;

CREATE OR REPLACE FUNCTION _ro_apply(p_co uuid) RETURNS text
LANGUAGE sql AS $$ SELECT _ro_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', p_co)) $$;

-- Stages one day as the job does: complete with Reidey's rows, or refused.
CREATE OR REPLACE FUNCTION _ro_stage(p_co uuid, p_day date, p_rows jsonb, p_reported jsonb, p_complete boolean)
RETURNS text
LANGUAGE sql AS $$
  SELECT _ro_svc(format(
    'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, %L::boolean)::text',
    p_co, p_day, p_rows::text, p_reported::text, p_complete))
$$;

-- The day's staged row as the owner reads it: complete, rows, seconds before now().
CREATE OR REPLACE FUNCTION _ro_day(p_co uuid, p_day date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT d.complete::text || '/' || jsonb_array_length(d.rows)::text || '/'
                          || extract(epoch FROM now() - d.pulled_at)::bigint::text
                     FROM app_private.uber_history_days d WHERE d.company_id = p_co AND d.day = p_day), 'none')
$$;

CREATE OR REPLACE FUNCTION _ro_age(p_co uuid, p_day date, p_age interval) RETURNS void
LANGUAGE sql AS $$
  UPDATE app_private.uber_history_days d SET pulled_at = now() - p_age WHERE d.company_id = p_co AND d.day = p_day
$$;

CREATE OR REPLACE FUNCTION _ro_week(p_co uuid, p_monday date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT coalesce(w.approved_moves::text, '-') || '/' || coalesce(w.held_reason, '-') || '/'
                          || (w.applied_at IS NOT NULL)::text || '/' || w.restaged_after_apply::text
                     FROM app_private.uber_history_weeks w WHERE w.company_id = p_co AND w.monday = p_monday), 'none')
$$;

-- The days Reidey answers, by day. A day missing here is answered empty.
CREATE TEMP TABLE _ro_data (
  co uuid NOT NULL, day date NOT NULL, rows jsonb NOT NULL, reported jsonb NOT NULL,
  PRIMARY KEY (co, day)
);
-- The days Reidey refuses when the plan is first staged.
CREATE TEMP TABLE _ro_refused (co uuid NOT NULL, day date NOT NULL, PRIMARY KEY (co, day));

CREATE OR REPLACE FUNCTION _ro_prepare(p_co uuid, p_oldest date) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; v_ans text; v_rows jsonb; v_rep jsonb;
BEGIN
  v_ans := _ro_state(p_co);
  IF v_ans NOT LIKE '{"ok": true%' THEN v_bad := v_bad + 1; END IF;
  v_ans := _ro_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                          p_co, '{}', p_oldest));
  IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'measure refused: %', v_ans; END IF;
  FOR v_n IN 0 .. (_ro_morning() - 1 - p_oldest) LOOP
    v_day := p_oldest + v_n;
    IF EXISTS (SELECT 1 FROM _ro_refused r WHERE r.co = p_co AND r.day = v_day) THEN
      v_ans := _ro_stage(p_co, v_day, '[]', '[]', false);
    ELSE
      SELECT x.rows, x.reported INTO v_rows, v_rep FROM _ro_data x WHERE x.co = p_co AND x.day = v_day;
      IF NOT FOUND THEN v_rows := '[]'; v_rep := '[]'; END IF;
      v_ans := _ro_stage(p_co, v_day, v_rows, v_rep, true);
    END IF;
    IF v_ans NOT LIKE '%"ok": true%' THEN
      v_bad := v_bad + 1;
      RAISE WARNING 'stage % refused: %', v_day, v_ans;
    END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

-- Applies until the plan finishes, goes back to wait_approval, or waits for a
-- re-ask (twenty calls at most).
CREATE TEMP TABLE _ro_applied (co uuid NOT NULL, round integer NOT NULL, n integer NOT NULL, res jsonb NOT NULL,
                               PRIMARY KEY (co, round, n));

CREATE OR REPLACE FUNCTION _ro_apply_round(p_co uuid, p_round integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_n integer; v_ans text;
BEGIN
  FOR v_n IN 1 .. 20 LOOP
    v_ans := _ro_apply(p_co);
    IF v_ans NOT LIKE '{%' THEN RETURN v_ans; END IF;
    INSERT INTO _ro_applied VALUES (p_co, p_round, v_n, v_ans::jsonb);
    IF (v_ans::jsonb->>'ok') IS DISTINCT FROM 'true' THEN RETURN 'refused ' || (v_ans::jsonb->>'reason'); END IF;
    IF (v_ans::jsonb->>'finished') = 'true' THEN RETURN 'finished'; END IF;
    IF (v_ans::jsonb->>'reopened') = 'true' THEN RETURN 'reopened'; END IF;
    IF (v_ans::jsonb->>'waiting') = 'true' THEN RETURN 'waiting'; END IF;
  END LOOP;
  RETURN 'still applying';
END $$;

CREATE OR REPLACE FUNCTION _ro_outcome(p_co uuid, p_round integer, p_monday date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_agg(coalesce(a.res->>'outcome', 'null'), ',' ORDER BY a.n), 'none')
    FROM _ro_applied a WHERE a.co = p_co AND a.round = p_round AND (a.res->>'monday')::date = p_monday
$$;

CREATE OR REPLACE FUNCTION _ro_count(p_co uuid, p_day date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT d.reask_count::text FROM app_private.uber_history_days d
                    WHERE d.company_id = p_co AND d.day = p_day), 'none')
$$;

CREATE OR REPLACE FUNCTION _ro_finished(p_co uuid) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT (p.finished_at IS NOT NULL)::text FROM app_private.uber_history_plans p
                    WHERE p.company_id = p_co), 'none')
$$;

-- The Uber income of a span, as `amount@date` in date order.
CREATE OR REPLACE FUNCTION _ro_income(p_co uuid, p_s date, p_e date) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(string_agg(i.amount::text || '@' || i.date::text, ',' ORDER BY i.date, i.amount), 'none')
    FROM income i WHERE i.company_id = p_co AND i.source = 'uber' AND i.date BETWEEN p_s AND p_e
$$;

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────
--
--  co_n  ...f7  no Uber rows, so no yes: one day of week one refused.
--  co_l  ...f9  no Uber rows: one day of week one refused, then at the limit.
--  co_r  ...f8  holds an Uber row, so the yes: every day refused.

DO $$
DECLARE
  co_n constant uuid := 'c0000000-0000-4000-8000-0000000000f7';
  co_r constant uuid := 'c0000000-0000-4000-8000-0000000000f8';
  co_l constant uuid := 'c0000000-0000-4000-8000-0000000000f9';
  m0 date := _ro_m0();
  v_n integer;
BEGIN
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
    (co_n, 'Test N (re-ask order)', 'test-n-reask-order', 'approved', 'active', 'basic', 'active'),
    (co_r, 'Test R (re-ask order)', 'test-r-reask-order', 'approved', 'active', 'basic', 'active'),
    (co_l, 'Test L (re-ask order)', 'test-l-reask-order', 'approved', 'active', 'basic', 'active');
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co_n, 'reidey', md5('reask-order-n') || md5('n'), 'v1.reaskorder.n'),
    (co_r, 'reidey', md5('reask-order-r') || md5('r'), 'v1.reaskorder.r'),
    (co_l, 'reidey', md5('reask-order-l') || md5('l'), 'v1.reaskorder.l');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('3e000000-0000-4000-8000-000000000b01', co_n, 'Nightly Nora'),
    ('3e000000-0000-4000-8000-000000000b02', co_r, 'Rotating Rob'),
    ('3e000000-0000-4000-8000-000000000b03', co_l, 'Limited Lotte');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at) VALUES
    (co_n, 'reidey', '9101', '3e000000-0000-4000-8000-000000000b01', 'linked', now()),
    (co_r, 'reidey', '9102', '3e000000-0000-4000-8000-000000000b02', 'linked', now()),
    (co_l, 'reidey', '9103', '3e000000-0000-4000-8000-000000000b03', 'linked', now());

  -- co_r holds an Uber row older than the morning's seven days: it needs the yes.
  PERFORM _ro_inc(co_r, '9102', 'Rotating Rob', 'umsatz', 5.00, m0 + 3, m0 + 3);

  INSERT INTO _ro_data VALUES
    (co_n, m0 + 1,  jsonb_build_array(_ro_row('9101', 'umsatz', '6.00', m0 + 1)),  '["9101"]'),
    (co_n, m0 + 8,  jsonb_build_array(_ro_row('9101', 'umsatz', '8.00', m0 + 8)),  '["9101"]'),
    (co_n, m0 + 15, jsonb_build_array(_ro_row('9101', 'umsatz', '9.00', m0 + 15)), '["9101"]'),
    (co_l, m0 + 1,  jsonb_build_array(_ro_row('9103', 'umsatz', '4.00', m0 + 1)),  '["9103"]');
  INSERT INTO _ro_refused VALUES (co_n, m0 + 2), (co_l, m0 + 2);
  FOR v_n IN 0 .. (_ro_morning() - 1 - m0) LOOP
    INSERT INTO _ro_refused VALUES (co_r, m0 + v_n);
  END LOOP;
END $$;

-- ─── 1. the re-asks take turns ─────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f8';
  m0 date := _ro_m0();
  v_total integer := _ro_morning() - m0;
  v_s text; v_n integer; v_bad integer := 0;
BEGIN
  PERFORM _ro_rec('the plan is measured and every day stages refused', _ro_prepare(co, m0), '0');
  v_s := _ro_state(co);
  PERFORM _ro_rec('a company holding Uber rows waits for the yes', _ro_jx(v_s, 'phase'), 'wait_approval');
  PERFORM _ro_rec('every day is incomplete', _ro_jx(v_s, 'days_incomplete'), v_total::text);
  PERFORM _ro_rec('a first stage counts no re-ask', _ro_count(co, m0), '0');
  PERFORM _ro_rec('a plan that needs the yes never has a week waiting for a re-ask',
    _ro_jx(v_s, 'weeks_awaiting_reask'), '0');

  -- More are due than one batch holds, all staged at the same moment: by day.
  UPDATE app_private.uber_history_days d SET pulled_at = now() - interval '2 hours' WHERE d.company_id = co;
  v_s := _ro_state(co);
  PERFORM _ro_rec('more re-asks are due than one batch holds', _ro_jx(v_s, 'days_reask_due'), v_total::text);
  PERFORM _ro_rec('a batch of thirty', (SELECT jsonb_array_length((v_s::jsonb)->'next_stage_days'))::text, '30');
  PERFORM _ro_rec('a tie in when they were staged goes by day', _ro_jx(v_s, 'next_stage_days.0'), m0::text);
  PERFORM _ro_rec('... to the thirtieth day', _ro_jx(v_s, 'next_stage_days.29'), (m0 + 29)::text);

  -- The batch is asked and refused again: those thirty go to the back.
  FOR v_n IN 0 .. 29 LOOP
    IF _ro_stage(co, m0 + v_n, '[]', '[]', false) NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; END IF;
  END LOOP;
  PERFORM _ro_rec('the thirty stage again', v_bad::text, '0');
  PERFORM _ro_rec('a stage after the first counts one re-ask', _ro_count(co, m0), '1');
  PERFORM _ro_rec('... a day not asked again counts none', _ro_count(co, m0 + 30), '0');
  UPDATE app_private.uber_history_days d SET pulled_at = now() - interval '1 hour'
   WHERE d.company_id = co AND d.day BETWEEN m0 AND m0 + 29;
  v_s := _ro_state(co);
  PERFORM _ro_rec('the days refused longest ago come first: the batch does not start again at the oldest day',
    _ro_jx(v_s, 'next_stage_days.0'), (m0 + 30)::text);
  PERFORM _ro_rec('... the days refused again follow them, by day',
    _ro_jx(v_s, format('next_stage_days.%s', v_total - 30)), m0::text);
  PERFORM _ro_rec('... and the re-ask list is in the same order', _ro_jx(v_s, 'reask_days.0.day'), (m0 + 30)::text);
END $$;

-- ─── 2. the limit ──────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f8';
  m0 date := _ro_m0();
  v_total integer := _ro_morning() - m0;
  v_s text;
BEGIN
  UPDATE app_private.uber_history_days d SET reask_count = 23 WHERE d.company_id = co AND d.day = m0 + 31;
  v_s := _ro_state(co);
  PERFORM _ro_rec('a day asked again 23 times is still offered', _ro_jx(v_s, 'next_stage_days.1'), (m0 + 31)::text);
  PERFORM _ro_rec('it stages again', _ro_jx(_ro_stage(co, m0 + 31, '[]', '[]', false), 'ok'), 'true');
  PERFORM _ro_rec('... and has been asked again 24 times', _ro_count(co, m0 + 31), '24');
  PERFORM _ro_age(co, m0 + 31, interval '3 hours');
  v_s := _ro_state(co);
  PERFORM _ro_rec('a day at the limit is not offered, however old',
    (SELECT count(*) FROM jsonb_array_elements_text((v_s::jsonb)->'next_stage_days') e
      WHERE e.value = (m0 + 31)::text)::text, '0');
  PERFORM _ro_rec('... nor counted as due', _ro_jx(v_s, 'days_reask_due'), (v_total - 1)::text);
  PERFORM _ro_rec('... and stays as staged', _ro_day(co, m0 + 31), 'false/0/10800');

  PERFORM _ro_rec('the counter is never negative',
    _ro_call('owner', format('UPDATE app_private.uber_history_days d SET reask_count = -1 WHERE d.company_id = %L AND d.day = %L RETURNING 1',
                             co, m0 + 30)), 'ERR 23514 %', true);
END $$;

-- ─── 3. a never-staged day of an applied week ──────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f8';
  m0 date := _ro_m0();
  v_total integer := _ro_morning() - m0;
  v_s text;
BEGIN
  -- Forged as the owner: the product's functions cannot reach this state.
  INSERT INTO app_private.uber_history_weeks (company_id, monday, examined_at, applied_at)
  VALUES (co, m0 + 7, now(), now());
  DELETE FROM app_private.uber_history_days d WHERE d.company_id = co AND d.day = m0 + 8;
  v_s := _ro_state(co);
  PERFORM _ro_rec('a never-staged day of an applied week is not offered',
    (SELECT count(*) FROM jsonb_array_elements_text((v_s::jsonb)->'next_stage_days') e
      WHERE e.value = (m0 + 8)::text)::text, '0');
  PERFORM _ro_rec('... and counts as settled, so the plan does not read as staging',
    _ro_jx(v_s, 'days_staged'), v_total::text);
  PERFORM _ro_rec('... and is never asked',
    _ro_jx(_ro_stage(co, m0 + 8, '[]', '[]', true), 'reason'), 'already_applied');

  -- The control: a never-staged day of a week not applied is still offered first.
  DELETE FROM app_private.uber_history_days d WHERE d.company_id = co AND d.day = m0 + 15;
  v_s := _ro_state(co);
  PERFORM _ro_rec('a never-staged day of a week not applied comes first',
    _ro_jx(v_s, 'next_stage_days.0'), (m0 + 15)::text);
  PERFORM _ro_rec('... and is not settled', _ro_jx(v_s, 'days_staged'), (v_total - 1)::text);
  PERFORM _ro_rec('... so the plan is staging', _ro_jx(v_s, 'phase'), 'stage');
END $$;

-- ─── 4. a plan with no yes waits for its re-ask before it finishes ─────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f7';
  m0 date := _ro_m0();
  v_s text; v_a text;
BEGIN
  PERFORM _ro_rec('no yes: the plan is measured and every day stages', _ro_prepare(co, m0), '0');
  v_s := _ro_state(co);
  PERFORM _ro_rec('no yes: the plan applies', _ro_jx(v_s, 'phase'), 'apply');
  PERFORM _ro_rec('one week waits for a re-ask', _ro_jx(v_s, 'weeks_awaiting_reask'), '1');
  PERFORM _ro_rec('... the next week to apply is not that week', _ro_jx(v_s, 'next_apply_monday'), (m0 + 7)::text);

  PERFORM _ro_rec('the round applies every other week and then waits', _ro_apply_round(co, 1), 'waiting');
  PERFORM _ro_rec('... the waiting week is not looked at', _ro_outcome(co, 1, m0), 'none');
  PERFORM _ro_rec('... another week is applied', _ro_outcome(co, 1, m0 + 7), 'applied');
  PERFORM _ro_rec('... the plan is not finished', _ro_finished(co), 'false');
  PERFORM _ro_rec('... and nothing of the waiting week is written', _ro_income(co, m0, m0 + 6), 'none');
  PERFORM _ro_rec('... the week after it is', _ro_income(co, m0 + 7, m0 + 13), format('8.00@%s', m0 + 8));

  -- A week applied while it held an incomplete day (a plan applied before this
  -- release did that) never waits: it would keep the plan open for ever.
  UPDATE app_private.uber_history_days d SET complete = false WHERE d.company_id = co AND d.day = m0 + 9;
  PERFORM _ro_rec('an applied week holding an incomplete day does not wait',
    _ro_jx(_ro_state(co), 'weeks_awaiting_reask'), '1');

  v_a := _ro_apply(co);
  PERFORM _ro_rec('an apply with nothing left to look at waits again, looking at no week',
    _ro_jx(v_a, 'waiting') || '/' || _ro_jx(v_a, 'finished') || '/' || coalesce(_ro_jx(v_a, 'monday'), 'null'),
    'true/false/null');
  v_s := _ro_state(co);
  PERFORM _ro_rec('... the state names no week to apply', coalesce(_ro_jx(v_s, 'next_apply_monday'), 'null'), 'null');

  -- An hour later the day is asked again and refused again: still waiting.
  PERFORM _ro_age(co, m0 + 2, interval '1 hour');
  v_s := _ro_state(co);
  PERFORM _ro_rec('the refused day is offered an hour later', _ro_jx(v_s, 'next_stage_days'), format('["%s"]', m0 + 2));
  PERFORM _ro_rec('... refused again', _ro_jx(_ro_stage(co, m0 + 2, '[]', '[]', false), 'ok'), 'true');
  PERFORM _ro_rec('... the week still waits', _ro_apply_round(co, 2), 'waiting');

  -- It comes back complete: the week is looked at and the plan finishes.
  PERFORM _ro_age(co, m0 + 2, interval '1 hour');
  PERFORM _ro_rec('the day comes back complete',
    _ro_jx(_ro_stage(co, m0 + 2, jsonb_build_array(_ro_row('9101', 'umsatz', '7.00', m0 + 2)), '["9101"]', true), 'ok'),
    'true');
  v_s := _ro_state(co);
  PERFORM _ro_rec('... no week waits any more', _ro_jx(v_s, 'weeks_awaiting_reask'), '0');
  PERFORM _ro_rec('... the week is next', _ro_jx(v_s, 'next_apply_monday'), m0::text);
  PERFORM _ro_rec('... the round applies it and finishes', _ro_apply_round(co, 3), 'finished');
  PERFORM _ro_rec('... as applied', _ro_outcome(co, 3, m0), 'applied');
  PERFORM _ro_rec('... with the day that came back', _ro_income(co, m0, m0 + 6),
    format('6.00@%s,7.00@%s', m0 + 1, m0 + 2));
END $$;

-- ─── 5. ... and stops waiting at the limit ─────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f9';
  m0 date := _ro_m0();
  v_s text;
BEGIN
  PERFORM _ro_rec('limit: the plan is measured and every day stages', _ro_prepare(co, m0), '0');
  UPDATE app_private.uber_history_days d SET reask_count = 23 WHERE d.company_id = co AND d.day = m0 + 2;
  v_s := _ro_state(co);
  PERFORM _ro_rec('limit: the week waits while the day is under the limit', _ro_jx(v_s, 'weeks_awaiting_reask'), '1');
  PERFORM _ro_age(co, m0 + 2, interval '1 hour');
  PERFORM _ro_rec('limit: the last re-ask is refused too',
    _ro_jx(_ro_stage(co, m0 + 2, '[]', '[]', false), 'ok'), 'true');
  PERFORM _ro_age(co, m0 + 2, interval '1 hour');
  v_s := _ro_state(co);
  PERFORM _ro_rec('limit: the day is not offered again', _ro_jx(v_s, 'next_stage_days'), '[]');
  PERFORM _ro_rec('limit: no week waits', _ro_jx(v_s, 'weeks_awaiting_reask'), '0');
  PERFORM _ro_rec('limit: the round finishes as before this release', _ro_apply_round(co, 1), 'finished');
  PERFORM _ro_rec('limit: the week is applied with the day as staged', _ro_outcome(co, 1, m0), 'applied');
  PERFORM _ro_rec('limit: ... nothing written for the refused day', _ro_income(co, m0, m0 + 6),
    format('4.00@%s', m0 + 1));
END $$;

-- ─── 6. who may call what ──────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f7';
BEGIN
  PERFORM _ro_rec('the service role cannot read the limit',
    _ro_svc('SELECT app_private.uber_history_reask_limit()::text'), 'ERR 42501 %', true);
  PERFORM _ro_rec('... nor ask whether a week waits',
    _ro_svc(format('SELECT app_private.uber_history_week_awaits_reask(%L::uuid, current_date)::text', co)),
    'ERR 42501 %', true);
  PERFORM _ro_rec('... nor count the waiting weeks',
    _ro_svc(format('SELECT app_private.uber_history_weeks_awaiting(%L::uuid)::text', co)), 'ERR 42501 %', true);
  PERFORM _ro_rec('... nor write a re-ask count',
    _ro_svc('UPDATE app_private.uber_history_days SET reask_count = 0 RETURNING 1'), 'ERR 42501 %', true);
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _ro_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _ro_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history re-ask order: % of % probes failed, first #%', v_bad, v_all,
      (SELECT min(n) FROM _ro_out WHERE NOT matched);
  END IF;
  RAISE NOTICE 'uber history re-ask order: all % probes matched', v_all;
END $$;

ROLLBACK;
