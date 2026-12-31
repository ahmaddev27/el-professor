/*
  The requests for a month's accountant documents (20261231120000): the record,
  its three service-role writers, the panel's audited list and the setting that
  names who is told. Runs after assertions.sql against the same throwaway
  database; every check raises on failure, and the whole file is one
  transaction rolled back at the end.

  Principals (4d… ids): 4d..01 owner, 4d..02 billing (no business.read),
  4d..03 administrator of company c3..01, 4d..04 administrator of c3..02.
*/

\set ON_ERROR_STOP on

BEGIN;

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_sign_in_at    timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();

CREATE OR REPLACE FUNCTION _md_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- NULL is a failure: a check that could not be evaluated proved nothing.
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_desc;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

/**
  Runs p_sql as a signed-in user, or as the service role when p_user is NULL,
  keeps what it wrote, and answers the scalar or `ERR <state>`.
*/
CREATE OR REPLACE FUNCTION _md_do(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text;
BEGIN
  BEGIN
    IF p_user IS NULL THEN
      PERFORM set_config('request.jwt.claim.role', 'service_role', true);
      EXECUTE 'SET LOCAL ROLE service_role';
    ELSE
      PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
      PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
      PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
      EXECUTE 'SET LOCAL ROLE authenticated';
    END IF;
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, '<null>');
  EXCEPTION WHEN OTHERS THEN
    v_out := 'ERR ' || SQLSTATE;
  END;
  EXECUTE 'SET LOCAL ROLE NONE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  RETURN v_out;
END $$;

/** A claim by the service role for one of this file's companies. */
CREATE OR REPLACE FUNCTION _md_claim(p_company uuid, p_month date) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  RETURN _md_do(NULL, format(
    'SELECT monthly_document_request_claim(%L, %L, %L, %L, %L)::text',
    p_company, '4d000000-0000-4000-8000-000000000003', p_month, 'buero@example.com', 'md'))::jsonb;
END $$;

INSERT INTO auth.users (id, email) VALUES
  ('4d000000-0000-4000-8000-000000000001', 'md-owner@test.invalid'),
  ('4d000000-0000-4000-8000-000000000002', 'md-billing@test.invalid'),
  ('4d000000-0000-4000-8000-000000000003', 'md-admin1@test.invalid'),
  ('4d000000-0000-4000-8000-000000000004', 'md-admin2@test.invalid');

INSERT INTO app_private.platform_staff (user_id, role, note) VALUES
  ('4d000000-0000-4000-8000-000000000001', 'owner',   'md'),
  ('4d000000-0000-4000-8000-000000000002', 'billing', 'md');

INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
  ('c3000000-0000-4000-8000-000000000001', 'Test Dok Eins', 'test-dok-eins', 'approved', 'active', 'basic', 'active'),
  ('c3000000-0000-4000-8000-000000000002', 'Test Dok Zwei', 'test-dok-zwei', 'approved', 'active', 'basic', 'active');

INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
SELECT u.id::uuid, u.email, u.email, 'admin',
       (SELECT id FROM roles WHERE name = 'admin' AND company_id IS NULL LIMIT 1),
       u.company::uuid, 'active'
  FROM (VALUES
    ('4d000000-0000-4000-8000-000000000001', 'md-owner@test.invalid',   NULL),
    ('4d000000-0000-4000-8000-000000000002', 'md-billing@test.invalid', NULL),
    ('4d000000-0000-4000-8000-000000000003', 'md-admin1@test.invalid',  'c3000000-0000-4000-8000-000000000001'),
    ('4d000000-0000-4000-8000-000000000004', 'md-admin2@test.invalid',  'c3000000-0000-4000-8000-000000000002')
  ) AS u(id, email, company);

-- ─── 1. the setting ─────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _md_ok('seeded empty: nobody is told until it is filled in',
    (SELECT value = '{}'::jsonb FROM app_private.platform_settings WHERE key = 'documents.request_notify_email'));
  PERFORM _md_ok('one bare address passes',
    app_private.platform_settings_problem('documents.request_notify_email', '{"email":"a.b@example.com"}') IS NULL);
  PERFORM _md_ok('a list, a line break, a display name, a number and another key are refused',
    (SELECT bool_and(app_private.platform_settings_problem('documents.request_notify_email', t.v::jsonb) IS NOT NULL)
       FROM unnest(ARRAY['{"email":"a@example.com,b@example.com"}', '{"email":"a@example.com\nx"}',
                         '{"email":"A <a@example.com>"}', '{"email":1}',
                         '{"email":"a@example.com","cc":"b@example.com"}', '[]']) AS t(v)));
