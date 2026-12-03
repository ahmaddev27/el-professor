/*
  Panel R3 (20261203100000): the referral codes and the invoice generator are
  platform writes through audited RPCs, like every other one since plan 3.5.

  Runs after assertions.sql and the matrix, against the same throwaway database,
  as supabase_admin. Every check raises on failure; a silent run is a pass. The
  whole file is one transaction rolled back at the end.

  What is covered, in order:
    1. shape        EXECUTE held by authenticated alone on the four RPCs, by no
                    API role on the shared quote helper; referrals carry no
                    company, so there is no "another company's row" to refuse
    2. refusals     a role without the capability gets `denied`, exactly ONE
                    denied audit row naming the action, and no change, for each
                    of the four; a company admin is recorded with no role
    3. denied cap   45 refused calls leave 30 rows, not 45
    4. referrals    each valid call writes exactly one ok row with the values
                    before and after; the stored text is normalised; a taken
                    code, an empty name and a missing row are recorded errors
    5. generator    what it creates is what the quote says, on the billing day,
                    numbered, open, cash; an existing period is skipped and a
                    second run creates nothing; a company with no active
                    subscription is answered, not dropped; the argument contract
    6. audit bound  900 invoices in one call: the row lists 500 ids, says it is
                    truncated, and stays under audit_write's 32768 bytes
    7. mutation     every check above is run once more against a copy of the
       controls     function with the property removed, and must fail there

  The mutation controls rewrite a function's live definition inside a
  subtransaction that is always rolled back, from its own catalogue text, so a
  control cannot drift from the function it guards: a fragment that no longer
  occurs exactly once fails the run.
*/

\set ON_ERROR_STOP on

BEGIN;

-- ─── GoTrue stubs (as in platform-rpcs.sql) ─────────────────────────────────

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _pac_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- NULL is a failure: a check that could not be evaluated proved nothing.
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_desc;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

