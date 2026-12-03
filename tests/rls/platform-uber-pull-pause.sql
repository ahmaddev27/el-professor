/*
  platform_uber_pull_set_paused (20261203120010): the panel's lever on one
  company's morning Uber pull.

  The lever is a platform write RPC on companies.lifecycle (owner and support,
  D2) whose one write lands in uber_pull_schedules, a table that keeps both
  context triggers. So the write succeeds only inside a SUPPORT session on that
  company, and the trigger pair, not the function, is what refuses the rest.
  Every refusal below has a mutation control: the same call with the trigger
  (or the capability) that is meant to refuse it taken away, in a subtransaction
  that is rolled back, must then go through. A refusal that still happens with
  its cause removed was never measuring that cause.

    0  shape: grants, no write policy and no client write privilege on the
       table (with a control that plants a policy), both triggers on it
    1  (a) the owner outside any context: refused, nothing written, exactly one
       audit row of the function's own
    2  (b) the owner in a support session on A: the reason is required; a pause
       writes exactly one support_write row and exactly one RPC row; a repeat is
       invalid_status; a resume; a direct client UPDATE is still refused
    3  (c) the owner in a view context on A: refused, nothing written
    4  (d) a support session on B pausing A: refused, nothing written; B itself
       is paused and resumed from that session
    5  (e) billing, read_only and a company administrator: `denied`; a support
       holder is allowed
    6  (f) the morning job's candidates leave a paused company out and list it
       again after the resume; the company's own settings read and the panel's
       company read model follow the row

  Principals and companies are this file's own (md5-derived ids, invented
  names); nothing here reads seed.sql's rows.
*/

\set ON_ERROR_STOP on

BEGIN;

-- ─── GoTrue stubs (as in support-write-audit.sql) ───────────────────────────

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

CREATE OR REPLACE FUNCTION _up_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- NULL is a failure: a check that could not be evaluated proved nothing.
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_desc;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _up_id(p_what text) RETURNS uuid
LANGUAGE sql IMMUTABLE AS $$ SELECT md5('up:' || p_what)::uuid $$;

/*
  Back to the kit's owner, with no claims and no support-write flag. The flag
  is transaction-local and nothing clears it for its own account, so without
  this a flag armed by one case would still be set when the next case's mutant
  switches the statement trigger off.
*/
CREATE OR REPLACE FUNCTION _up_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE NONE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.session_id', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('app_private.support_write_context', '', true);
END $$;