END $$;

-- ─── 2. claim, finish, notified ─────────────────────────────────────────────

DO $$
DECLARE
  one  constant uuid := 'c3000000-0000-4000-8000-000000000001';
  two  constant uuid := 'c3000000-0000-4000-8000-000000000002';
  v    jsonb;
  v_id uuid;
BEGIN
  v := _md_claim(one, '2026-02-01');
  v_id := (v ->> 'id')::uuid;
  PERFORM _md_ok('a claim records a sending row, with no address to tell',
    v ->> 'ok' = 'true' AND v ->> 'notify_email' IS NULL
    AND (SELECT status = 'sending' AND confirmed_at IS NOT NULL
           FROM monthly_document_requests WHERE id = v_id));
  PERFORM _md_ok('the same month cannot run twice',
    _md_claim(one, '2026-02-01') ->> 'reason' = 'already_running');
  PERFORM _md_ok('another company is not held up', _md_claim(two, '2026-02-01') ->> 'ok' = 'true');

  UPDATE monthly_document_requests SET created_at = now() - interval '6 minutes' WHERE id = v_id;
  PERFORM _md_ok('a row left sending for six minutes blocks no retry',
    _md_claim(one, '2026-02-01') ->> 'ok' = 'true');

  PERFORM _md_ok('finish marks sent',
    _md_do(NULL, format('SELECT monthly_document_request_finish(%L, ''sent'', NULL)::text', v_id)) = 'true');
  PERFORM _md_ok('and only once',
    _md_do(NULL, format('SELECT monthly_document_request_finish(%L, ''failed'', ''x'')::text', v_id)) = 'false');
  PERFORM _md_ok('the sent row carries its time and no failure',
    (SELECT status = 'sent' AND sent_at IS NOT NULL AND failure_code IS NULL
       FROM monthly_document_requests WHERE id = v_id));
  PERFORM _md_ok('the notification outcome is written',
    _md_do(NULL, format('SELECT monthly_document_request_notified(%L, ''not_configured'')::text', v_id)) = 'true');
  PERFORM _md_ok('and only once',
    _md_do(NULL, format('SELECT monthly_document_request_notified(%L, ''sent'')::text', v_id)) = 'false');

  PERFORM _md_ok('NULL and unknown arguments are refused, never let through',
    _md_do(NULL, 'SELECT monthly_document_request_claim(NULL, NULL, NULL, NULL, NULL)::text') = 'ERR 22023'
    AND _md_do(NULL, format('SELECT monthly_document_request_finish(%L, NULL, NULL)::text', v_id)) = 'ERR 22023'
    AND _md_do(NULL, format('SELECT monthly_document_request_notified(%L, NULL)::text', v_id)) = 'ERR 22023');
  PERFORM _md_ok('a mid-month date cannot be recorded',
    _md_do(NULL, format('SELECT monthly_document_request_claim(%L, %L, ''2026-03-02'', ''a@example.com'', ''md'')::text', one, one)) = 'ERR 23514');
  PERFORM _md_ok('two addresses cannot be recorded',
    _md_do(NULL, format('SELECT monthly_document_request_claim(%L, %L, ''2026-03-01'', ''a@example.com,b@example.com'', ''md'')::text', one, one)) = 'ERR 23514');

  -- Company one has two rows; three more make the five of one hour.
  PERFORM _md_claim(one, '2026-03-01'), _md_claim(one, '2026-04-01'), _md_claim(one, '2026-05-01');
  PERFORM _md_ok('the sixth request of an hour is refused',
    _md_claim(one, '2026-06-01') ->> 'reason' = 'rate_limited');

  UPDATE app_private.platform_settings SET value = '{"email":"betrieb@example.com"}'
   WHERE key = 'documents.request_notify_email';
  PERFORM _md_ok('the claim hands the function the address to tell',
    _md_claim(two, '2026-07-01') ->> 'notify_email' = 'betrieb@example.com');
END $$;

-- ─── 2b. one recipient, across companies ────────────────────────────────────

INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
  ('c3000000-0000-4000-8000-000000000003', 'Test Dok Drei', 'test-dok-drei', 'approved', 'active', 'basic', 'active');

-- Forty-nine requests to one address in the last day, and one older that does not count.
INSERT INTO monthly_document_requests
       (company_id, requested_by, month, recipient_email, confirmed_at, confirmation_version, status, created_at)
SELECT 'c3000000-0000-4000-8000-000000000003', '4d000000-0000-4000-8000-000000000003', '2026-01-01',
       'Cap@Example.com', now(), 'md', 'sent',
       now() - CASE WHEN n = 50 THEN interval '25 hours' ELSE interval '2 hours' END
  FROM generate_series(1, 50) AS n;