/** A check answers NULL when it holds, or what it found instead. */
CREATE OR REPLACE FUNCTION _pac_holds(p_desc text, p_result text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_result IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: % — %', p_desc, p_result;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _pac_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE NONE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

/** A user id becomes that authenticated caller, signed in with a password. */
CREATE OR REPLACE FUNCTION _pac_become(p_user uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM _pac_reset();
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  -- Since 20260919130000 a platform capability needs a password sign-in.
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

/** Runs p_sql as p_user and keeps what it did; the scalar, or `ERR <sqlstate> <message>`. */
CREATE OR REPLACE FUNCTION _pac_do(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out   text;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _pac_become(p_user);
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, '<null>');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    v_out := 'ERR ' || v_state || ' ' || v_msg;
  END;
  PERFORM _pac_reset();
  -- The last answer, for a section that wants more than the check read.
  PERFORM set_config('pac.last', v_out, true);
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION _pac_reason(p_answer text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  RETURN p_answer::jsonb ->> 'reason';
EXCEPTION WHEN OTHERS THEN
  RETURN p_answer;
END $$;

CREATE OR REPLACE FUNCTION _pac_last() RETURNS jsonb
LANGUAGE sql AS $$ SELECT current_setting('pac.last')::jsonb $$;

CREATE OR REPLACE FUNCTION _pac_log_from() RETURNS bigint
LANGUAGE sql AS $$ SELECT coalesce(max(id), 0) FROM app_private.platform_audit_log $$;

/**
  The refusal check. NULL when p_sql, run as p_user, answered `denied`, left
  exactly one audit row — outcome denied, action p_action, actor p_user — and
  p_state_sql (run as the owner) reads the same before and after.
*/
CREATE OR REPLACE FUNCTION _pac_denied(p_user uuid, p_sql text, p_action text, p_state_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_from   bigint := _pac_log_from();
  v_before text;
  v_after  text;
  v_answer text;
  v_rows   bigint;
  v_row    app_private.platform_audit_log%ROWTYPE;
BEGIN
  EXECUTE p_state_sql INTO v_before;
  v_answer := _pac_do(p_user, p_sql);
  EXECUTE p_state_sql INTO v_after;
  IF _pac_reason(v_answer) IS DISTINCT FROM 'denied' THEN
    RETURN 'answered ' || left(v_answer, 300);
  END IF;
  SELECT count(*) INTO v_rows FROM app_private.platform_audit_log WHERE id > v_from;
  IF v_rows <> 1 THEN
    RETURN format('%s audit rows, not 1', v_rows);
  END IF;
  SELECT * INTO v_row FROM app_private.platform_audit_log WHERE id > v_from;
  IF v_row.outcome IS DISTINCT FROM 'denied' OR v_row.action IS DISTINCT FROM p_action
     OR v_row.actor_user_id IS DISTINCT FROM p_user THEN
    RETURN format('the row reads %s / %s / %s', v_row.outcome, v_row.action, v_row.actor_user_id);
  END IF;
  IF v_before IS DISTINCT FROM v_after THEN
    RETURN format('the state moved from %s to %s', v_before, v_after);
  END IF;
  RETURN NULL;
END $$;

/**
  The success check. NULL when p_sql, run as p_user, answered success and left
  exactly one ok row for p_action by p_user whose before value carries
  p_before_key (or is NULL when p_before_key is NULL) and whose after value
  carries p_after_key (or is NULL when p_after_key is NULL).
*/
CREATE OR REPLACE FUNCTION _pac_ok_row(p_user uuid, p_sql text, p_action text,
                                       p_before_key text, p_after_key text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_from   bigint := _pac_log_from();
  v_answer text;
  v_rows   bigint;
  v_row    app_private.platform_audit_log%ROWTYPE;
BEGIN
  v_answer := _pac_do(p_user, p_sql);
  IF v_answer LIKE 'ERR%' OR (v_answer::jsonb ->> 'success') IS DISTINCT FROM 'true' THEN
    RETURN 'answered ' || left(v_answer, 300);
  END IF;
  SELECT count(*) INTO v_rows FROM app_private.platform_audit_log WHERE id > v_from;
  IF v_rows <> 1 THEN
    RETURN format('%s audit rows, not 1', v_rows);
  END IF;
  SELECT * INTO v_row FROM app_private.platform_audit_log WHERE id > v_from;
  IF v_row.outcome IS DISTINCT FROM 'ok' OR v_row.action IS DISTINCT FROM p_action
     OR v_row.category IS DISTINCT FROM 'write'
     OR v_row.actor_user_id IS DISTINCT FROM p_user OR v_row.actor_role IS NULL THEN
    RETURN format('the row reads %s / %s / %s / %s / %s',
                  v_row.category, v_row.outcome, v_row.action, v_row.actor_user_id, v_row.actor_role);
  END IF;
  IF (p_before_key IS NULL AND v_row.before_value IS NOT NULL)
     OR (p_before_key IS NOT NULL AND NOT coalesce(v_row.before_value ? p_before_key, false)) THEN
    RETURN 'before value is ' || coalesce(v_row.before_value::text, 'NULL');
  END IF;
  IF (p_after_key IS NULL AND v_row.after_value IS NOT NULL)
     OR (p_after_key IS NOT NULL AND NOT coalesce(v_row.after_value ? p_after_key, false)) THEN
    RETURN 'after value is ' || coalesce(left(v_row.after_value::text, 300), 'NULL');
  END IF;
  RETURN NULL;
END $$;

/** The denied cap: how many rows 45 refused calls by p_user leave. NULL when exactly 30. */
CREATE OR REPLACE FUNCTION _pac_cap(p_user uuid) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_from bigint := _pac_log_from();
  v_rows bigint;
  i      integer;
BEGIN
  IF EXISTS (SELECT 1 FROM app_private.platform_audit_log
              WHERE actor_user_id = p_user AND outcome = 'denied') THEN
    RETURN 'the actor already holds denied rows, so the count would measure nothing';
  END IF;
  FOR i IN 1 .. 45 LOOP
    PERFORM _pac_do(p_user, format('SELECT platform_referral_code_delete(%L)::text', gen_random_uuid()));
  END LOOP;
  SELECT count(*) INTO v_rows FROM app_private.platform_audit_log WHERE id > v_from;
  RETURN CASE WHEN v_rows = 30 THEN NULL ELSE format('%s rows, not 30', v_rows) END;
END $$;

/**
  The generator's skip. NULL when a first call for (month, year) on p_companies
  creates one invoice each, and a second creates nothing, adds no invoice row
  and answers every company `already_invoiced`.
*/
CREATE OR REPLACE FUNCTION _pac_twice(p_owner uuid, p_month integer, p_year integer, p_companies uuid[]) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_call   text := format('SELECT platform_invoices_generate(%s, %s, %L::uuid[])::text', p_month, p_year, p_companies);
  v_first  jsonb;
  v_second jsonb;
  v_count  bigint;
  v_again  bigint;
BEGIN
  v_first := _pac_do(p_owner, v_call)::jsonb;
  IF jsonb_array_length(v_first -> 'created') <> cardinality(p_companies) THEN
    RETURN 'first run: ' || v_first::text;
  END IF;
  SELECT count(*) INTO v_count FROM subscription_invoices
   WHERE invoice_month = p_month AND invoice_year = p_year AND company_id = ANY (p_companies);
  v_second := _pac_do(p_owner, v_call)::jsonb;
  SELECT count(*) INTO v_again FROM subscription_invoices
   WHERE invoice_month = p_month AND invoice_year = p_year AND company_id = ANY (p_companies);
  IF jsonb_array_length(v_second -> 'created') <> 0 OR v_again <> v_count THEN
    RETURN format('second run created %s, the period holds %s invoices where it held %s',
                  jsonb_array_length(v_second -> 'created'), v_again, v_count);
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_second -> 'skipped') e
              WHERE e ->> 'reason' IS DISTINCT FROM 'already_invoiced') THEN
    RETURN 'second run skipped for another reason: ' || (v_second -> 'skipped')::text;
  END IF;
  RETURN NULL;
END $$;

/**
  Parity with the quote. NULL when every invoice a call creates carries the
  amount platform_invoice_quotes named for that company and period, read
  before the call (the first-invoice rule looks at earlier invoices, so after
  the call the quote may change).
*/
CREATE OR REPLACE FUNCTION _pac_parity(p_owner uuid, p_month integer, p_year integer, p_companies uuid[]) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_quotes jsonb;
  v_answer jsonb;
  v_bad    text;
BEGIN
  v_quotes := _pac_do(p_owner, format('SELECT platform_invoice_quotes(%s, %s)::text', p_month, p_year))::jsonb;
  IF (v_quotes ->> 'ok') IS DISTINCT FROM 'true' THEN
    RETURN 'the quote answered ' || v_quotes::text;
  END IF;
  v_answer := _pac_do(p_owner, format('SELECT platform_invoices_generate(%s, %s, %L::uuid[])::text',
                                      p_month, p_year, p_companies))::jsonb;
  IF jsonb_array_length(coalesce(v_answer -> 'created', '[]'::jsonb)) <> cardinality(p_companies) THEN
    RETURN 'the call answered ' || v_answer::text;
  END IF;
  SELECT string_agg(format('%s: %s against %s', i.invoice_number, i.amount, q ->> 'amount_cents'), '; ')
    INTO v_bad
    FROM jsonb_array_elements(v_answer -> 'created') c
    JOIN subscription_invoices i ON i.id = (c ->> 'invoice_id')::uuid
    LEFT JOIN LATERAL (SELECT e AS q FROM jsonb_array_elements(v_quotes -> 'items') e
                        WHERE e ->> 'subscription_id' = c ->> 'subscription_id') qq ON true
   WHERE q IS NULL
      OR (q ->> 'amount_cents') IS NULL
      OR i.amount <> round((q ->> 'amount_cents')::numeric / 100, 2);
  RETURN v_bad;
END $$;

/**
  The bound. NULL when one call over every active subscription for the period
  succeeds and its audit row lists 500 ids, says it is truncated, counts every
  invoice it created, and stays under 32768 bytes.
*/
CREATE OR REPLACE FUNCTION _pac_bound(p_owner uuid, p_month integer, p_year integer, p_at_least integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_from   bigint := _pac_log_from();
  v_answer text;
  v_row    app_private.platform_audit_log%ROWTYPE;
BEGIN
  v_answer := _pac_do(p_owner, format('SELECT platform_invoices_generate(%s, %s)::text', p_month, p_year));
  IF v_answer LIKE 'ERR%' OR (v_answer::jsonb ->> 'success') IS DISTINCT FROM 'true' THEN
    RETURN 'answered ' || left(v_answer, 300);
  END IF;
  SELECT * INTO v_row FROM app_private.platform_audit_log WHERE id > v_from AND action = 'invoice.generate';
  IF (v_row.after_value ->> 'created')::int < p_at_least
     OR (v_row.after_value ->> 'created')::int <> jsonb_array_length(v_answer::jsonb -> 'created') THEN
    RETURN 'the row counts ' || coalesce(v_row.after_value ->> 'created', 'NULL');
  END IF;
  IF jsonb_array_length(v_row.after_value -> 'invoice_ids') <> 500
     OR (v_row.after_value ->> 'invoice_ids_truncated') IS DISTINCT FROM 'true' THEN
    RETURN format('the row lists %s ids, truncated %s',
                  jsonb_array_length(v_row.after_value -> 'invoice_ids'), v_row.after_value ->> 'invoice_ids_truncated');
  END IF;
  IF octet_length(v_row.after_value::text) >= 32768 THEN
    RETURN format('the row is %s bytes', octet_length(v_row.after_value::text));
  END IF;
  RAISE NOTICE 'the generator''s audit row for % invoices is % bytes',
    v_row.after_value ->> 'created', octet_length(v_row.after_value::text);
  RETURN NULL;
END $$;

/**
  The request count. NULL when one call naming p_companies writes an audit row
  whose requested_companies is p_expect.
*/
CREATE OR REPLACE FUNCTION _pac_requested(p_owner uuid, p_month integer, p_year integer,
                                          p_companies uuid[], p_expect integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_from   bigint := _pac_log_from();
  v_answer text;
  v_got    text;
BEGIN
  v_answer := _pac_do(p_owner, format('SELECT platform_invoices_generate(%s, %s, %L::uuid[])::text',
                                      p_month, p_year, p_companies));
  IF v_answer LIKE 'ERR%' OR (v_answer::jsonb ->> 'success') IS DISTINCT FROM 'true' THEN
    RETURN 'answered ' || left(v_answer, 300);
  END IF;
  SELECT after_value ->> 'requested_companies' INTO v_got
    FROM app_private.platform_audit_log WHERE id > v_from AND action = 'invoice.generate';
  IF v_got IS DISTINCT FROM p_expect::text THEN
    RETURN format('the row counts %s requested companies, not %s', coalesce(v_got, 'NULL'), p_expect);
  END IF;
  RETURN NULL;
END $$;

/**
  A mutation control: rewrite p_fn's live definition, replacing p_from (which
  must occur exactly once) by p_to, run p_extra if given, evaluate p_check (a
  SQL expression answering a check's text), and require the check to FAIL.
  Everything happens in a subtransaction that is rolled back.
*/
CREATE OR REPLACE FUNCTION _pac_control(p_label text, p_fn regprocedure, p_from text, p_to text,
                                        p_check text, p_extra text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_def    text := pg_get_functiondef(p_fn);
  v_n      integer;
  v_result text;
BEGIN
  v_n := (length(v_def) - length(replace(v_def, p_from, ''))) / length(p_from);
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'FAIL: mutation control %: the fragment occurs % times in %, not once', p_label, v_n, p_fn;
  END IF;
  BEGIN
    EXECUTE replace(v_def, p_from, p_to);
    IF p_extra IS NOT NULL THEN
      EXECUTE p_extra;
    END IF;
    EXECUTE 'SELECT ' || p_check INTO v_result;
    RAISE EXCEPTION USING ERRCODE = 'ZZ007', MESSAGE = coalesce(v_result, '<held>');
  EXCEPTION WHEN SQLSTATE 'ZZ007' THEN
    v_result := nullif(SQLERRM, '<held>');
  END;
  PERFORM _pac_ok(format('mutation control: %s — the check fails (%s)', p_label, coalesce(v_result, 'it held')),
                  v_result IS NOT NULL);
END $$;

-- ─── principals and fixtures ────────────────────────────────────────────────
/*
    7ac00000..01 pac-owner     owner
    7ac00000..02 pac-support   support: holds neither codes.manage nor billing.manage
    7ac00000..03 pac-billing   billing: holds both
    7ac00000..04 pac-readonly  read_only: used once, for the denied cap
    7ac00000..05 pac-readonly2 read_only: the cap's mutation control
    a0000000..01 admin-a       the seed's company admin: no platform role
*/

INSERT INTO auth.users (id, email, email_confirmed_at, created_at) VALUES
  ('7ac00000-0000-4000-8000-000000000001', 'pac-owner@test.invalid',     now(), now() - interval '90 days'),
  ('7ac00000-0000-4000-8000-000000000002', 'pac-support@test.invalid',   now(), now() - interval '90 days'),
  ('7ac00000-0000-4000-8000-000000000003', 'pac-billing@test.invalid',   now(), now() - interval '90 days'),
  ('7ac00000-0000-4000-8000-000000000004', 'pac-readonly@test.invalid',  now(), now() - interval '90 days'),
  ('7ac00000-0000-4000-8000-000000000005', 'pac-readonly2@test.invalid', now(), now() - interval '90 days');

INSERT INTO user_profiles (user_id, email, full_name, role, company_id, is_super_admin, status) VALUES
  ('7ac00000-0000-4000-8000-000000000001', 'pac-owner@test.invalid',     'PAC Owner',   'viewer', NULL, false, 'active'),
  ('7ac00000-0000-4000-8000-000000000002', 'pac-support@test.invalid',   'PAC Support', 'viewer', NULL, false, 'active'),
  ('7ac00000-0000-4000-8000-000000000003', 'pac-billing@test.invalid',   'PAC Billing', 'viewer', NULL, false, 'active'),
  ('7ac00000-0000-4000-8000-000000000004', 'pac-readonly@test.invalid',  'PAC Read',    'viewer', NULL, false, 'active'),
  ('7ac00000-0000-4000-8000-000000000005', 'pac-readonly2@test.invalid', 'PAC Read 2',  'viewer', NULL, false, 'active');

INSERT INTO app_private.platform_staff (user_id, role, note) VALUES
  ('7ac00000-0000-4000-8000-000000000001', 'owner',     'pac'),
  ('7ac00000-0000-4000-8000-000000000002', 'support',   'pac'),
  ('7ac00000-0000-4000-8000-000000000003', 'billing',   'pac'),
  ('7ac00000-0000-4000-8000-000000000004', 'read_only', 'pac'),
  ('7ac00000-0000-4000-8000-000000000005', 'read_only', 'pac');

-- The seed's two companies, each with an active subscription: A bills on the
-- 15th, B on the 1st.
INSERT INTO subscription_plans (id, name, monthly_price, included_cars, drivers_per_car_limit, is_active)
VALUES ('7ac10000-0000-4000-8000-000000000001', 'PAC Plan', 49, 5, 4, true);

INSERT INTO company_subscriptions (id, company_id, plan_id, monthly_price, billing_day, created_at) VALUES
  ('7ac20000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a',
   '7ac10000-0000-4000-8000-000000000001', 49, 15, now() - interval '2 days'),
  ('7ac20000-0000-4000-8000-00000000000b', 'c0000000-0000-4000-8000-00000000000b',
   '7ac10000-0000-4000-8000-000000000001', 49, 1,  now() - interval '1 day');

-- A referral code that company B names.
INSERT INTO referrals (id, ref_code, name, description)
VALUES ('7ac30000-0000-4000-8000-000000000001', 'PAC-REF', 'PAC Referral', 'pac');
UPDATE companies SET referral_id = '7ac30000-0000-4000-8000-000000000001'
 WHERE id = 'c0000000-0000-4000-8000-00000000000b';

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT unnest(ARRAY[
      'public.platform_referral_code_save(uuid,text,text,text,boolean)',
      'public.platform_referral_code_set_active(uuid,boolean)',
      'public.platform_referral_code_delete(uuid)',
      'public.platform_invoices_generate(integer,integer,uuid[])'
    ]) AS sig
  LOOP
    PERFORM _pac_ok(format('EXECUTE on %s: anon no, authenticated yes, service_role no', r.sig),
      NOT has_function_privilege('anon', r.sig::regprocedure, 'EXECUTE')
      AND has_function_privilege('authenticated', r.sig::regprocedure, 'EXECUTE')
      AND NOT has_function_privilege('service_role', r.sig::regprocedure, 'EXECUTE'));
    PERFORM _pac_ok(format('%s is SECURITY DEFINER and VOLATILE', r.sig),
      (SELECT p.prosecdef AND p.provolatile = 'v' FROM pg_proc p WHERE p.oid = r.sig::regprocedure));
  END LOOP;

  PERFORM _pac_ok('the shared quote helper is executable by no API role',
    NOT has_function_privilege('anon',          'app_private.invoice_quote_rows(jsonb,integer,integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'app_private.invoice_quote_rows(jsonb,integer,integer)', 'EXECUTE')
    AND NOT has_function_privilege('service_role',  'app_private.invoice_quote_rows(jsonb,integer,integer)', 'EXECUTE'));

  -- The brief asked that a referral delete of another company's row be
  -- refused "if referrals carry a company". They carry none: a referral code
  -- is a platform catalogue row. If a company column ever appears, this line
  -- fails and the probe is owed.
  PERFORM _pac_ok('referrals carry no company, so there is no other company''s row to refuse',
    NOT EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'referrals' AND column_name = 'company_id'));
END $$;

-- ─── 2. refusals: one denied row, no change ─────────────────────────────────

DO $$
DECLARE
  support constant uuid := '7ac00000-0000-4000-8000-000000000002';
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  ref     constant uuid := '7ac30000-0000-4000-8000-000000000001';
  v_from  bigint;
  v_row   app_private.platform_audit_log%ROWTYPE;
BEGIN
  PERFORM _pac_holds('support may not create a referral code: one denied row, no row added',
    _pac_denied(support, $q$SELECT platform_referral_code_save(NULL, 'PAC-NEW', 'PAC New')::text$q$,
                'referral_code.create', $q$SELECT count(*)::text FROM referrals$q$));
  PERFORM _pac_holds('support may not edit a referral code: one denied row, the row unchanged',
    _pac_denied(support, format('SELECT platform_referral_code_save(%L, NULL, %L)::text', ref, 'Renamed'),
                'referral_code.update', format('SELECT to_jsonb(r)::text FROM referrals r WHERE id = %L', ref)));
  PERFORM _pac_holds('support may not toggle a referral code: one denied row, the row unchanged',
    _pac_denied(support, format('SELECT platform_referral_code_set_active(%L, false)::text', ref),
                'referral_code.set_active', format('SELECT to_jsonb(r)::text FROM referrals r WHERE id = %L', ref)));
  PERFORM _pac_holds('support may not delete a referral code: one denied row, the row kept',
    _pac_denied(support, format('SELECT platform_referral_code_delete(%L)::text', ref),
                'referral_code.delete', format('SELECT count(*)::text FROM referrals WHERE id = %L', ref)));
  PERFORM _pac_holds('support may not generate invoices: one denied row, no invoice',
    _pac_denied(support, $q$SELECT platform_invoices_generate(1, 2027)::text$q$,
                'invoice.generate', $q$SELECT count(*)::text FROM subscription_invoices$q$));
  -- The capability is asked before the arguments, as in every 3.5 RPC: a
  -- refused caller with a broken argument is still a refusal, and recorded.
  PERFORM _pac_holds('support with a month of 13 is refused as denied, not told the argument is wrong',
    _pac_denied(support, $q$SELECT platform_invoices_generate(13, 2027)::text$q$,
                'invoice.generate', $q$SELECT count(*)::text FROM subscription_invoices$q$));

  -- A company admin is recorded as the actor with no platform role.
  v_from := _pac_log_from();
  PERFORM _pac_holds('a company admin may not create a referral code',
    _pac_denied(admin_a, $q$SELECT platform_referral_code_save(NULL, 'PAC-ADMIN', 'PAC Admin')::text$q$,
                'referral_code.create', $q$SELECT count(*)::text FROM referrals$q$));
  SELECT * INTO v_row FROM app_private.platform_audit_log WHERE id > v_from;
  PERFORM _pac_ok('the company admin''s denied row carries no platform role and names the capability',
    v_row.actor_role IS NULL AND v_row.after_value ->> 'capability' = 'codes.manage');
END $$;

-- ─── 3. the denied cap ──────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _pac_holds('45 refused calls by one actor leave 30 denied rows',
    _pac_cap('7ac00000-0000-4000-8000-000000000004'));
END $$;

-- ─── 4. referrals: one ok row with before and after ─────────────────────────

DO $$
DECLARE
  owner   constant uuid := '7ac00000-0000-4000-8000-000000000001';
  billing constant uuid := '7ac00000-0000-4000-8000-000000000003';
  ref     constant uuid := '7ac30000-0000-4000-8000-000000000001';
  v_new   jsonb;
  v_from  bigint;
  v_row   app_private.platform_audit_log%ROWTYPE;
  v_code  referrals%ROWTYPE;
BEGIN
  PERFORM _pac_holds('billing creates a referral code: one ok row, no before, the code after',
    _pac_ok_row(billing, $q$SELECT platform_referral_code_save(NULL, '  pac-made ', ' PAC Made ', '   ')::text$q$,
                'referral_code.create', NULL, 'ref_code'));
  v_new := _pac_last() -> 'referral_code';
  SELECT * INTO v_code FROM referrals WHERE id = (v_new ->> 'id')::uuid;
  PERFORM _pac_ok('the code is stored trimmed and upper-cased, the name trimmed, a blank description as none, active, with its creator',
    v_code.ref_code = 'PAC-MADE' AND v_code.name = 'PAC Made' AND v_code.description IS NULL
    AND v_code.is_active AND v_code.created_by = billing);

  PERFORM _pac_holds('the owner renames a code: one ok row with the value before and after',
    _pac_ok_row(owner, format('SELECT platform_referral_code_save(%L, NULL, %L)::text', ref, 'PAC Renamed'),
                'referral_code.update', 'name', 'name'));
  SELECT * INTO v_row FROM app_private.platform_audit_log ORDER BY id DESC LIMIT 1;
  PERFORM _pac_ok('the update row carries the old name before and the new one after, and the description was kept',
    v_row.before_value ->> 'name' = 'PAC Referral' AND v_row.after_value ->> 'name' = 'PAC Renamed'
    AND (SELECT description FROM referrals WHERE id = ref) = 'pac');

  PERFORM _pac_holds('the owner switches a code off: one ok row, is_active before and after',
    _pac_ok_row(owner, format('SELECT platform_referral_code_set_active(%L, false)::text', ref),
                'referral_code.set_active', 'is_active', 'is_active'));
  SELECT * INTO v_row FROM app_private.platform_audit_log ORDER BY id DESC LIMIT 1;
  PERFORM _pac_ok('the toggle row reads true before and false after, and so does the table',
    (v_row.before_value ->> 'is_active')::boolean AND NOT (v_row.after_value ->> 'is_active')::boolean
    AND NOT (SELECT is_active FROM referrals WHERE id = ref));

  -- Recorded errors: one row each, outcome error, the reason in after.
  v_from := _pac_log_from();
  PERFORM _pac_ok('a taken code is refused as code_taken',
    _pac_reason(_pac_do(owner, $q$SELECT platform_referral_code_save(NULL, 'pac-made', 'Again')::text$q$)) = 'code_taken');
  PERFORM _pac_ok('an empty name is refused as invalid',
    _pac_reason(_pac_do(owner, $q$SELECT platform_referral_code_save(NULL, 'PAC-EMPTY', '   ')::text$q$)) = 'invalid');
  PERFORM _pac_ok('a toggle with no value is refused as invalid',
    _pac_reason(_pac_do(owner, format('SELECT platform_referral_code_set_active(%L, NULL)::text', ref))) = 'invalid');
  PERFORM _pac_ok('a missing row is not_found',
    _pac_reason(_pac_do(owner, format('SELECT platform_referral_code_save(%L, NULL, %L)::text',
                                      gen_random_uuid(), 'x'))) = 'not_found');
  PERFORM _pac_ok('the four refusals wrote four error rows, each with its reason in after',
    (SELECT count(*) FILTER (WHERE outcome = 'error' AND after_value ? 'reason') = 4 AND count(*) = 4
       FROM app_private.platform_audit_log WHERE id > v_from));
  PERFORM _pac_ok('and no row was added by them',
    NOT EXISTS (SELECT 1 FROM referrals WHERE ref_code IN ('PAC-EMPTY') OR name = 'Again'));

  -- Deleting a code: the company that named it keeps existing without the
  -- attribution, which the audit row keeps.
  PERFORM _pac_holds('the owner deletes a code: one ok row, the code and its referred count before, nothing after',
    _pac_ok_row(owner, format('SELECT platform_referral_code_delete(%L)::text', ref),
                'referral_code.delete', 'companies_referred', NULL));
  SELECT * INTO v_row FROM app_private.platform_audit_log ORDER BY id DESC LIMIT 1;
  PERFORM _pac_ok('the delete row says one company named the code; the code is gone and company B no longer names it',
    (v_row.before_value ->> 'companies_referred')::int = 1
    AND v_row.before_value ->> 'ref_code' = 'PAC-REF'
    AND NOT EXISTS (SELECT 1 FROM referrals WHERE id = ref)
    AND (SELECT referral_id FROM companies WHERE id = 'c0000000-0000-4000-8000-00000000000b') IS NULL);
END $$;

-- ─── 5. the generator ───────────────────────────────────────────────────────

DO $$
DECLARE
  owner   constant uuid := '7ac00000-0000-4000-8000-000000000001';
  billing constant uuid := '7ac00000-0000-4000-8000-000000000003';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_ans   jsonb;
  v_from  bigint;
  v_row   app_private.platform_audit_log%ROWTYPE;
  v_inv   subscription_invoices%ROWTYPE;
  v_stray uuid := gen_random_uuid();
BEGIN
  -- Parity first, while no invoice exists: each company's first invoice.
  PERFORM _pac_holds('what billing creates for 01/2027 is what the quote named, company by company',
    _pac_parity(billing, 1, 2027, ARRAY[co_a, co_b]));
  SELECT * INTO v_inv FROM subscription_invoices WHERE company_id = co_a AND invoice_month = 1 AND invoice_year = 2027;
  PERFORM _pac_ok('company A''s invoice is open, cash, numbered for the year, due on its billing day (15)',
    v_inv.status = 'open' AND v_inv.payment_method = 'cash' AND v_inv.invoice_number LIKE 'INV-2027-%'
    AND v_inv.due_date = DATE '2027-01-15' AND v_inv.subscription_id = '7ac20000-0000-4000-8000-00000000000a');
  PERFORM _pac_ok('company B''s is due on the 1st',
    (SELECT due_date FROM subscription_invoices WHERE company_id = co_b AND invoice_month = 1 AND invoice_year = 2027)
      = DATE '2027-01-01');

  -- An existing period is skipped, and a second run creates nothing.
  PERFORM _pac_holds('02/2027 twice: the second run creates nothing and answers already_invoiced',
    _pac_twice(owner, 2, 2027, ARRAY[co_a, co_b]));
  -- A cancelled invoice still holds its period (the table's UNIQUE says so,
  -- and the modal skipped it the same way).
  UPDATE subscription_invoices SET status = 'canceled'
   WHERE company_id = co_a AND invoice_month = 2 AND invoice_year = 2027;
  v_ans := _pac_do(owner, format('SELECT platform_invoices_generate(2, 2027, %L::uuid[])::text', ARRAY[co_a]))::jsonb;
  PERFORM _pac_ok('a period whose invoice was cancelled is skipped as already_invoiced',
    jsonb_array_length(v_ans -> 'created') = 0
    AND v_ans -> 'skipped' -> 0 ->> 'reason' = 'already_invoiced');

  -- A named company without an active subscription is answered, not dropped.
  v_from := _pac_log_from();
  -- v_stray is named twice: it is one company, answered once and counted once.
  v_ans := _pac_do(owner, format('SELECT platform_invoices_generate(3, 2027, %L::uuid[])::text',
                                 ARRAY[co_a, v_stray, v_stray]))::jsonb;
  PERFORM _pac_ok('a company with no active subscription is skipped as no_active_subscription',
    jsonb_array_length(v_ans -> 'created') = 1
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_ans -> 'skipped') e
                 WHERE e ->> 'company_id' = v_stray::text AND e ->> 'reason' = 'no_active_subscription'));
  SELECT * INTO v_row FROM app_private.platform_audit_log WHERE id > v_from;
  PERFORM _pac_ok('one ok row per call, with the counts (a company named twice counted once) and the created ids, and no value before',
    (SELECT count(*) FROM app_private.platform_audit_log WHERE id > v_from) = 1
    AND v_row.outcome = 'ok' AND v_row.action = 'invoice.generate' AND v_row.target_type = 'invoice'
    AND v_row.before_value IS NULL
    AND (v_row.after_value ->> 'created')::int = 1 AND (v_row.after_value ->> 'skipped')::int = 1
    AND (v_row.after_value ->> 'requested_companies')::int = 2
    AND v_row.after_value -> 'skipped_by_reason' ->> 'no_active_subscription' = '1'
    AND v_row.after_value -> 'invoice_ids' ->> 0 = v_ans -> 'created' -> 0 ->> 'invoice_id'
    AND (v_row.after_value ->> 'invoice_ids_truncated')::boolean IS FALSE);

  -- The argument contract, for a caller who holds the capability.
  PERFORM _pac_ok('a month of 13 is a broken contract (22023)',
    _pac_do(owner, $q$SELECT platform_invoices_generate(13, 2027)::text$q$) LIKE 'ERR 22023%');
  PERFORM _pac_ok('a month of 0 is a broken contract (22023)',
    _pac_do(owner, $q$SELECT platform_invoices_generate(0, 2027)::text$q$) LIKE 'ERR 22023%');
  PERFORM _pac_ok('no month is a broken contract (22023)',
    _pac_do(owner, $q$SELECT platform_invoices_generate(NULL, 2027)::text$q$) LIKE 'ERR 22023%');
  PERFORM _pac_ok('a year before 2020, the table''s own floor, is a broken contract (22023)',
    _pac_do(owner, $q$SELECT platform_invoices_generate(1, 2019)::text$q$) LIKE 'ERR 22023%');
  PERFORM _pac_ok('a NULL inside the company list is a broken contract (22023)',
    _pac_do(owner, format('SELECT platform_invoices_generate(4, 2027, %L::uuid[])::text', ARRAY[co_a, NULL]))
      LIKE 'ERR 22023%');
  PERFORM _pac_holds('a company named twice is one requested company',
    _pac_requested(owner, 5, 2027,
                   ARRAY['c0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a']::uuid[], 1));
  PERFORM _pac_ok('and none of them created an invoice for April',
    NOT EXISTS (SELECT 1 FROM subscription_invoices WHERE invoice_year = 2027 AND invoice_month = 4));
END $$;

-- ─── 6. the audit bound ─────────────────────────────────────────────────────

-- 900 more active subscriptions. Uncapped, 900 ids would be about 36 000
-- bytes, over audit_write's 32768; capped at 500 the row is about 20 KB.
INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
SELECT ('7ac40000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
       'PAC Bulk ' || g, 'pac-bulk-' || g, 'approved', 'active', 'basic', 'active'
  FROM generate_series(1, 900) g;
INSERT INTO company_subscriptions (company_id, plan_id, monthly_price)
SELECT ('7ac40000-0000-4000-8000-' || lpad(to_hex(g), 12, '0'))::uuid, '7ac10000-0000-4000-8000-000000000001', 49
  FROM generate_series(1, 900) g;

DO $$
BEGIN
  PERFORM _pac_holds('one call creating 900 and more invoices lists 500 ids, says so, and stays under 32768 bytes',
    _pac_bound('7ac00000-0000-4000-8000-000000000001', 6, 2027, 900));
END $$;

-- ─── 7. mutation controls ───────────────────────────────────────────────────
/*
  Each check above, against a copy of the function with the property removed.
  The months used here are ones no section above touched, so a control that
  the mutation leaves passing is a control that measures nothing, not one that
  tripped over an earlier invoice.
*/

DO $$
DECLARE
  c_skip_auth CONSTANT text := 'IF NOT app_private.platform_rpc_authorize(';
  c_no_auth   CONSTANT text := 'IF false AND NOT app_private.platform_rpc_authorize(';
  support CONSTANT text := '''7ac00000-0000-4000-8000-000000000002''::uuid';
  owner   CONSTANT text := '''7ac00000-0000-4000-8000-000000000001''::uuid';
  co_ab   CONSTANT text := 'ARRAY[''c0000000-0000-4000-8000-00000000000a'', ''c0000000-0000-4000-8000-00000000000b'']::uuid[]';
  v_ref   uuid;
BEGIN
  -- A code to act on (section 4 deleted the fixture's).
  INSERT INTO referrals (ref_code, name) VALUES ('PAC-CTL', 'PAC Control') RETURNING id INTO v_ref;

  -- Refusal: with the capability check gone, the refusal check must fail.
  PERFORM _pac_control('save without platform_rpc_authorize',
    'public.platform_referral_code_save(uuid,text,text,text,boolean)', c_skip_auth, c_no_auth,
    format('_pac_denied(%s, %L, %L, %L)', support,
           $q$SELECT platform_referral_code_save(NULL, 'PAC-CTL-NEW', 'x')::text$q$,
           'referral_code.create', 'SELECT count(*)::text FROM referrals'));
  PERFORM _pac_control('set_active without platform_rpc_authorize',
    'public.platform_referral_code_set_active(uuid,boolean)', c_skip_auth, c_no_auth,
    format('_pac_denied(%s, %L, %L, %L)', support,
           format('SELECT platform_referral_code_set_active(%L, false)::text', v_ref),
           'referral_code.set_active', format('SELECT to_jsonb(r)::text FROM referrals r WHERE id = %L', v_ref)));
  PERFORM _pac_control('delete without platform_rpc_authorize',
    'public.platform_referral_code_delete(uuid)', c_skip_auth, c_no_auth,
    format('_pac_denied(%s, %L, %L, %L)', support,
           format('SELECT platform_referral_code_delete(%L)::text', v_ref),
           'referral_code.delete', format('SELECT count(*)::text FROM referrals WHERE id = %L', v_ref)));
  PERFORM _pac_control('generate without platform_rpc_authorize',
    'public.platform_invoices_generate(integer,integer,uuid[])', c_skip_auth, c_no_auth,
    format('_pac_denied(%s, %L, %L, %L)', support,
           $q$SELECT platform_invoices_generate(7, 2027)::text$q$,
           'invoice.generate', 'SELECT count(*)::text FROM subscription_invoices'));

  -- The cap: raised out of reach, 45 refusals leave 45 rows.
  PERFORM _pac_control('platform_rpc_authorize without its denied cap',
    'app_private.platform_rpc_authorize(text,text,text,uuid,text,text)',
    'c_denied_per_minute CONSTANT integer := 30;', 'c_denied_per_minute CONSTANT integer := 100000;',
    '_pac_cap(''7ac00000-0000-4000-8000-000000000005''::uuid)');

  -- One ok row with before and after.
  PERFORM _pac_control('save that records no value before an update',
    'public.platform_referral_code_save(uuid,text,text,text,boolean)',
    'CASE WHEN p_id IS NULL THEN NULL ELSE to_jsonb(v_old) END', 'NULL',
    format('_pac_ok_row(%s, %L, %L, %L, %L)', owner,
           format('SELECT platform_referral_code_save(%L, NULL, %L)::text', v_ref, 'Renamed'),
           'referral_code.update', 'name', 'name'));
  PERFORM _pac_control('save that writes a second audit row',
    'public.platform_referral_code_save(uuid,text,text,text,boolean)',
    '  RETURN app_private.platform_rpc_finish(''write'', v_action, NULL, NULL, ''referral_code'', v_row.id::text,',
    '  PERFORM app_private.platform_rpc_record(''write'', v_action, NULL, NULL, ''referral_code'', NULL, NULL, NULL);'
      || chr(10) || '  RETURN app_private.platform_rpc_finish(''write'', v_action, NULL, NULL, ''referral_code'', v_row.id::text,',
    format('_pac_ok_row(%s, %L, %L, %L, %L)', owner,
           format('SELECT platform_referral_code_save(%L, NULL, %L)::text', v_ref, 'Renamed'),
           'referral_code.update', 'name', 'name'));
  PERFORM _pac_control('set_active that records no value before',
    'public.platform_referral_code_set_active(uuid,boolean)',
    'jsonb_build_object(''is_active'', v_code.is_active), jsonb_build_object(''is_active'', p_active)',
    'NULL, jsonb_build_object(''is_active'', p_active)',
    format('_pac_ok_row(%s, %L, %L, %L, %L)', owner,
           format('SELECT platform_referral_code_set_active(%L, false)::text', v_ref),
           'referral_code.set_active', 'is_active', 'is_active'));
  PERFORM _pac_control('delete that records nothing of the code',
    'public.platform_referral_code_delete(uuid)',
    'to_jsonb(v_code) || jsonb_build_object(''companies_referred'', v_referred), NULL',
    'NULL, NULL',
    format('_pac_ok_row(%s, %L, %L, %L, %L)', owner,
           format('SELECT platform_referral_code_delete(%L)::text', v_ref),
           'referral_code.delete', 'companies_referred', NULL));

  -- The generator: no skip of an existing period, and no UNIQUE behind it.
  PERFORM _pac_control('generate without the existing-period skip, the period''s UNIQUE dropped',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    '    IF EXISTS (SELECT 1 FROM public.subscription_invoices i',
    '    IF false AND EXISTS (SELECT 1 FROM public.subscription_invoices i',
    format('_pac_twice(%s, 8, 2027, %s)', owner, co_ab),
    'ALTER TABLE public.subscription_invoices DROP CONSTRAINT subscription_invoices_company_id_invoice_month_invoice_year_key');
  -- Parity: an amount that is not the quote's.
  PERFORM _pac_control('generate that bills a euro more than the quote',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    'round(q.amount_cents::numeric / 100, 2)', 'round(q.amount_cents::numeric / 100, 2) + 1',
    format('_pac_parity(%s, 9, 2027, %s)', owner, co_ab));
  -- The created ids leave the audit row.
  PERFORM _pac_control('generate whose audit row lists no invoice ids',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    '''invoice_ids'',           (SELECT', '''ids'',           (SELECT',
    format('_pac_ok_row(%s, %L, %L, %L, %L)', owner,
           format('SELECT platform_invoices_generate(10, 2027, %L::uuid[])::text',
                  ARRAY['c0000000-0000-4000-8000-00000000000a']::uuid[]),
           'invoice.generate', NULL, 'invoice_ids'));
  -- The bound: with the cap lifted, 900 ids no longer fit and the call fails.
  PERFORM _pac_control('generate that lists every created id',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    'c_audit_max_ids CONSTANT integer := 500;', 'c_audit_max_ids CONSTANT integer := 100000;',
    format('_pac_bound(%s, 11, 2027, 900)', owner));
  -- A company named twice is one request.
  PERFORM _pac_control('generate that counts a company named twice as two requests',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    'ELSE (SELECT count(DISTINCT u.company_id)::integer', 'ELSE (SELECT count(u.company_id)::integer',
    format('_pac_requested(%s, 12, 2027, %L::uuid[], 1)', owner,
           ARRAY['c0000000-0000-4000-8000-00000000000a', 'c0000000-0000-4000-8000-00000000000a']::uuid[]));
END $$;

ROLLBACK;
