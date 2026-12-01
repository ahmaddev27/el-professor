-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: the company administrator approves the rebuild (20261201100000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The rule under test: the administrator of a company whose Uber history
--  waits for a yes reads what applying would do and approves every week at
--  once, for exactly the report whose fingerprint it names.
--
--    §1  who may call what: anon and the service role cannot execute either
--        function; a viewer, an editor and a supervisor are refused with
--        not_authorized; a platform account in a VIEW context and in a SUPPORT
--        session is refused with platform_session_not_allowed (the check that
--        precedes the administrator check, which is true in a support session);
--        another company's administrator sees only its own company.
--    §2  the read: no plan, a plan still staging (no view, no fingerprint), a
--        plan waiting for the yes (phase, view with counts only, a 64-hex
--        fingerprint, nothing named), and the read writes nothing.
--    §3  the approval refuses what it must, and moves nothing: not_waiting
--        (no plan, still staging, a plan that never waits), report_changed (a
--        wrong fingerprint, NULL, and a stale one after the state moved).
--    §4  the approval: approved_at, approved_by and the fixed note are set,
--        exactly one audit row of the right action and company is written, a
--        second call answers not_waiting, and the read now shows phase apply.
--    §5  the yes lets the apply run: uber_history_apply_week answered
--        not_approved before and answers ok after.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `ca`. All names are invented.

BEGIN;

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS auth.sessions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  not_after  timestamptz
);

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _ca_clear() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claim.session_id', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
END $$;