DO $$
DECLARE
  two constant uuid := 'c3000000-0000-4000-8000-000000000002';
  c_claim constant text :=
    'SELECT monthly_document_request_claim(%L, %L, %L, ''cap@example.com'', ''md'')::text';
BEGIN
  PERFORM _md_ok('the fiftieth request of a day to one recipient passes',
    _md_do(NULL, format(c_claim, two, two, '2026-08-01'))::jsonb ->> 'ok' = 'true');
  PERFORM _md_ok('the fifty-first is refused, whichever company asks and however it is spelled',
    _md_do(NULL, format(c_claim, two, two, '2026-09-01'))::jsonb ->> 'reason' = 'rate_limited');
END $$;

-- ─── 3. what a company sees and may not do ──────────────────────────────────

DO $$
DECLARE
  admin1 constant uuid := '4d000000-0000-4000-8000-000000000003';
  one    constant uuid := 'c3000000-0000-4000-8000-000000000001';
BEGIN
  PERFORM _md_ok('a company reads its own requests and no other',
    _md_do(admin1, 'SELECT (count(*) = 5 AND bool_and(company_id = ''c3000000-0000-4000-8000-000000000001''))::text
                      FROM monthly_document_requests') = 'true');
  PERFORM _md_ok('its administrator cannot insert',
    _md_do(admin1, format('INSERT INTO monthly_document_requests (company_id, requested_by, month, recipient_email, confirmed_at, confirmation_version)
                           VALUES (%L, %L, ''2026-01-01'', ''a@example.com'', now(), ''md'') RETURNING ''x''', one, admin1)) = 'ERR 42501');
  PERFORM _md_ok('nor update or delete',
    _md_do(admin1, 'UPDATE monthly_document_requests SET status = ''sent'' RETURNING ''x''') = 'ERR 42501'
    AND _md_do(admin1, 'DELETE FROM monthly_document_requests RETURNING ''x''') = 'ERR 42501');
  PERFORM _md_ok('nor claim through the function',
    _md_do(admin1, format('SELECT monthly_document_request_claim(%L, %L, ''2026-01-01'', ''a@example.com'', ''md'')::text', one, admin1)) = 'ERR 42501');
END $$;

-- ─── 4. the panel's list ────────────────────────────────────────────────────

DO $$
DECLARE
  owner    constant uuid := '4d000000-0000-4000-8000-000000000001';
  billing  constant uuid := '4d000000-0000-4000-8000-000000000002';
  admin1   constant uuid := '4d000000-0000-4000-8000-000000000003';
  v        jsonb;
  v_keys   text[];
  v_before bigint;
  v_stale  uuid;
BEGIN
  SELECT id INTO v_stale FROM monthly_document_requests
   WHERE company_id = 'c3000000-0000-4000-8000-000000000001' AND month = '2026-03-01';
  UPDATE monthly_document_requests SET created_at = now() - interval '1 hour' WHERE id = v_stale;

  SELECT count(*) INTO v_before FROM app_private.platform_audit_log
   WHERE action = 'platform_read.monthly_document_requests_list';
  v := _md_do(owner, 'SELECT platform_monthly_document_requests_list(100, 0)::text')::jsonb;
  PERFORM _md_ok('business.read reads the list, one audit row per call',
    v ->> 'ok' = 'true'
    AND (SELECT count(*) = v_before + 1 FROM app_private.platform_audit_log
          WHERE action = 'platform_read.monthly_document_requests_list'));
  PERFORM _md_ok('an old sending row is unknown, never sent',
    (SELECT i ->> 'status' = 'unknown' FROM jsonb_array_elements(v -> 'items') i
      WHERE i ->> 'id' = v_stale::text));
  SELECT array_agg(k) INTO v_keys FROM jsonb_object_keys(v -> 'items' -> 0) k;
  PERFORM _md_ok('an item carries these columns and no other',
    cardinality(v_keys) = 12
    AND v_keys @> ARRAY['company_id', 'company_name', 'failure_code', 'id', 'month', 'notify_outcome',
                        'recipient_email', 'requested_at', 'sent_at', 'status',
                        'fahrtenbuch_status', 'fahrtenbuch_changed_at']);
  PERFORM _md_ok('newest first',
    (v -> 'items' -> 0 ->> 'requested_at')::timestamptz >= (v -> 'items' -> 1 ->> 'requested_at')::timestamptz);
  PERFORM _md_ok('paged',
    _md_do(owner, 'SELECT jsonb_array_length(platform_monthly_document_requests_list(1, 0) -> ''items'')::text') = '1');
  PERFORM _md_ok('billing is refused',
    _md_do(billing, 'SELECT platform_monthly_document_requests_list() ->> ''reason''') = 'not_authorized');
  PERFORM _md_ok('a company administrator is refused',
    _md_do(admin1, 'SELECT platform_monthly_document_requests_list() ->> ''reason''') = 'not_authorized');
END $$;

-- ─── 5. the Fahrtenbuch state (20261231140000) ──────────────────────────────

DO $$
DECLARE
  owner   constant uuid := '4d000000-0000-4000-8000-000000000001';
  billing constant uuid := '4d000000-0000-4000-8000-000000000002';
  admin1  constant uuid := '4d000000-0000-4000-8000-000000000003';
  c_set   constant text := 'SELECT platform_monthly_document_request_set_fahrtenbuch(%L, %L)::text';
  c_item  constant text := 'SELECT (SELECT i ->> %L FROM jsonb_array_elements(
                              platform_monthly_document_requests_list(100, 0) -> ''items'') i WHERE i ->> ''id'' = %L)';
  v_id    uuid;
  v       jsonb;
  v_time  text;
BEGIN
  SELECT id INTO v_id FROM monthly_document_requests
   WHERE company_id = 'c3000000-0000-4000-8000-000000000001' AND month = '2026-03-01';
  PERFORM _md_ok('a request nobody touched reads as open, with no time',
    _md_do(owner, format(c_item, 'fahrtenbuch_status', v_id)) = 'open'
    AND _md_do(owner, format(c_item, 'fahrtenbuch_changed_at', v_id)) = '<null>');

  PERFORM _md_ok('billing and a company administrator are refused',
    _md_do(billing, format(c_set, v_id, 'sent'))::jsonb ->> 'reason' = 'denied'
    AND _md_do(admin1, format(c_set, v_id, 'sent'))::jsonb ->> 'reason' = 'denied'
    AND NOT EXISTS (SELECT 1 FROM app_private.monthly_document_request_handling));
  PERFORM _md_ok('an unknown state, NULL and an unknown request change nothing',
    _md_do(owner, format(c_set, v_id, 'done'))::jsonb ->> 'reason' = 'invalid'
    AND _md_do(owner, format(c_set, v_id, NULL))::jsonb ->> 'reason' = 'invalid'
    AND _md_do(owner, format(c_set, admin1, 'sent'))::jsonb ->> 'reason' = 'not_found'
    AND NOT EXISTS (SELECT 1 FROM app_private.monthly_document_request_handling));

  v := _md_do(owner, format(c_set, v_id, 'sent'))::jsonb;
  PERFORM _md_ok('the owner sets it, and the list answers it',
    v ->> 'success' = 'true' AND v ->> 'fahrtenbuch_changed_at' IS NOT NULL
    AND _md_do(owner, format(c_item, 'fahrtenbuch_status', v_id)) = 'sent');
  PERFORM _md_ok('one audit row, with the company and the state before and after',
    (SELECT count(*) = 1 FROM app_private.platform_audit_log
      WHERE action = 'monthly_document_request.set_fahrtenbuch' AND outcome = 'ok'
        AND company_id = 'c3000000-0000-4000-8000-000000000001' AND target_id = v_id::text
        AND before_value ->> 'fahrtenbuch_status' = 'open'
        AND after_value ->> 'fahrtenbuch_status' = 'sent'));

  UPDATE app_private.monthly_document_request_handling SET changed_at = now() - interval '1 day'
   WHERE request_id = v_id RETURNING changed_at::text INTO v_time;
  v := _md_do(owner, format(c_set, v_id, 'sent'))::jsonb;
  PERFORM _md_ok('the same state again keeps its time',
    v ->> 'success' = 'true'
    AND (SELECT changed_at::text = v_time FROM app_private.monthly_document_request_handling WHERE request_id = v_id));
  PERFORM _md_ok('and it can be taken back',
    _md_do(owner, format(c_set, v_id, 'open'))::jsonb ->> 'success' = 'true'
    AND _md_do(owner, format(c_item, 'fahrtenbuch_status', v_id)) = 'open');
  PERFORM _md_ok('what became of the mail is untouched',
    (SELECT status = 'sending' FROM monthly_document_requests WHERE id = v_id));
  PERFORM _md_ok('a company cannot read the state',
    _md_do(admin1, 'SELECT count(*)::text FROM app_private.monthly_document_request_handling') = 'ERR 42501');
END $$;

ROLLBACK;
