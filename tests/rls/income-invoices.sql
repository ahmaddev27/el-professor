/*
  Umsatzrechnungen (20261224130000, 20261224140000, 20261224150000): the three tables, the
  preview and the three writers.

  What this file proves, in order:
    1. no client role writes any of the three tables, and another company
       reads nothing;
    2. the start number: an administrator only, then fixed;
    3. the figures: integer cents, hand-typed rows excluded and counted;
    4. every refusal of an issue, and that a refused issue draws no number;
    5. numbers are gapless, a repeated request id issues nothing twice;
    6. cancelling keeps the number and frees the period;
    7. an issued row is immutable for the owner too, and a company's hard
       delete still runs;
    8. a platform context, either mode, is refused before anything is read;
    9. a mutation control for the refusals that a later edit is likely to lose;
   10. an unfinished rebuild still holds the period while the platform has
       paused the pull or no live credential is left, with a control that
       restates the old body, which let both open it.

  Runs inside BEGIN ... ROLLBACK. Every date is relative to today.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _ii_as(p_user uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

/* A function answering jsonb, as p_user: 'ok', the reason of a refusal
   returned as a value, or 'ERR <sqlstate> <hint>'. */
CREATE OR REPLACE FUNCTION _ii_call(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v       jsonb;
  v_hint  text;
  v_state text;
BEGIN
  PERFORM _ii_as(p_user);
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN CASE WHEN (v ->> 'ok')::boolean THEN 'ok' ELSE v ->> 'reason' END;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '-');
END $$;