CREATE OR REPLACE FUNCTION _ca_as(p_who text, p_session text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  PERFORM _ca_clear();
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
    IF p_session IS NOT NULL THEN
      PERFORM set_config('request.jwt.claim.session_id', p_session, true);
    END IF;
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

/* p_sql as p_who ('owner', 'anon', 'service' or a user id): the scalar, 'null'
   for NULL, or `ERR <sqlstate> <hint-or-none>`. Clears the claims on both paths. */
CREATE OR REPLACE FUNCTION _ca_call(p_who text, p_sql text, p_session text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _ca_as(p_who, p_session); END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  PERFORM _ca_clear();
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  PERFORM _ca_clear();
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

CREATE TEMP SEQUENCE _ca_n;
CREATE TEMP TABLE _ca_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _ca_rec(p_label text, p_actual text, p_expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean; v_n integer := nextval('_ca_n');
BEGIN
  v_ok := p_actual IS NOT DISTINCT FROM p_expected;
  INSERT INTO _ca_out VALUES (v_n, p_label, coalesce(p_actual, '<NULL>'), coalesce(p_expected, '<NULL>'), v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(v_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(v_n::text, 4), p_label;
    RAISE WARNING '        expected: %', coalesce(p_expected, '<NULL>');
    RAISE WARNING '        actual:   %', coalesce(p_actual, '<NULL>');
  END IF;
END $$;

-- A refusal is `ERR ...`, not JSON: it reads as itself.
CREATE OR REPLACE FUNCTION _ca_jx(p_json text, p_path text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_json LIKE '{%' THEN p_json::jsonb #>> string_to_array(p_path, '.') ELSE p_json END
$$;

CREATE OR REPLACE FUNCTION _ca_morning() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date $$;

-- The oldest day: the Monday of the week 13 days before the morning, so week
-- one lies wholly in the staged range.
CREATE OR REPLACE FUNCTION _ca_m0() RETURNS date
LANGUAGE sql STABLE AS $$ SELECT date_trunc('week', (_ca_morning() - 13)::timestamp)::date $$;

CREATE OR REPLACE FUNCTION _ca_svc(p_sql text) RETURNS text
LANGUAGE sql AS $$ SELECT _ca_call('service', p_sql) $$;

CREATE OR REPLACE FUNCTION _ca_report(p_who text, p_session text DEFAULT NULL) RETURNS text
LANGUAGE sql AS $$ SELECT _ca_call(p_who, 'SELECT uber_history_company_report()::text', p_session) $$;

CREATE OR REPLACE FUNCTION _ca_approve(p_who text, p_fp text, p_session text DEFAULT NULL) RETURNS text
LANGUAGE sql AS $$
  SELECT _ca_call(p_who, CASE WHEN p_fp IS NULL THEN 'SELECT uber_history_company_approve(NULL)::text'
                              ELSE format('SELECT uber_history_company_approve(%L)::text', p_fp) END, p_session)
$$;

CREATE OR REPLACE FUNCTION _ca_row(p_ext text, p_type text, p_amount text, p_day date) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

-- Measures the plan at p_oldest and stages the days from p_oldest through
-- p_through (the morning's yesterday when NULL); returns the number of calls
-- that were not accepted.
CREATE OR REPLACE FUNCTION _ca_prepare(p_co uuid, p_oldest date, p_ext text, p_through date DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_n integer; v_bad integer := 0; v_day date; v_ans text; v_rows jsonb; v_rep jsonb;
BEGIN
  v_ans := _ca_svc(format('SELECT uber_history_state(%L::uuid)::text', p_co));
  IF v_ans NOT LIKE '{"ok": true%' THEN v_bad := v_bad + 1; END IF;
  IF NOT EXISTS (SELECT 1 FROM app_private.uber_history_plans p WHERE p.company_id = p_co AND p.measured_at IS NOT NULL) THEN
    v_ans := _ca_svc(format('SELECT uber_history_measure_save(%L::uuid, %L::jsonb, true, %L::date)::text',
                            p_co, '{}', p_oldest));
    IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'measure refused: %', v_ans; END IF;
  END IF;
  FOR v_n IN 0 .. (coalesce(p_through, _ca_morning() - 1) - p_oldest) LOOP
    v_day := p_oldest + v_n;
    IF v_n < 3 THEN
      v_rows := jsonb_build_array(_ca_row(p_ext, 'umsatz', '10.00', v_day)); v_rep := jsonb_build_array(p_ext);
    ELSE
      v_rows := '[]'; v_rep := '[]';
    END IF;
    v_ans := _ca_svc(format(
      'SELECT uber_history_day_stage(%L::uuid, %L::date, %L::jsonb, %L::jsonb, 0, true)::text',
      p_co, v_day, v_rows::text, v_rep::text));
    IF v_ans NOT LIKE '%"ok": true%' THEN v_bad := v_bad + 1; RAISE WARNING 'stage % refused: %', v_day, v_ans; END IF;
  END LOOP;
  RETURN v_bad::text;
END $$;

CREATE TEMP TABLE _ca_keep (label text PRIMARY KEY, val text NOT NULL);

-- ─── 0. fixtures (as the owner, so RLS does not apply) ──────────────────────

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  m0      date := _ca_m0();
BEGIN
  -- A supervisor of company A, and a platform account with a session.
  INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
    ('ca000000-0000-4000-8000-0000000000a5', 'ca-supervisor@test.invalid', now()),
    ('ca000000-0000-4000-8000-0000000000e1', 'ca-staff@test.invalid', now());
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status) VALUES
    ('ca000000-0000-4000-8000-0000000000a5', 'ca-supervisor@test.invalid', 'CA Supervisor', 'supervisor',
     (SELECT id FROM roles WHERE name = 'supervisor' AND company_id IS NULL LIMIT 1), co_a, 'active'),
    ('ca000000-0000-4000-8000-0000000000e1', 'ca-staff@test.invalid', 'CA Staff', 'viewer',
     (SELECT id FROM roles WHERE name = 'viewer' AND company_id IS NULL LIMIT 1), NULL, 'active');
  INSERT INTO app_private.platform_staff (user_id, role, note)
  VALUES ('ca000000-0000-4000-8000-0000000000e1', 'owner', 'ca');
  INSERT INTO auth.sessions (id, user_id)
  VALUES ('ca000000-0000-4000-8000-0000000000e2', 'ca000000-0000-4000-8000-0000000000e1');

  -- Both companies hold a live partner credential, so both are eligible.
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token) VALUES
    (co_a, 'reidey', md5('ca-a') || md5('a'), 'v1.ca.a'),
    (co_b, 'reidey', md5('ca-b') || md5('b'), 'v1.ca.b');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('ca000000-0000-4000-8000-0000000005a1', co_a, 'Approve Anna'),
    ('ca000000-0000-4000-8000-0000000005b1', co_b, 'Approve Bert');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at) VALUES
    (co_a, 'reidey', '8001', 'ca000000-0000-4000-8000-0000000005a1', 'linked', now()),
    (co_b, 'reidey', '8101', 'ca000000-0000-4000-8000-0000000005b1', 'linked', now());

  -- Company A holds a weekly Uber row, so its plan waits for a yes. Company B
  -- holds none, so its plan never waits.
  INSERT INTO income (description, amount, type, driver_name, date, week, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', 30.00, 'umsatz', 'Approve Anna', m0, 1, co_a, 'uber', m0, m0 + 6, '8001');
END $$;

-- ─── 1. who may call what ───────────────────────────────────────────────────

DO $$
DECLARE
  viewer_a constant text := 'a0000000-0000-4000-8000-000000000003';
  editor_a constant text := 'a0000000-0000-4000-8000-000000000002';
  super_a  constant text := 'ca000000-0000-4000-8000-0000000000a5';
  staff    constant text := 'ca000000-0000-4000-8000-0000000000e1';
  staff_s  constant text := 'ca000000-0000-4000-8000-0000000000e2';
  co_a     constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  w        text;
BEGIN
  PERFORM _ca_rec('anon cannot execute the read', _ca_report('anon'), 'ERR 42501 (no hint)');
  PERFORM _ca_rec('anon cannot execute the approval', _ca_approve('anon', 'x'), 'ERR 42501 (no hint)');
  PERFORM _ca_rec('the service role cannot execute the read', _ca_report('service'), 'ERR 42501 (no hint)');
  PERFORM _ca_rec('the service role cannot execute the approval', _ca_approve('service', 'x'), 'ERR 42501 (no hint)');
  FOREACH w IN ARRAY ARRAY[viewer_a, editor_a, super_a] LOOP
    PERFORM _ca_rec('read refused for ' || left(w, 8), _ca_jx(_ca_report(w), 'reason'), 'not_authorized');
    PERFORM _ca_rec('approval refused for ' || left(w, 8), _ca_jx(_ca_approve(w, 'x'), 'reason'), 'not_authorized');
  END LOOP;
  PERFORM _ca_rec('a platform account with no context has no company (read)',
    _ca_jx(_ca_report(staff, staff_s), 'reason'), 'not_authorized');
  PERFORM _ca_rec('a platform account with no context has no company (approval)',
    _ca_jx(_ca_approve(staff, 'x', staff_s), 'reason'), 'not_authorized');

  PERFORM _ca_call(staff, format($q$SELECT platform_context_open(%L, 'view')::text$q$, co_a), staff_s);
  PERFORM _ca_rec('a VIEW context is refused before the administrator check (read)',
    _ca_jx(_ca_report(staff, staff_s), 'reason'), 'platform_session_not_allowed');
  PERFORM _ca_rec('a VIEW context is refused (approval)',
    _ca_jx(_ca_approve(staff, 'x', staff_s), 'reason'), 'platform_session_not_allowed');
  PERFORM _ca_call(staff, 'SELECT platform_context_close(NULL)::text', staff_s);

  PERFORM _ca_call(staff, format($q$SELECT platform_context_open(%L, 'support', 'approval probe, long enough')::text$q$, co_a), staff_s);
  PERFORM _ca_rec('the support session is the company administrator, and still refused (read)',
    _ca_jx(_ca_report(staff, staff_s), 'reason'), 'platform_session_not_allowed');
  PERFORM _ca_rec('the support session is refused (approval)',
    _ca_jx(_ca_approve(staff, 'x', staff_s), 'reason'), 'platform_session_not_allowed');
  PERFORM _ca_call(staff, 'SELECT platform_context_close(NULL)::text', staff_s);
END $$;

-- ─── 2. the read, before and while the plan waits ───────────────────────────

DO $$
DECLARE
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  admin_b constant text := 'b0000000-0000-4000-8000-000000000001';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0      date := _ca_m0();
  r       text;
BEGIN
  PERFORM _ca_rec('no plan: the read says so', _ca_report(admin_a), '{"ok": true, "planned": false}');
  PERFORM _ca_rec('no plan: the approval is not_waiting', _ca_jx(_ca_approve(admin_a, 'x'), 'reason'), 'not_waiting');

  -- Measured, three of the staged days missing: the plan is still staging.
  PERFORM _ca_rec('the plan is created and measured, a few days staged',
    _ca_prepare(co_a, m0, '8001', m0 + 5), '0');
  r := _ca_report(admin_a);
  PERFORM _ca_rec('still staging: the phase, and no fingerprint or view',
    _ca_jx(r, 'phase') || ' ' || coalesce(_ca_jx(r, 'fingerprint'), 'null') || ' ' || coalesce(_ca_jx(r, 'view'), 'null'),
    'stage null null');
  PERFORM _ca_rec('still staging: the approval is not_waiting', _ca_jx(_ca_approve(admin_a, 'x'), 'reason'), 'not_waiting');

  -- Stage the rest of the range.
  PERFORM _ca_rec('the remaining days are staged', _ca_prepare(co_a, m0, '8001'), '0');
  r := _ca_report(admin_a);
  INSERT INTO _ca_keep VALUES ('fp1', coalesce(_ca_jx(r, 'fingerprint'), 'none'));
  PERFORM _ca_rec('waiting: phase and approved flag', _ca_jx(r, 'phase') || ' ' || _ca_jx(r, 'approved'), 'wait_approval false');
  PERFORM _ca_rec('waiting: the fingerprint is 64 lowercase hex',
    (SELECT (val ~ '^[0-9a-f]{64}$')::text FROM _ca_keep WHERE label = 'fp1'), 'true');
  PERFORM _ca_rec('waiting: the view spans the range',
    _ca_jx(r, 'view.from') || ' ' || _ca_jx(r, 'view.to'), m0 || ' ' || (_ca_morning() - 1));
  PERFORM _ca_rec('waiting: the weekly row is replaced by the three staged days',
    _ca_jx(r, 'view.replaced.weekly_rows') || ' ' || _ca_jx(r, 'view.replaced.rows_deleted') || ' '
      || _ca_jx(r, 'view.replaced.rows_inserted') || ' ' || _ca_jx(r, 'view.replaced.cents_deleted') || ' '
      || _ca_jx(r, 'view.replaced.cents_inserted'),
    '1 1 3 3000 3000');
  PERFORM _ca_rec('waiting: every closed key is present',
    (r::jsonb #> '{view}' ?& ARRAY['from','to','days_total','days_incomplete','replaced','held_weekly_rows',
       'sum_differs','changed_days','kept_reported_empty','kept_type_missing','hand_copies','hand_held','weeks'])::text
      || ' ' || (SELECT count(*) FROM jsonb_object_keys(r::jsonb #> '{view,hand_held}'))
      || ' ' || (SELECT count(*) FROM jsonb_object_keys(r::jsonb #> '{view,held_weekly_rows}')),
    'true 9 6');
  PERFORM _ca_rec('waiting: the weeks list has one entry per week, oldest first',
    (jsonb_array_length(r::jsonb #> '{view,weeks}') >= 2)::text || ' ' || _ca_jx(r, 'view.weeks.0.monday'),
    'true ' || m0);
  PERFORM _ca_rec('the answer names no driver, no company and no id',
    (r !~ 'Anna|8001|ca000000|c0000000')::text, 'true');
  PERFORM _ca_rec('the read is stable: the same state, the same fingerprint',
    _ca_jx(_ca_report(admin_a), 'fingerprint'), (SELECT val FROM _ca_keep WHERE label = 'fp1'));
  PERFORM _ca_rec('the read wrote nothing',
    (SELECT (approved_at IS NULL)::text || ' ' || coalesce(approved_by::text, 'null')
       FROM app_private.uber_history_plans WHERE company_id = co_a), 'true null');
  PERFORM _ca_rec('another company''s administrator reads its own company: no plan',
    _ca_report(admin_b), '{"ok": true, "planned": false}');
  PERFORM _ca_rec('and cannot approve this company''s plan with its fingerprint',
    _ca_jx(_ca_approve(admin_b, (SELECT val FROM _ca_keep WHERE label = 'fp1')), 'reason'), 'not_waiting');
  PERFORM _ca_rec('the plan stayed unapproved',
    (SELECT (approved_at IS NULL)::text FROM app_private.uber_history_plans WHERE company_id = co_a), 'true');
END $$;

-- ─── 3. the approval refuses what it must ───────────────────────────────────

DO $$
DECLARE
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  m0      date := _ca_m0();
  v_fp1   text := (SELECT val FROM _ca_keep WHERE label = 'fp1');
BEGIN
  PERFORM _ca_rec('a wrong fingerprint is report_changed',
    _ca_jx(_ca_approve(admin_a, repeat('0', 64)), 'reason'), 'report_changed');
  PERFORM _ca_rec('a NULL fingerprint is report_changed',
    _ca_jx(_ca_approve(admin_a, NULL), 'reason'), 'report_changed');
  PERFORM _ca_rec('an empty fingerprint is report_changed',
    _ca_jx(_ca_approve(admin_a, ''), 'reason'), 'report_changed');
  PERFORM _ca_rec('nothing moved on a refusal',
    (SELECT (approved_at IS NULL)::text || ' ' || coalesce(approved_by::text, 'null')
       FROM app_private.uber_history_plans WHERE company_id = co_a), 'true null');

  -- The state moves after the read: a hand-typed row lands in the range.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('Woche 1', 12.00, 'umsatz', 'Nobody Here', m0 + 2, co_a);
  PERFORM _ca_rec('a stale fingerprint is report_changed',
    _ca_jx(_ca_approve(admin_a, v_fp1), 'reason'), 'report_changed');
  PERFORM _ca_rec('the new read carries a different fingerprint',
    (_ca_jx(_ca_report(admin_a), 'fingerprint') IS DISTINCT FROM v_fp1)::text, 'true');
  PERFORM _ca_rec('still unapproved',
    (SELECT (approved_at IS NULL)::text FROM app_private.uber_history_plans WHERE company_id = co_a), 'true');
  PERFORM _ca_rec('no audit row for a refusal',
    (SELECT count(*)::text FROM app_private.platform_audit_log WHERE action = 'uber_history.company_approve'), '0');
END $$;

-- ─── 4. the approval ────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_fp    text;
  v_ans   text;
BEGIN
  PERFORM _ca_rec('before the yes the apply is refused',
    _ca_jx(_ca_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', co_a)), 'reason'), 'not_approved');

  v_fp := _ca_jx(_ca_report(admin_a), 'fingerprint');
  v_ans := _ca_approve(admin_a, v_fp);
  PERFORM _ca_rec('the administrator approves the report it read', v_ans, '{"ok": true, "reason": "approved"}');
  PERFORM _ca_rec('approved_at, approved_by and the fixed note are set',
    (SELECT (approved_at IS NOT NULL)::text || ' ' || approved_by::text || ' ' || approval_note
       FROM app_private.uber_history_plans WHERE company_id = co_a),
    'true ' || admin_a || ' Approved by the company administrator in the app');
  PERFORM _ca_rec('exactly one audit row, of the right action, company and actor',
    (SELECT count(*)::text || ' ' || min(category) || ' ' || min(outcome) || ' ' || min(company_id::text)
            || ' ' || min(target_type) || ' ' || min(actor_user_id::text)
       FROM app_private.platform_audit_log WHERE action = 'uber_history.company_approve'),
    '1 write ok ' || co_a || ' uber_history_plan ' || admin_a);
  PERFORM _ca_rec('the audit row carries the fingerprint and totals, and no week list',
    (SELECT (after_value->>'fingerprint' = v_fp)::text || ' ' || (after_value #> '{view}' ? 'replaced')::text
            || ' ' || (NOT (after_value #> '{view}' ? 'weeks'))::text
       FROM app_private.platform_audit_log WHERE action = 'uber_history.company_approve'),
    'true true true');
  PERFORM _ca_rec('a second approval is not_waiting',
    _ca_jx(_ca_approve(admin_a, v_fp), 'reason'), 'not_waiting');
  PERFORM _ca_rec('and writes no second audit row',
    (SELECT count(*)::text FROM app_private.platform_audit_log WHERE action = 'uber_history.company_approve'), '1');
  PERFORM _ca_rec('the read now shows phase apply, approved, no fingerprint, no view',
    (SELECT _ca_jx(r, 'phase') || ' ' || _ca_jx(r, 'approved') || ' ' || coalesce(_ca_jx(r, 'fingerprint'), 'null')
            || ' ' || coalesce(_ca_jx(r, 'view'), 'null')
       FROM (SELECT _ca_report(admin_a) AS r) x),
    'apply true null null');
END $$;

-- ─── 5. the yes lets the apply run ──────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_r  text;
BEGIN
  v_r := _ca_svc(format('SELECT uber_history_apply_week(%L::uuid)::text', co_a));
  PERFORM _ca_rec('after the yes the apply answers ok', _ca_jx(v_r, 'ok'), 'true');
  PERFORM _ca_rec('and the weekly row was replaced by days',
    (SELECT count(*)::text FROM income WHERE company_id = co_a AND source = 'uber'
        AND source_period_start <> source_period_end), '0');
END $$;

-- ─── 6. a plan that never waits ─────────────────────────────────────────────

DO $$
DECLARE
  admin_b constant text := 'b0000000-0000-4000-8000-000000000001';
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  r       text;
BEGIN
  PERFORM _ca_rec('company B''s plan is prepared', _ca_prepare(co_b, _ca_m0(), '8101'), '0');
  r := _ca_report(admin_b);
  PERFORM _ca_rec('a company that held no Uber row never waits: phase apply, no fingerprint, no view',
    _ca_jx(r, 'phase') || ' ' || coalesce(_ca_jx(r, 'fingerprint'), 'null') || ' ' || coalesce(_ca_jx(r, 'view'), 'null'),
    'apply null null');
  PERFORM _ca_rec('its approval is not_waiting',
    _ca_jx(_ca_approve(admin_b, repeat('a', 64)), 'reason'), 'not_waiting');
  PERFORM _ca_rec('and records nothing',
    (SELECT (approved_at IS NULL)::text || ' ' || coalesce(approved_by::text, 'null')
       FROM app_private.uber_history_plans WHERE company_id = co_b), 'true null');
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _ca_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _ca_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber history company approve: % of % probes did not match', v_bad, v_all;
  END IF;
  RAISE NOTICE 'uber history company approve: all % probes matched', v_all;
END $$;

ROLLBACK;