/** A signed-in caller with a password sign-in and, when given, its sign-in session. */
CREATE OR REPLACE FUNCTION _up_as(p_user uuid, p_session uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM _up_reset();
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  IF p_session IS NOT NULL THEN
    PERFORM set_config('request.jwt.claim.session_id', p_session::text, true);
  END IF;
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

/** Runs p_sql as that caller and KEEPS what it wrote: the audit rows are the point. */
CREATE OR REPLACE FUNCTION _up_do(p_user uuid, p_session uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out   text;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _up_as(p_user, p_session);
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, '<null>');
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
    v_out := 'ERR ' || v_state || ' ' || v_msg;
  END;
  PERFORM _up_reset();
  RETURN v_out;
END $$;

/** The lever as that caller, effects kept. Raises when it raises rather than answers. */
CREATE OR REPLACE FUNCTION _up_lever(p_user uuid, p_session uuid, p_company uuid,
                                     p_paused boolean, p_reason text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_out text := _up_do(p_user, p_session,
                       format('SELECT public.platform_uber_pull_set_paused(%L, %L, %L)::text',
                              p_company, p_paused, p_reason));
BEGIN
  IF left(v_out, 4) = 'ERR ' OR v_out = '<null>' THEN
    RAISE EXCEPTION 'FAIL: the lever raised instead of answering: %', v_out;
  END IF;
  RETURN v_out::jsonb;
END $$;

/** Opens a context for that caller and answers its id. */
CREATE OR REPLACE FUNCTION _up_open(p_user uuid, p_session uuid, p_company uuid,
                                    p_mode text, p_reason text) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_out jsonb;
BEGIN
  v_out := _up_do(p_user, p_session,
                  format('SELECT public.platform_context_open(%L, %L, %L)::text',
                         p_company, p_mode, p_reason))::jsonb;
  IF (v_out ->> 'success') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: platform_context_open(%) answered %', p_mode, v_out;
  END IF;
  RETURN (v_out -> 'context' ->> 'id')::uuid;
END $$;

CREATE OR REPLACE FUNCTION _up_close(p_user uuid, p_session uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_out jsonb;
BEGIN
  v_out := _up_do(p_user, p_session, 'SELECT public.platform_context_close()::text')::jsonb;
  IF (v_out ->> 'success') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: platform_context_close answered %', v_out;
  END IF;
END $$;

/** The audit log's high-water mark, so each check counts only its own rows. */
CREATE OR REPLACE FUNCTION _up_mark() RETURNS bigint
LANGUAGE sql AS $$ SELECT coalesce(max(l.id), 0) FROM app_private.platform_audit_log l $$;

/** Rows after a mark whose action matches a LIKE pattern. */
CREATE OR REPLACE FUNCTION _up_rows(p_since bigint, p_like text) RETURNS bigint
LANGUAGE sql AS $$
  SELECT count(*) FROM app_private.platform_audit_log l
   WHERE l.id > p_since AND l.action LIKE p_like
$$;

CREATE OR REPLACE FUNCTION _up_all_rows(p_since bigint) RETURNS bigint
LANGUAGE sql AS $$ SELECT count(*) FROM app_private.platform_audit_log l WHERE l.id > p_since $$;

/** The lever's own row after a mark (exactly one is asserted before this is read). */
CREATE OR REPLACE FUNCTION _up_lever_row(p_since bigint) RETURNS app_private.platform_audit_log
LANGUAGE sql AS $$
  SELECT l.* FROM app_private.platform_audit_log l
   WHERE l.id > p_since AND l.action = 'company.set_uber_pull_paused'
   ORDER BY l.id DESC LIMIT 1
$$;

/** The schedule row as the kit owner sees it, or NULL when there is none. */
CREATE OR REPLACE FUNCTION _up_sched(p_company uuid) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT to_jsonb(s) - 'id' FROM public.uber_pull_schedules s WHERE s.company_id = p_company
$$;

/*
  The mutation control. In a subtransaction that is always rolled back: switch
  off the named triggers on uber_pull_schedules (or run a setup statement as the
  owner), become the caller, run p_sql, then count, as the owner, what it wrote.
  Answers {"answer", "support_rows", "lever_rows", "row"} — the row being the
  schedule of p_company as the call left it.
*/
CREATE OR REPLACE FUNCTION _up_mutant(p_disable text[], p_setup text, p_user uuid, p_session uuid,
                                      p_company uuid, p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_mark bigint := _up_mark();
  v_out  jsonb;
  v_ans  text;
  v_trg  text;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _up_reset();
    FOREACH v_trg IN ARRAY coalesce(p_disable, ARRAY[]::text[]) LOOP
      EXECUTE format('ALTER TABLE public.uber_pull_schedules DISABLE TRIGGER %I', v_trg);
    END LOOP;
    IF p_setup IS NOT NULL THEN
      EXECUTE p_setup;
    END IF;
    PERFORM _up_as(p_user, p_session);
    EXECUTE p_sql INTO v_ans;
    PERFORM _up_reset();
    v_out := jsonb_build_object(
               'answer',       v_ans::jsonb,
               'support_rows', _up_rows(v_mark, 'support_write.uber_pull_schedules.%'),
               'lever_rows',   _up_rows(v_mark, 'company.set_uber_pull_paused'),
               'row',          _up_sched(p_company));
    RAISE EXCEPTION USING ERRCODE = 'ZZ011', MESSAGE = v_out::text;
  EXCEPTION
    WHEN SQLSTATE 'ZZ011' THEN
      v_out := SQLERRM::jsonb;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      RAISE EXCEPTION 'FAIL: mutant raised % %', v_state, v_msg;
  END;
  PERFORM _up_reset();
  RETURN v_out;
END $$;

/** True when no client can write uber_pull_schedules: no write policy, no write privilege. */
CREATE OR REPLACE FUNCTION _up_schedule_write_closed() RETURNS boolean
LANGUAGE sql AS $$
  SELECT NOT EXISTS (SELECT 1 FROM pg_policies
                      WHERE schemaname = 'public' AND tablename = 'uber_pull_schedules'
                        AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL'))
     AND NOT has_table_privilege('authenticated', 'public.uber_pull_schedules', 'INSERT')
     AND NOT has_table_privilege('authenticated', 'public.uber_pull_schedules', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.uber_pull_schedules', 'DELETE')
     AND NOT has_table_privilege('anon', 'public.uber_pull_schedules', 'INSERT')
     AND NOT has_table_privilege('anon', 'public.uber_pull_schedules', 'UPDATE')
     AND NOT has_table_privilege('anon', 'public.uber_pull_schedules', 'DELETE')
$$;

CREATE OR REPLACE FUNCTION _up_candidate(p_company uuid) RETURNS boolean
LANGUAGE sql AS $$
  SELECT EXISTS (SELECT 1 FROM public.uber_pull_daily_candidates(500, NULL) c WHERE c.company_id = p_company)
$$;

-- ─── fixtures ───────────────────────────────────────────────────────────────
--
-- Two healthy, connected companies (a live sealed Reidey credential each, so
-- the morning job lists both), an administrator of A, and the four platform
-- roles. The platform accounts carry no company, so anything they write is a
-- session's doing.

INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status) VALUES
  (_up_id('company:a'), 'UP A', 'up-a', 'approved', 'active', 'basic', 'active'),
  (_up_id('company:b'), 'UP B', 'up-b', 'approved', 'active', 'basic', 'active');

INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token, disabled_at, created_at) VALUES
  (_up_id('company:a'), 'reidey', md5('up-a') || md5('up-a2'), 'v1.upsealone.upsealtwo', NULL, now() - interval '10 days'),
  (_up_id('company:b'), 'reidey', md5('up-b') || md5('up-b2'), 'v1.upsealone.upsealtwo', NULL, now() - interval '10 days');

INSERT INTO auth.users (id, email, email_confirmed_at)
SELECT _up_id('user:' || v.who), 'up-' || v.who || '@test.invalid', now()
  FROM (VALUES ('owner'), ('support'), ('billing'), ('readonly'), ('admin-a')) AS v(who);

INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
SELECT _up_id('user:' || v.who), 'up-' || v.who || '@test.invalid', 'UP ' || v.who, v.role,
       (SELECT r.id FROM roles r WHERE r.name = v.role AND r.company_id IS NULL),
       v.company_id, 'active'
  FROM (VALUES
    ('owner',    'viewer', NULL::uuid),
    ('support',  'viewer', NULL::uuid),
    ('billing',  'viewer', NULL::uuid),
    ('readonly', 'viewer', NULL::uuid),
    ('admin-a',  'admin',  _up_id('company:a'))
  ) AS v(who, role, company_id);

INSERT INTO app_private.platform_staff (user_id, role, note) VALUES
  (_up_id('user:owner'),    'owner',     'up'),
  (_up_id('user:support'),  'support',   'up'),
  (_up_id('user:billing'),  'billing',   'up'),
  (_up_id('user:readonly'), 'read_only', 'up');

INSERT INTO auth.sessions (id, user_id)
SELECT _up_id('session:' || v.who), _up_id('user:' || v.who)
  FROM (VALUES ('owner'), ('support'), ('billing'), ('readonly'), ('admin-a')) AS v(who);

-- ─── 0. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  c_fn CONSTANT regprocedure := 'public.platform_uber_pull_set_paused(uuid,boolean,text)'::regprocedure;
  v_ok boolean;
BEGIN
  PERFORM _up_ok('0: EXECUTE is authenticated''s alone (anon and the service role hold none)',
    has_function_privilege('authenticated', c_fn, 'EXECUTE')
    AND NOT has_function_privilege('anon', c_fn, 'EXECUTE')
    AND NOT has_function_privilege('service_role', c_fn, 'EXECUTE'));
  PERFORM _up_ok('0: the lever is SECURITY DEFINER and VOLATILE',
    (SELECT p.prosecdef AND p.provolatile = 'v' FROM pg_proc p WHERE p.oid = c_fn));

  PERFORM _up_ok('0: uber_pull_schedules still has no write policy and no client write privilege',
    _up_schedule_write_closed());
  -- Control: the check sees a planted write policy.
  BEGIN
    CREATE POLICY up_planted ON public.uber_pull_schedules FOR UPDATE TO authenticated USING (true);
    v_ok := _up_schedule_write_closed();
    RAISE EXCEPTION USING ERRCODE = 'ZZ011', MESSAGE = v_ok::text;
  EXCEPTION WHEN SQLSTATE 'ZZ011' THEN
    v_ok := SQLERRM::boolean;
  END;
  PERFORM _up_ok('0 control: the same check fails with a planted UPDATE policy', v_ok = false);
  BEGIN
    GRANT UPDATE ON public.uber_pull_schedules TO authenticated;
    v_ok := _up_schedule_write_closed();
    RAISE EXCEPTION USING ERRCODE = 'ZZ011', MESSAGE = v_ok::text;
  EXCEPTION WHEN SQLSTATE 'ZZ011' THEN
    v_ok := SQLERRM::boolean;
  END;
  PERFORM _up_ok('0 control: and with a planted UPDATE grant', v_ok = false);

  PERFORM _up_ok('0: both context triggers are on the table and enabled',
    (SELECT count(*) FROM pg_trigger t
      WHERE t.tgrelid = 'public.uber_pull_schedules'::regclass
        AND t.tgname IN ('refuse_read_only_context_write', 'record_support_write')
        AND t.tgenabled IN ('O', 'A')) = 2);

  PERFORM _up_ok('0: both companies start with no schedule row and are the morning job''s candidates',
    _up_sched(_up_id('company:a')) IS NULL AND _up_sched(_up_id('company:b')) IS NULL
    AND _up_candidate(_up_id('company:a')) AND _up_candidate(_up_id('company:b')));
END $$;

-- ─── 1. (a) the owner outside any context ──────────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  u_o  CONSTANT uuid := _up_id('user:owner');
  s_o  CONSTANT uuid := _up_id('session:owner');
  v_mark bigint;
  v_ans  jsonb;
  v_mut  jsonb;
  r      app_private.platform_audit_log%ROWTYPE;
BEGIN
  v_mark := _up_mark();
  v_ans := _up_lever(u_o, s_o, co_a, true, 'Ticket UP-0');
  PERFORM _up_ok('(a) the owner with no context is refused as support_session_required',
    (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'support_session_required'
    AND (v_ans ->> 'error') = 'Dafür ist eine offene Support-Sitzung für dieses Unternehmen nötig.');
  PERFORM _up_ok('(a) nothing was written: A still has no schedule row', _up_sched(co_a) IS NULL);
  PERFORM _up_ok('(a) exactly one audit row, the lever''s own, and no support_write row',
    _up_all_rows(v_mark) = 1
    AND _up_rows(v_mark, 'company.set_uber_pull_paused') = 1
    AND _up_rows(v_mark, 'support_write.%') = 0);
  r := _up_lever_row(v_mark);
  PERFORM _up_ok('(a) that row: write, error, the company, the actor and its role, the code and the operator''s reason',
    r.category = 'write' AND r.outcome = 'error' AND r.company_id = co_a
    AND r.target_type = 'company' AND r.target_id = co_a::text
    AND r.actor_user_id = u_o AND r.actor_role = 'owner'
    AND (r.after_value ->> 'reason') = 'support_session_required'
    AND (r.after_value ->> 'operator_reason') = 'Ticket UP-0'
    AND r.before_value IS NULL);

  -- Mutation control: with the trigger pair switched off, the same call by the
  -- same owner goes through. So the refusal above is the triggers', and the
  -- function adds no session check of its own that could drift from them.
  v_mut := _up_mutant(ARRAY['refuse_read_only_context_write', 'record_support_write'], NULL, u_o, s_o, co_a,
             format('SELECT public.platform_uber_pull_set_paused(%L, true, %L)::text', co_a, 'Ticket UP-0'));
  PERFORM _up_ok('(a) control: without the trigger pair the owner''s call writes the pause',
    (v_mut -> 'answer' ->> 'success') = 'true' AND (v_mut -> 'row' ->> 'enabled') = 'false'
    AND (v_mut ->> 'support_rows')::int = 0);
  PERFORM _up_ok('(a) control rolled back: A still has no schedule row', _up_sched(co_a) IS NULL);
END $$;

-- ─── 2. (b) the owner in a support session on A ────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  u_o  CONSTANT uuid := _up_id('user:owner');
  s_o  CONSTANT uuid := _up_id('session:owner');
  c_session_reason CONSTANT text := 'Uber-Abruf pausieren oder fortsetzen';
  v_ctx   uuid;
  v_mark  bigint;
  v_ans   jsonb;
  v_mut   jsonb;
  v_before jsonb;
  v_bad   text;
  r       app_private.platform_audit_log%ROWTYPE;
  s       app_private.platform_audit_log%ROWTYPE;
BEGIN
  v_ctx := _up_open(u_o, s_o, co_a, 'support', c_session_reason);

  -- The reason is required: empty, blank, over 500 characters, or absent.
  FOREACH v_bad IN ARRAY ARRAY['', '   ', repeat('x', 501), NULL] LOOP
    v_mark := _up_mark();
    v_ans := _up_lever(u_o, s_o, co_a, true, v_bad);
    PERFORM _up_ok(format('(b) a reason of %s characters is refused as invalid',
                          coalesce(length(v_bad)::text, 'NULL')),
      (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'invalid');
    PERFORM _up_ok('(b) … nothing written, one error row of the lever''s, its text not copied',
      _up_sched(co_a) IS NULL
      AND _up_all_rows(v_mark) = 1
      AND _up_rows(v_mark, 'company.set_uber_pull_paused') = 1
      AND (_up_lever_row(v_mark)).outcome = 'error'
      AND NOT ((_up_lever_row(v_mark)).after_value ? 'operator_reason'));
  END LOOP;

  -- The pause.
  v_mark := _up_mark();
  v_ans := _up_lever(u_o, s_o, co_a, true, '  Ticket UP-1  ');
  PERFORM _up_ok('(b) the owner in a support session on A pauses A',
    (v_ans ->> 'success') = 'true' AND (v_ans ->> 'paused') = 'true' AND NOT (v_ans ? 'reason'));
  PERFORM _up_ok('(b) the row: enabled is false, stamped by the owner',
    (_up_sched(co_a) ->> 'enabled') = 'false' AND (_up_sched(co_a) ->> 'updated_by') = u_o::text);
  PERFORM _up_ok('(b) exactly two audit rows: one support_write insert and one lever row',
    _up_all_rows(v_mark) = 2
    AND _up_rows(v_mark, 'support_write.uber_pull_schedules.insert') = 1
    AND _up_rows(v_mark, 'company.set_uber_pull_paused') = 1);
  SELECT * INTO s FROM app_private.platform_audit_log l
   WHERE l.id > v_mark AND l.action = 'support_write.uber_pull_schedules.insert';
  PERFORM _up_ok('(b) the support row names the session, its reason and the company',
    s.category = 'support' AND s.outcome = 'ok' AND s.company_id = co_a
    AND s.actor_user_id = u_o AND s.session_id = s_o
    AND (s.after_value ->> 'context_id') = v_ctx::text
    AND (s.after_value ->> 'reason') = c_session_reason
    AND (s.after_value -> 'values' ->> 'enabled') = 'false');
  r := _up_lever_row(v_mark);
  PERFORM _up_ok('(b) the lever row: write, ok, before and after, the trimmed operator reason',
    r.category = 'write' AND r.outcome = 'ok' AND r.company_id = co_a
    AND r.target_type = 'company' AND r.target_id = co_a::text
    AND r.actor_user_id = u_o AND r.actor_role = 'owner'
    AND r.before_value = '{"paused": false}'::jsonb
    AND r.after_value = jsonb_build_object('paused', true, 'operator_reason', 'Ticket UP-1'));

  -- Mutation control for the support row: with record_support_write off, the
  -- same pause writes and leaves no support row, so "exactly one" above counts
  -- the trigger's row and not something else's.
  v_mut := _up_mutant(ARRAY['record_support_write'], 'DELETE FROM public.uber_pull_schedules WHERE company_id = '
                        || quote_literal(co_a), u_o, s_o, co_a,
             format('SELECT public.platform_uber_pull_set_paused(%L, true, %L)::text', co_a, 'Ticket UP-1'));
  PERFORM _up_ok('(b) control: without record_support_write the pause leaves no support row, and still one lever row',
    (v_mut -> 'answer' ->> 'success') = 'true'
    AND (v_mut ->> 'support_rows')::int = 0 AND (v_mut ->> 'lever_rows')::int = 1);

  -- A repeat changes nothing and says so.
  v_before := _up_sched(co_a);
  v_mark := _up_mark();
  v_ans := _up_lever(u_o, s_o, co_a, true, 'Ticket UP-1b');
  PERFORM _up_ok('(b) pausing a paused company is invalid_status with its own sentence',
    (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'invalid_status'
    AND (v_ans ->> 'error') = 'Der Uber-Abruf dieses Unternehmens ist bereits pausiert.');
  -- now() is constant in this transaction, so the row alone could not show a
  -- write; the count can: any write would have left a support_write row.
  PERFORM _up_ok('(b) … the row is untouched and only the lever''s error row is written',
    _up_sched(co_a) = v_before
    AND _up_all_rows(v_mark) = 1 AND (_up_lever_row(v_mark)).outcome = 'error');

  -- The client still writes no schedule directly, even inside the session.
  PERFORM _up_ok('(b) a direct UPDATE by the owner in the support session is refused by privilege',
    _up_do(u_o, s_o, format('UPDATE public.uber_pull_schedules SET enabled = true WHERE company_id = %L RETURNING 1',
                            co_a)) LIKE 'ERR 42501%');

  -- The resume, with a reason of exactly 500 characters.
  v_mark := _up_mark();
  v_ans := _up_lever(u_o, s_o, co_a, false, repeat('r', 500));
  PERFORM _up_ok('(b) the resume with a 500-character reason succeeds',
    (v_ans ->> 'success') = 'true' AND (v_ans ->> 'paused') = 'false');
  PERFORM _up_ok('(b) … the row stays, enabled true; one support_write update and one lever row',
    (_up_sched(co_a) ->> 'enabled') = 'true'
    AND _up_all_rows(v_mark) = 2
    AND _up_rows(v_mark, 'support_write.uber_pull_schedules.update') = 1
    AND _up_rows(v_mark, 'company.set_uber_pull_paused') = 1
    AND (_up_lever_row(v_mark)).before_value = '{"paused": true}'::jsonb);

  v_ans := _up_lever(u_o, s_o, co_a, false, 'Ticket UP-1c');
  PERFORM _up_ok('(b) resuming a running company is invalid_status with its own sentence',
    (v_ans ->> 'reason') = 'invalid_status'
    AND (v_ans ->> 'error') = 'Der Uber-Abruf dieses Unternehmens läuft bereits.');

  PERFORM _up_close(u_o, s_o);
END $$;

-- ─── 3. (c) the owner in a view context on A ───────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  u_o  CONSTANT uuid := _up_id('user:owner');
  s_o  CONSTANT uuid := _up_id('session:owner');
  v_before jsonb;
  v_mark   bigint;
  v_ans    jsonb;
  v_mut    jsonb;
BEGIN
  PERFORM _up_open(u_o, s_o, co_a, 'view', NULL);
  v_before := _up_sched(co_a);

  v_mark := _up_mark();
  v_ans := _up_lever(u_o, s_o, co_a, true, 'Ticket UP-2');
  PERFORM _up_ok('(c) the owner in a view context on A is refused as support_session_required',
    (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'support_session_required');
  PERFORM _up_ok('(c) nothing changed, one lever error row, no support row',
    _up_sched(co_a) = v_before
    AND _up_all_rows(v_mark) = 1 AND (_up_lever_row(v_mark)).outcome = 'error'
    AND _up_rows(v_mark, 'support_write.%') = 0);

  -- Mutation control: the view refusal is refuse_read_only_context_write's.
  v_mut := _up_mutant(ARRAY['refuse_read_only_context_write'], NULL, u_o, s_o, co_a,
             format('SELECT public.platform_uber_pull_set_paused(%L, true, %L)::text', co_a, 'Ticket UP-2'));
  PERFORM _up_ok('(c) control: without refuse_read_only_context_write the view context''s call writes',
    (v_mut -> 'answer' ->> 'success') = 'true' AND (v_mut -> 'row' ->> 'enabled') = 'false');
  PERFORM _up_ok('(c) control rolled back', _up_sched(co_a) = v_before);

  PERFORM _up_close(u_o, s_o);
END $$;

-- ─── 4. (d) a support session on B pausing A ───────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  co_b CONSTANT uuid := _up_id('company:b');
  u_s  CONSTANT uuid := _up_id('user:support');
  s_s  CONSTANT uuid := _up_id('session:support');
  v_before jsonb;
  v_mark   bigint;
  v_ans    jsonb;
  v_mut    jsonb;
BEGIN
  PERFORM _up_open(u_s, s_s, co_b, 'support', 'Uber-Abruf pausieren oder fortsetzen');
  v_before := _up_sched(co_a);

  v_mark := _up_mark();
  v_ans := _up_lever(u_s, s_s, co_a, true, 'Ticket UP-3');
  PERFORM _up_ok('(d) a support session on B cannot pause A: support_session_other_company',
    (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'support_session_other_company'
    AND (v_ans ->> 'error') LIKE 'Die offene Support-Sitzung gilt einem anderen Unternehmen.%');
  PERFORM _up_ok('(d) nothing changed on A, one lever error row, no support row',
    _up_sched(co_a) = v_before
    AND _up_all_rows(v_mark) = 1 AND (_up_lever_row(v_mark)).outcome = 'error'
    AND (_up_lever_row(v_mark)).actor_role = 'support'
    AND _up_rows(v_mark, 'support_write.%') = 0);

  -- Mutation control: the company check is record_support_write's.
  v_mut := _up_mutant(ARRAY['record_support_write'], NULL, u_s, s_s, co_a,
             format('SELECT public.platform_uber_pull_set_paused(%L, true, %L)::text', co_a, 'Ticket UP-3'));
  PERFORM _up_ok('(d) control: without record_support_write the session on B writes A',
    (v_mut -> 'answer' ->> 'success') = 'true' AND (v_mut -> 'row' ->> 'enabled') = 'false');
  PERFORM _up_ok('(d) control rolled back', _up_sched(co_a) = v_before);

  -- The same session does pause and resume its own company.
  v_ans := _up_lever(u_s, s_s, co_b, true, 'Ticket UP-3b');
  PERFORM _up_ok('(d) the session on B pauses B', (v_ans ->> 'success') = 'true'
    AND (_up_sched(co_b) ->> 'enabled') = 'false');
  v_ans := _up_lever(u_s, s_s, co_b, false, 'Ticket UP-3c');
  PERFORM _up_ok('(d) and resumes it', (v_ans ->> 'success') = 'true'
    AND (_up_sched(co_b) ->> 'enabled') = 'true');

  PERFORM _up_close(u_s, s_s);
END $$;

-- ─── 5. (e) who holds the lever ─────────────────────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  u_s  CONSTANT uuid := _up_id('user:support');
  s_s  CONSTANT uuid := _up_id('session:support');
  u_b  CONSTANT uuid := _up_id('user:billing');
  s_b  CONSTANT uuid := _up_id('session:billing');
  v_who    text;
  v_user   uuid;
  v_before jsonb;
  v_mark   bigint;
  v_ans    jsonb;
  v_mut    jsonb;
BEGIN
  v_before := _up_sched(co_a);

  -- billing and read_only lack companies.lifecycle; a company administrator is
  -- no platform account at all. Each is refused `denied` before anything else.
  FOREACH v_who IN ARRAY ARRAY['billing', 'readonly', 'admin-a'] LOOP
    v_user := _up_id('user:' || v_who);
    v_mark := _up_mark();
    v_ans := _up_lever(v_user, _up_id('session:' || v_who), co_a, true, 'Ticket UP-4');
    PERFORM _up_ok(format('(e) %s is refused as denied', v_who),
      (v_ans ->> 'success') = 'false' AND (v_ans ->> 'reason') = 'denied'
      AND (v_ans ->> 'error') = 'Keine Berechtigung für diese Aktion.');
    PERFORM _up_ok(format('(e) %s: nothing changed, exactly one denied row, no support row', v_who),
      _up_sched(co_a) = v_before
      AND _up_all_rows(v_mark) = 1
      AND (_up_lever_row(v_mark)).outcome = 'denied'
      AND _up_rows(v_mark, 'support_write.%') = 0);
  END LOOP;

  -- Mutation control: the refusal is the capability. The same billing account
  -- given the support role is refused for want of a session instead.
  v_mut := _up_mutant(NULL,
             format('UPDATE app_private.platform_staff SET role = ''support'' WHERE user_id = %L', u_b),
             u_b, s_b, co_a,
             format('SELECT public.platform_uber_pull_set_paused(%L, true, %L)::text', co_a, 'Ticket UP-4'));
  PERFORM _up_ok('(e) control: billing promoted to support passes the capability check',
    (v_mut -> 'answer' ->> 'reason') = 'support_session_required');

  -- A support holder in a support session on A pauses and resumes it.
  PERFORM _up_open(u_s, s_s, co_a, 'support', 'Uber-Abruf pausieren oder fortsetzen');
  v_mark := _up_mark();
  v_ans := _up_lever(u_s, s_s, co_a, true, 'Ticket UP-4b');
  PERFORM _up_ok('(e) support in a support session on A pauses A',
    (v_ans ->> 'success') = 'true' AND (_up_sched(co_a) ->> 'enabled') = 'false'
    AND _up_rows(v_mark, 'support_write.uber_pull_schedules.update') = 1
    AND (_up_lever_row(v_mark)).actor_role = 'support' AND (_up_lever_row(v_mark)).outcome = 'ok');
  v_ans := _up_lever(u_s, s_s, co_a, false, 'Ticket UP-4c');
  PERFORM _up_ok('(e) and resumes it', (v_ans ->> 'success') = 'true'
    AND (_up_sched(co_a) ->> 'enabled') = 'true');
  PERFORM _up_close(u_s, s_s);
END $$;

-- ─── 6. (f) what the pause stops ────────────────────────────────────────────

DO $$
DECLARE
  co_a CONSTANT uuid := _up_id('company:a');
  co_b CONSTANT uuid := _up_id('company:b');
  u_o  CONSTANT uuid := _up_id('user:owner');
  s_o  CONSTANT uuid := _up_id('session:owner');
  u_a  CONSTANT uuid := _up_id('user:admin-a');
  s_a  CONSTANT uuid := _up_id('session:admin-a');
  c_admin_read CONSTANT text :=
    'SELECT coalesce((SELECT s.enabled FROM public.uber_pull_schedules s WHERE s.company_id = '
    || quote_literal(_up_id('company:a')) || ')::text, ''no row'')';
  c_ops_read CONSTANT text :=
    'SELECT public.platform_company_operations(' || quote_literal(_up_id('company:a')) || ')::text';
  v_ans jsonb;
BEGIN
  PERFORM _up_ok('(f) before: A and B are both the morning job''s candidates',
    _up_candidate(co_a) AND _up_candidate(co_b));
  PERFORM _up_ok('(f) before: A''s administrator reads the pull as running',
    _up_do(u_a, s_a, c_admin_read) = 'true');

  PERFORM _up_open(u_o, s_o, co_a, 'support', 'Uber-Abruf pausieren oder fortsetzen');
  v_ans := _up_lever(u_o, s_o, co_a, true, 'Ticket UP-5');
  PERFORM _up_ok('(f) the owner pauses A', (v_ans ->> 'success') = 'true');

  PERFORM _up_ok('(f) paused: A is left out of the candidates, B is still listed',
    NOT _up_candidate(co_a) AND _up_candidate(co_b));
  PERFORM _up_ok('(f) paused: A''s administrator reads the row as paused (the settings card)',
    _up_do(u_a, s_a, c_admin_read) = 'false');
  PERFORM _up_ok('(f) paused: the panel''s company read model says paused',
    (_up_do(u_o, s_o, c_ops_read)::jsonb -> 'uber_pull' ->> 'paused') = 'true');

  v_ans := _up_lever(u_o, s_o, co_a, false, 'Ticket UP-5b');
  PERFORM _up_ok('(f) the owner resumes A', (v_ans ->> 'success') = 'true');

  PERFORM _up_ok('(f) resumed: A is listed again', _up_candidate(co_a) AND _up_candidate(co_b));
  PERFORM _up_ok('(f) resumed: A''s administrator reads the pull as running',
    _up_do(u_a, s_a, c_admin_read) = 'true');
  PERFORM _up_ok('(f) resumed: the panel''s company read model says running',
    (_up_do(u_o, s_o, c_ops_read)::jsonb -> 'uber_pull' ->> 'paused') = 'false');

  PERFORM _up_close(u_o, s_o);
END $$;

ROLLBACK;