CREATE OR REPLACE FUNCTION _ii_json(p_user uuid, p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM _ii_as(p_user);
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN v;
END $$;

/* A statement: 'ok' when it affected rows, 'no_rows', or the HINT/SQLSTATE.
   p_user NULL runs it as the file's owner. */
CREATE OR REPLACE FUNCTION _ii_try(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  affected integer;
  v_hint   text;
  v_state  text;
BEGIN
  IF p_user IS NOT NULL THEN PERFORM _ii_as(p_user); END IF;
  EXECUTE p_sql;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RESET ROLE;
  RETURN CASE WHEN affected > 0 THEN 'ok' ELSE 'no_rows' END;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN CASE WHEN v_hint ~ '^[a-z_]+$' THEN v_hint ELSE v_state END;
END $$;

/* Claims are transaction-local, so the owner's own statements clear them. */
CREATE OR REPLACE FUNCTION _ii_nobody() RETURNS void
LANGUAGE sql AS $$ SELECT set_config('request.jwt.claim.sub', '', true), NULL::void $$;

CREATE OR REPLACE FUNCTION _ii_eq(p_desc text, p_got anyelement, p_want anyelement) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL: % — expected %, got %', p_desc, p_want, p_got;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

/* The Monday of a week whose fortnight is long past the correction window. */
CREATE OR REPLACE FUNCTION _ii_monday() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT date_trunc('week', (((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 40)::timestamp)::date
$$;

CREATE OR REPLACE FUNCTION _ii_uber(p_day date, p_type text, p_amount numeric, p_end date DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Uber', p_amount, p_type, 'Driver A', p_day, 'c0000000-0000-4000-8000-00000000000a',
          'uber', p_day, coalesce(p_end, p_day), 'ii-driver-a')
$$;

CREATE OR REPLACE FUNCTION _ii_preview_sql(p_from date, p_to date, p_split text) RETURNS text
LANGUAGE sql AS $$
  SELECT format('SELECT public.income_invoice_preview(%L, %L, %L)', p_from, p_to, p_split)
$$;

/* The figures a person would confirm: what the preview answers now. */
CREATE OR REPLACE FUNCTION _ii_expected(p_from date, p_to date, p_split text) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_agg(jsonb_build_object(
           'start', s -> 'start', 'end', s -> 'end',
           'bargeld_cents', s -> 'bargeld_cents', 'umsatz_cents', s -> 'umsatz_cents',
           'trinkgeld_cents', s -> 'trinkgeld_cents', 'aktionen_cents', s -> 'aktionen_cents') ORDER BY n)
    FROM jsonb_array_elements(_ii_json('a0000000-0000-4000-8000-000000000001',
           _ii_preview_sql(p_from, p_to, p_split)) -> 'segments') WITH ORDINALITY AS t(s, n)
$$;

CREATE OR REPLACE FUNCTION _ii_issue_sql(p_req uuid, p_from date, p_to date, p_split text, p_expected jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT format('SELECT public.income_invoice_issue(%L, %L, %L, %L, %L::jsonb)',
                p_req, p_from, p_to, p_split, p_expected)
$$;

CREATE OR REPLACE FUNCTION _ii_next() RETURNS bigint
LANGUAGE sql AS $$
  SELECT next_number FROM income_invoice_series WHERE company_id = 'c0000000-0000-4000-8000-00000000000a'
$$;

/* Section 10: the history word the preview gives the second week, and what an
   issue over the days after it answers. Leaves no claims behind. */
CREATE OR REPLACE FUNCTION _ii_history_holds(p_desc text, p_history text, p_issue text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  editor_a uuid := 'a0000000-0000-4000-8000-000000000002';
  m date := _ii_monday();
BEGIN
  PERFORM _ii_eq(p_desc || ': the preview',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', p_history);
  PERFORM _ii_eq(p_desc || ': the issue',
    _ii_call(editor_a, _ii_issue_sql(gen_random_uuid(), m + 14, m + 19, 'single',
      _ii_expected(m + 14, m + 19, 'single'))), p_issue);
  PERFORM _ii_nobody();
END $$;

-- ─── fixtures ───────────────────────────────────────────────────────────────

DO $$
DECLARE m date := _ii_monday();
BEGIN
  -- Week one, the anchor: 226,26 Bar, 664,19 Umsatz, 28,00 Trinkgeld.
  PERFORM _ii_uber(m, 'bargeld', 226.26);
  PERFORM _ii_uber(m, 'umsatz', 664.19);
  PERFORM _ii_uber(m, 'trinkgeld', 28.00);
  -- Week two.
  PERFORM _ii_uber(m + 7, 'umsatz', 100.00);
  PERFORM _ii_uber(m + 8, 'bargeld', 30.00);
  PERFORM _ii_uber(m + 8, 'aktionen', 5.50);
  -- Typed by hand inside week one: never counted.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('Hand', 999.00, 'umsatz', 'Driver A', m + 1, 'c0000000-0000-4000-8000-00000000000a');
END $$;

-- ─── 1. access ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['income_invoice_series', 'income_invoice_documents', 'income_invoices'] LOOP
    PERFORM _ii_eq('1 an administrator cannot delete from ' || tbl,
      _ii_try(admin_a, format('DELETE FROM public.%I', tbl)), '42501');
    PERFORM _ii_eq('1 an administrator cannot update ' || tbl,
      _ii_try(admin_a, format('UPDATE public.%I SET company_id = company_id', tbl)), '42501');
  END LOOP;
  PERFORM _ii_eq('1 an administrator cannot insert a series',
    _ii_try(admin_a, $q$INSERT INTO income_invoice_series (company_id, start_number, next_number)
      VALUES ('c0000000-0000-4000-8000-00000000000a', 1, 1)$q$), '42501');
END $$;

-- ─── 2 to 6 ─────────────────────────────────────────────────────────────────

DO $$
DECLARE
  co_a     uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a  uuid := 'a0000000-0000-4000-8000-000000000001';
  editor_a uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a uuid := 'a0000000-0000-4000-8000-000000000003';
  admin_b  uuid := 'b0000000-0000-4000-8000-000000000001';
  m date := _ii_monday();
  latest date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 8;
  req1 uuid := '1e000000-0000-4000-8000-000000000001';
  req2 uuid := '1e000000-0000-4000-8000-000000000002';
  v jsonb;
  seg jsonb;
  expected jsonb;
  inv uuid;
BEGIN
  PERFORM _ii_eq('2 an editor cannot set the start number',
    _ii_call(editor_a, 'SELECT public.income_invoice_series_set(100)'), 'not_authorized');
  PERFORM _ii_eq('2 zero is refused',
    _ii_call(admin_a, 'SELECT public.income_invoice_series_set(0)'), 'invalid_request');
  PERFORM _ii_eq('2 before a start number nothing is issued',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', _ii_expected(m, m + 13, 'weekly'))),
    'series_not_set');
  PERFORM _ii_eq('2 the administrator sets it',
    _ii_call(admin_a, 'SELECT public.income_invoice_series_set(100)'), 'ok');

  -- 3. the figures. The seed row carries the column default as company name.
  UPDATE company_settings SET company_name = 'Y&A Mobility', legal_company_name = NULL,
         street = NULL, house_number = NULL, postal_code = NULL, city = NULL
   WHERE company_id = co_a;
  v := _ii_json(editor_a, _ii_preview_sql(m, m + 13, 'weekly'));
  PERFORM _ii_eq('3 the column default is never printed as a name', v #>> '{letterhead,name}', 'Test A');
  PERFORM _ii_eq('3 two weekly segments', jsonb_array_length(v -> 'segments'), 2);
  seg := v -> 'segments' -> 0;
  PERFORM _ii_eq('3 Bar', (seg ->> 'bargeld_cents')::bigint, 22626::bigint);
  PERFORM _ii_eq('3 Umsatz', (seg ->> 'umsatz_cents')::bigint, 66419::bigint);
  PERFORM _ii_eq('3 Trinkgeld', (seg ->> 'trinkgeld_cents')::bigint, 2800::bigint);
  PERFORM _ii_eq('3 the hand row is counted', (seg ->> 'hand_rows_excluded')::integer, 1);
  PERFORM _ii_eq('3 and its sum is reported', (v #>> '{hand,umsatz_cents}')::bigint, 99900::bigint);
  PERFORM _ii_eq('3 six days of week one hold no Uber row', (seg ->> 'days_without_uber')::integer, 6);
  PERFORM _ii_eq('3 one row for the whole period',
    jsonb_array_length(_ii_json(editor_a, _ii_preview_sql(m, m + 13, 'single')) -> 'segments'), 1);
  PERFORM _ii_eq('3 another company previews none of it',
    (_ii_json(admin_b, _ii_preview_sql(m, m + 13, 'single')) ->> 'uber_rows')::integer, 0);

  -- 4. refusals.
  expected := _ii_expected(m, m + 13, 'weekly');
  PERFORM _ii_eq('4 an incomplete letterhead',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', expected)), 'letterhead_incomplete');
  UPDATE company_settings SET legal_company_name = 'Test A GmbH', street = 'Musterweg',
         house_number = '1', postal_code = '12345', city = 'Musterstadt'
   WHERE company_id = co_a;

  PERFORM _ii_eq('4 a viewer issues nothing',
    _ii_call(viewer_a, _ii_issue_sql(req1, m, m + 13, 'weekly', expected)), 'not_authorized');
  PERFORM _ii_eq('4 no segments confirmed',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', '[]'::jsonb)), 'invalid_request');
  PERFORM _ii_eq('4 eight days are not yet over',
    _ii_call(editor_a, _ii_issue_sql(req1, m, latest + 1, 'single',
      _ii_expected(m, latest + 1, 'single'))), 'period_in_correction_window');
  PERFORM _ii_eq('4 a day that has not finished',
    _ii_call(editor_a, _ii_issue_sql(req1, m, latest + 30, 'single',
      _ii_expected(m, latest + 30, 'single'))), 'period_not_over');
  PERFORM _ii_eq('4 figures that changed since the preview',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly',
      jsonb_set(expected, '{0,umsatz_cents}', '1'))), 'figures_changed');
  PERFORM _ii_eq('4 a period with no Uber row',
    _ii_call(editor_a, _ii_issue_sql(req1, m - 14, m - 8, 'single',
      _ii_expected(m - 14, m - 8, 'single'))), 'no_uber_rows');
  PERFORM _ii_uber(m + 20, 'umsatz', 1.00, m + 26);
  PERFORM _ii_eq('4 a weekly row the period would cut',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 22, 'weekly',
      _ii_expected(m, m + 22, 'weekly'))), 'multi_day_row_cut');
  PERFORM _ii_eq('4 no refused issue drew a number', _ii_next(), 100::bigint);

  -- 5. numbers.
  PERFORM _ii_eq('5 an editor issues', _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', expected)), 'ok');
  PERFORM _ii_eq('5 two numbers from the start number',
    (SELECT string_agg(number::text, ',' ORDER BY position) FROM income_invoices WHERE company_id = co_a), '100,101');
  PERFORM _ii_eq('5 the generated columns: Überweisungssumme and total',
    (SELECT transferred_cents || '/' || transfer_total_cents || '/' || total_excl_tips_cents
       FROM income_invoices WHERE company_id = co_a AND number = 100), '43793/46593/66419');
  v := _ii_json(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', expected));
  PERFORM _ii_eq('5 the same request answers a replay', v ->> 'replay', 'true');
  PERFORM _ii_eq('5 and draws no number', _ii_next(), 102::bigint);
  PERFORM _ii_eq('5 the same id for another request',
    _ii_call(editor_a, _ii_issue_sql(req1, m, m + 13, 'single', _ii_expected(m, m + 13, 'single'))),
    'request_id_conflict');
  PERFORM _ii_eq('5 a period already invoiced',
    _ii_call(editor_a, _ii_issue_sql(gen_random_uuid(), m, m + 6, 'weekly',
      _ii_expected(m, m + 6, 'weekly'))), 'overlapping_invoice');
  PERFORM _ii_eq('5 the start number is now fixed',
    _ii_call(admin_a, 'SELECT public.income_invoice_series_set(1)'), 'series_in_use');
  PERFORM _ii_eq('5 another company reads no invoice',
    (_ii_json(admin_b, 'SELECT jsonb_build_object(''n'', count(*)) FROM income_invoices') ->> 'n')::integer, 0);
  PERFORM _ii_eq('5 control: a viewer of this company reads both',
    (_ii_json(viewer_a, 'SELECT jsonb_build_object(''n'', count(*)) FROM income_invoices') ->> 'n')::integer, 2);

  -- 6. cancel.
  SELECT id INTO inv FROM income_invoices WHERE company_id = co_a AND number = 100;
  PERFORM _ii_eq('6 an editor cannot cancel',
    _ii_call(editor_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''x'')', inv)), 'not_authorized');
  PERFORM _ii_eq('6 another company cannot cancel it',
    _ii_call(admin_b, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''x'')', inv)), 'not_found');
  PERFORM _ii_eq('6 a reason is required',
    _ii_call(admin_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''  '')', inv)), 'invalid_request');
  PERFORM _ii_eq('6 one unknown id cancels nothing',
    _ii_call(admin_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid, gen_random_uuid()], ''x'')', inv)),
    'not_found');
  PERFORM _ii_eq('6 the administrator cancels',
    _ii_call(admin_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''Falscher Zeitraum'')', inv)), 'ok');
  PERFORM _ii_eq('6 a second time changes nothing',
    (_ii_json(admin_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''y'')', inv))
      ->> 'already_cancelled')::integer, 1);
  PERFORM _ii_eq('6 the first reason stays',
    (SELECT cancel_reason FROM income_invoices WHERE id = inv), 'Falscher Zeitraum');
  PERFORM _ii_eq('6 the period is free again, with a new number',
    _ii_call(editor_a, _ii_issue_sql(req2, m, m + 6, 'weekly',
      _ii_expected(m, m + 6, 'weekly'))), 'ok');
  PERFORM _ii_eq('6 the cancelled number is not reused',
    (SELECT string_agg(number || ':' || status, ',' ORDER BY number) FROM income_invoices WHERE company_id = co_a),
    '100:cancelled,101:issued,102:issued');
  PERFORM _ii_eq('6 a document with one live row still replays',
    _ii_json(editor_a, _ii_issue_sql(req1, m, m + 13, 'weekly', expected)) ->> 'replay', 'true');
  SELECT id INTO inv FROM income_invoices WHERE company_id = co_a AND number = 102;
  expected := _ii_expected(m, m + 6, 'weekly');
  PERFORM _ii_eq('6 the administrator cancels the new document',
    _ii_call(admin_a, format('SELECT public.income_invoice_cancel(ARRAY[%L::uuid], ''x'')', inv)), 'ok');
  PERFORM _ii_eq('6 a wholly cancelled document never replays',
    _ii_call(editor_a, _ii_issue_sql(req2, m, m + 6, 'weekly', expected)), 'request_cancelled');
  PERFORM _ii_eq('6 and draws no number', _ii_next(), 103::bigint);
END $$;

-- ─── 7. immutability, as the owner ──────────────────────────────────────────

DO $$
DECLARE co_a text := 'c0000000-0000-4000-8000-00000000000a';
BEGIN
  PERFORM _ii_eq('7 a figure cannot be edited',
    _ii_try(NULL, format('UPDATE income_invoices SET umsatz_cents = 1 WHERE company_id = %L AND number = 101', co_a)),
    'income_invoice_immutable');
  PERFORM _ii_eq('7 a cancelled row cannot be revived',
    _ii_try(NULL, format($q$UPDATE income_invoices SET status = 'issued', cancelled_at = NULL,
      cancelled_by = NULL, cancel_reason = NULL WHERE company_id = %L AND number = 100$q$, co_a)),
    'income_invoice_immutable');
  PERFORM _ii_eq('7 an invoice cannot be deleted',
    _ii_try(NULL, format('DELETE FROM income_invoices WHERE company_id = %L', co_a)), 'income_invoice_immutable');
  PERFORM _ii_eq('7 nor its document',
    _ii_try(NULL, format('DELETE FROM income_invoice_documents WHERE company_id = %L', co_a)),
    'income_invoice_immutable');
  PERFORM _ii_eq('7 the series never moves back',
    _ii_try(NULL, format('UPDATE income_invoice_series SET next_number = 100 WHERE company_id = %L', co_a)),
    'income_invoice_immutable');
  PERFORM _ii_eq('7 the letterhead stays as printed',
    _ii_try(NULL, format('UPDATE income_invoice_documents SET lh_name = ''x'' WHERE company_id = %L', co_a)),
    'income_invoice_immutable');
END $$;

-- ─── 8. a platform context, either mode ─────────────────────────────────────

CREATE TABLE IF NOT EXISTS auth.sessions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  not_after  timestamptz
);
INSERT INTO auth.sessions (id, user_id)
VALUES ('5e2b0000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001')
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  co_a    uuid := 'c0000000-0000-4000-8000-00000000000a';
  super_u uuid := '50000000-0000-4000-8000-000000000001';
  mode    text;
  v       jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.session_id', '5e2b0000-0000-4000-8000-000000000001', true);
  FOREACH mode IN ARRAY ARRAY['support', 'view'] LOOP
    PERFORM _ii_as(super_u);
    v := CASE WHEN mode = 'support' THEN public.platform_context_open(co_a, 'support', 'II Ticket')
              ELSE public.platform_context_open(co_a, 'view') END;
    RESET ROLE;
    PERFORM _ii_eq('8 ' || mode || ': the context opens', v ->> 'success', 'true');
    PERFORM _ii_eq('8 ' || mode || ': no issue, before the arguments are read',
      _ii_call(super_u, 'SELECT public.income_invoice_issue(NULL, NULL, NULL, NULL, NULL)'),
      'ERR 42501 platform_session_not_allowed');
    PERFORM _ii_eq('8 ' || mode || ': no cancel',
      _ii_call(super_u, 'SELECT public.income_invoice_cancel(NULL, NULL)'),
      'ERR 42501 platform_session_not_allowed');
    PERFORM _ii_eq('8 ' || mode || ': no start number',
      _ii_call(super_u, 'SELECT public.income_invoice_series_set(5)'),
      'ERR 42501 platform_session_not_allowed');
  END LOOP;
END $$;

-- ─── 9. a rebuild in progress, and mutation controls ────────────────────────

DO $$
DECLARE
  co_a     uuid := 'c0000000-0000-4000-8000-00000000000a';
  editor_a uuid := 'a0000000-0000-4000-8000-000000000002';
  m date := _ii_monday();
  v_def text;
BEGIN
  PERFORM _ii_nobody();
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token)
  VALUES (co_a, 'reidey', md5('ii-a') || md5('ii'), 'v1.ii.a');
  INSERT INTO app_private.uber_history_plans (company_id, had_uber_rows) VALUES (co_a, false);
  PERFORM _ii_eq('9 a running rebuild',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', 'open');
  PERFORM _ii_eq('9 blocks the issue',
    _ii_call(editor_a, _ii_issue_sql(gen_random_uuid(), m + 14, m + 19, 'single',
      _ii_expected(m + 14, m + 19, 'single'))), 'history_open');
  DELETE FROM app_private.uber_history_plans WHERE company_id = co_a;
  PERFORM _ii_eq('9 control: without the plan it is not',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', 'none');

  -- Week two is passed over for its re-ask while week three is applied, so
  -- `applied_through` lies past a week that will still change.
  INSERT INTO app_private.uber_history_plans
    (company_id, had_uber_rows, measured_at, oldest_day, stage_end, applied_through)
  VALUES (co_a, false, now(), m, m + 20, m + 14);
  INSERT INTO app_private.uber_history_weeks (company_id, monday, examined_at, applied_at)
  VALUES (co_a, m, now(), now()), (co_a, m + 14, now(), now());
  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, complete)
  VALUES (co_a, m + 8, '[]', '[]', false);
  PERFORM _ii_eq('9 a week awaiting its re-ask behind applied_through is open',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', 'open');
  PERFORM _ii_eq('9 a period before that week is not',
    _ii_json(editor_a, _ii_preview_sql(m, m + 6, 'single')) ->> 'history', 'none');
  -- Examined, nothing moved, nothing staged since: done without `applied_at`.
  UPDATE app_private.uber_history_days SET complete = true WHERE company_id = co_a;
  INSERT INTO app_private.uber_history_weeks (company_id, monday, examined_at)
  VALUES (co_a, m + 7, now());
  PERFORM _ii_eq('9 control: a week that moved nothing is done',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', 'none');
  UPDATE app_private.uber_history_weeks SET held_reason = 'changed_since_approval'
   WHERE company_id = co_a AND monday = m + 7;
  PERFORM _ii_eq('9 a held week behind applied_through is waiting',
    _ii_json(editor_a, _ii_preview_sql(m + 7, m + 13, 'single')) ->> 'history', 'waiting');
  DELETE FROM app_private.uber_history_plans WHERE company_id = co_a;

  -- Without the overlap trigger the owner can write an overlapping row.
  ALTER TABLE income_invoices DISABLE TRIGGER income_invoices_guard;
  PERFORM _ii_eq('9 mutation: the overlap rule is the trigger''s',
    _ii_try(NULL, $q$INSERT INTO income_invoices (company_id, document_id, position, number, period_start,
        period_end, bargeld_cents, umsatz_cents, trinkgeld_cents, aktionen_cents, uber_rows,
        hand_rows_excluded, days_without_uber)
      SELECT company_id, document_id, 9, 900, period_start, period_end, 0, 0, 0, 0, 0, 0, 0
        FROM income_invoices WHERE number = 101
         AND company_id = 'c0000000-0000-4000-8000-00000000000a'$q$), 'ok');
  ALTER TABLE income_invoices ENABLE ALWAYS TRIGGER income_invoices_guard;

  -- With the window removed, an unfinished period is no longer refused for it.
  v_def := pg_get_functiondef('public.income_invoice_issue(uuid, date, date, text, jsonb)'::regprocedure);
  IF position('p_to > (v_view ->> ''latest_issuable_day'')::date' IN v_def) = 0 THEN
    RAISE EXCEPTION 'FAIL: the correction-window mutation matches nothing';
  END IF;
  EXECUTE replace(v_def, 'p_to > (v_view ->> ''latest_issuable_day'')::date', 'false');
  PERFORM _ii_eq('9 mutation: the correction window is this line''s',
    _ii_call(editor_a, _ii_issue_sql(gen_random_uuid(),
      ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 7,
      ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 7, 'single',
      _ii_expected(((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 7,
                   ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 7, 'single'))),
    'no_uber_rows');
  EXECUTE v_def;
END $$;

-- ─── 10. a paused pull or a lost credential, with a rebuild unfinished ──────
--
-- A pause stops the job, not the plan: the job takes the unapplied weeks up
-- again once the company is listed again, so the period stays held throughout.
-- Section 9's credential is still live here.

DO $$
DECLARE
  co_a       uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a    uuid := 'a0000000-0000-4000-8000-000000000001';
  m          date := _ii_monday();
  v_approval bigint;
  v_cred     uuid;
  v_def      text;
  c_new      CONSTANT text := 'IF NOT FOUND OR v_plan.finished_at IS NOT NULL THEN';
  c_old      CONSTANT text := 'IF NOT FOUND OR v_plan.finished_at IS NOT NULL'
                              || ' OR app_private.uber_history_eligible(v_company) IS NOT TRUE THEN';
BEGIN
  PERFORM _ii_nobody();
  -- The row platform_uber_pull_set_paused writes for a pause.
  INSERT INTO public.uber_pull_schedules (company_id, enabled) VALUES (co_a, false)
  ON CONFLICT (company_id) DO UPDATE SET enabled = false;
  PERFORM _ii_eq('10 the pause makes the company ineligible',
    app_private.uber_history_eligible(co_a), false);

  -- A rebuild that has not measured yet.
  INSERT INTO app_private.uber_history_plans (company_id, had_uber_rows) VALUES (co_a, false);
  PERFORM _ii_history_holds('10 paused, a rebuild not yet measured', 'open', 'history_open');
  DELETE FROM app_private.uber_history_plans WHERE company_id = co_a;

  -- The administrator approved three weeks, and none of them is applied yet.
  INSERT INTO app_private.uber_history_approvals
    (company_id, plan_created_at, approved_at, approved_by, approval_note, fingerprint, weeks)
  VALUES (co_a, now(), now(), admin_a, 'Kit', md5('ii-report') || md5('ii-report'), 3)
  RETURNING id INTO v_approval;
  INSERT INTO app_private.uber_history_plans
    (company_id, had_uber_rows, measured_at, oldest_day, stage_end,
     approved_at, approval_note, approved_by, approval_id)
  VALUES (co_a, true, now(), m, m + 20, now(), 'Kit', admin_a, v_approval);
  INSERT INTO app_private.uber_history_weeks (company_id, monday, approval_id, approved_hash, approved_moves)
  SELECT co_a, w, v_approval, md5('ii-week') || md5('ii-week'), true
    FROM unnest(ARRAY[m, m + 7, m + 14]) AS w;
  PERFORM _ii_history_holds('10 paused, approved weeks not yet applied', 'open', 'history_open');

  -- The platform resumes the pull.
  UPDATE public.uber_pull_schedules SET enabled = true WHERE company_id = co_a;
  PERFORM _ii_eq('10 control: the resume makes the company eligible again',
    app_private.uber_history_eligible(co_a), true);
  PERFORM _ii_history_holds('10 resumed', 'open', 'history_open');

  -- No live credential is left.
  UPDATE app_private.partner_credentials SET disabled_at = now()
   WHERE company_id = co_a AND partner = 'reidey' AND disabled_at IS NULL
  RETURNING id INTO v_cred;
  PERFORM _ii_eq('10 the lost credential makes the company ineligible',
    app_private.uber_history_eligible(co_a), false);
  PERFORM _ii_history_holds('10 no live credential', 'open', 'history_open');

  -- Control: the plan's own state still frees the period.
  UPDATE app_private.uber_history_plans SET finished_at = now() WHERE company_id = co_a;
  PERFORM _ii_history_holds('10 control: a finished plan holds nothing', 'none', 'no_uber_rows');
  UPDATE app_private.uber_history_plans SET finished_at = NULL WHERE company_id = co_a;

  -- Control: the old body of 20261224140000 let both open the period.
  v_def := pg_get_functiondef('public.income_invoice_history_state(date)'::regprocedure);
  IF position(c_new IN v_def) = 0 THEN
    RAISE EXCEPTION 'FAIL: the old-body control matches nothing';
  END IF;
  EXECUTE replace(v_def, c_new, c_old);
  PERFORM _ii_history_holds('10 control: the old body frees the period without a credential',
    'none', 'no_uber_rows');
  UPDATE app_private.partner_credentials SET disabled_at = NULL WHERE id = v_cred;
  UPDATE public.uber_pull_schedules SET enabled = false WHERE company_id = co_a;
  PERFORM _ii_history_holds('10 control: the old body frees the period during a pause',
    'none', 'no_uber_rows');
  UPDATE public.uber_pull_schedules SET enabled = true WHERE company_id = co_a;
  PERFORM _ii_history_holds('10 control: the old body held it only while pulled',
    'open', 'history_open');
  EXECUTE v_def;
  UPDATE public.uber_pull_schedules SET enabled = false WHERE company_id = co_a;
  PERFORM _ii_history_holds('10 the restored body holds it during the pause again',
    'open', 'history_open');

  DELETE FROM app_private.uber_history_plans WHERE company_id = co_a;
  DELETE FROM app_private.uber_history_approvals WHERE company_id = co_a;
  DELETE FROM public.uber_pull_schedules WHERE company_id = co_a;
END $$;

-- ─── the company's hard delete still runs ───────────────────────────────────

DO $$
DECLARE co uuid := '1e000000-0000-4000-8000-0000000000c1';
BEGIN
  PERFORM _ii_nobody();
  INSERT INTO companies (id, name, slug) VALUES (co, 'II delete', 'ii-delete');
  INSERT INTO income_invoice_series (company_id, start_number, next_number) VALUES (co, 1, 2);
  INSERT INTO income_invoice_documents (id, company_id, request_id, request_fingerprint, period_from,
    period_to, split_mode, rule_version, lh_name)
  VALUES ('1e000000-0000-4000-8000-0000000000d1', co, gen_random_uuid(), 'x', '2023-01-02', '2023-01-08',
    'single', 'v1', 'II');
  INSERT INTO income_invoices (company_id, document_id, position, number, period_start, period_end,
    bargeld_cents, umsatz_cents, trinkgeld_cents, aktionen_cents, uber_rows, hand_rows_excluded,
    days_without_uber)
  VALUES (co, '1e000000-0000-4000-8000-0000000000d1', 1, 1, '2023-01-02', '2023-01-08', 0, 1, 0, 0, 1, 0, 6);
  DELETE FROM companies WHERE id = co;
  PERFORM _ii_eq('the invoices went with the company',
    (SELECT count(*) FROM income_invoices WHERE company_id = co)::integer, 0);
END $$;

ROLLBACK;
