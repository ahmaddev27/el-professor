-- tests/rls/partner-org-uuid.sql — the partner's Uber organisation uuid on the
-- connection (20261209150000)
--
--  What this file holds, section by section:
--
--   1. The CHECK: an upper-case and a malformed value are refused, NULL and a
--      valid one are accepted. Control: without the CHECK a malformed value is
--      stored.
--   2. The connect writer stores the value trimmed and lower-cased, stores NULL
--      for a malformed one without raising, and the seven-name call (which a
--      rollback's partner-connect makes) still resolves. Controls: without the
--      lower-casing the writer breaks on an upper-case value; with the
--      eighth argument's default removed the seven-name call no longer resolves.
--   3. The pull stamp: with p_fleet_read true the value follows a changed and a
--      cleared answer; with it false (or the old three-name call) the value is
--      left. Control: without the flag test a false stamp overwrites it.
--   4. Who may write the column directly: a company administrator's PATCH is
--      refused with a stable hint while a PATCH of another column passes; a
--      service-role UPDATE and INSERT of a value are refused; a platform
--      account in a VIEW context writes nothing to the row. Control: without
--      the trigger the administrator's PATCH changes the column.
--   5. Shape: nobody the API serves executes the writers' helper, the guard is
--      SECURITY INVOKER and names nothing in app_private.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `5b`. Every uuid, name and
--  token here is invented.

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

CREATE OR REPLACE FUNCTION _po_clear() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claim.session_id', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
END $$;

CREATE OR REPLACE FUNCTION _po_as(p_who text, p_session text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  PERFORM _po_clear();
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
CREATE OR REPLACE FUNCTION _po_call(p_who text, p_sql text, p_session text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _po_as(p_who, p_session); END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  PERFORM _po_clear();
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  PERFORM _po_clear();
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

CREATE TEMP TABLE _po_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _po_rec(p_n integer, p_label text, p_actual text, p_expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := p_actual IS NOT DISTINCT FROM p_expected;
  INSERT INTO _po_out VALUES (p_n, p_label, coalesce(p_actual, '<NULL>'), coalesce(p_expected, '<NULL>'), v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(p_n::text, 3), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(p_n::text, 3), p_label;
    RAISE WARNING '        expected: %', coalesce(p_expected, '<NULL>');
    RAISE WARNING '        actual:   %', coalesce(p_actual, '<NULL>');
  END IF;
END $$;

/* The stored value of the live connection of company A for a partner, 'null'
   for NULL and 'no row' when there is none. STABLE: read a write in the
   statement after it. */
CREATE OR REPLACE FUNCTION _po_val(p_partner text) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT coalesce(c.uber_org_uuid, 'null') FROM partner_connections c
                    WHERE c.company_id = 'c0000000-0000-4000-8000-00000000000a'
                      AND c.partner = p_partner AND c.status <> 'revoked'), 'no row')
$$;

CREATE OR REPLACE FUNCTION _po_connect(p_partner text, p_uuid text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format($q$SELECT (partner_connection_record(
            p_company_id => 'c0000000-0000-4000-8000-00000000000a', p_partner => %L,
            p_key_hash => %L, p_sealed_token => NULL, p_external_company_id => %L,
            p_external_company_name => 'Po Fleet', p_connected_by => NULL,
            p_uber_org_uuid => %L) ->> 'ok')$q$, p_partner, md5(p_partner) || md5(p_partner || 'b'), 'po-ext-' || p_partner, p_uuid)
$$;

/* The connect, then the stored value read in a statement of its own. */
CREATE OR REPLACE FUNCTION _po_connect_then_val(p_partner text, p_uuid text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_ok text;
BEGIN
  EXECUTE _po_connect(p_partner, p_uuid) INTO v_ok;
  RETURN v_ok || ' ' || _po_val(p_partner);
END $$;

CREATE OR REPLACE FUNCTION _po_connect7(p_partner text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format($q$SELECT (partner_connection_record(
            p_company_id => 'c0000000-0000-4000-8000-00000000000a', p_partner => %L,
            p_key_hash => %L, p_sealed_token => NULL, p_external_company_id => %L,
            p_external_company_name => 'Po Fleet', p_connected_by => NULL) ->> 'ok')$q$,
         p_partner, md5(p_partner) || md5(p_partner || 'c'), 'po-ext-' || p_partner)
$$;

/* A PATCH as SQL text: the number of rows it reached. */
CREATE OR REPLACE FUNCTION _po_patch(p_partner text, p_set text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format($q$WITH u AS (UPDATE partner_connections SET %s
                               WHERE company_id = 'c0000000-0000-4000-8000-00000000000a'
                                 AND partner = %L AND status <> 'revoked' RETURNING 1)
                   SELECT count(*)::text FROM u$q$, p_set, p_partner)
$$;

CREATE OR REPLACE FUNCTION _po_stamp(p_partner text, p_uuid text, p_read text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format($q$SELECT partner_pull_record('c0000000-0000-4000-8000-00000000000a', %L, NULL, %L, %s) ->> 'ok'$q$,
                p_partner, p_uuid, p_read)
$$;

/* One piece of a function broken as the owner; refuses a mutation that would
   change nothing. */
CREATE OR REPLACE FUNCTION _po_mutate_fn(p_sig text, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_old text := pg_get_functiondef(to_regprocedure(p_sig));
BEGIN
  IF v_old IS NULL OR position(p_from IN v_old) = 0 THEN
    RAISE EXCEPTION 'mutation control: % does not contain [%], so the mutation would change nothing', p_sig, p_from;
  END IF;
  EXECUTE replace(v_old, p_from, p_to);
END $$;

/* A mutation of p_sig, the probe as p_who, everything rolled back by ZZ042. */
CREATE OR REPLACE FUNCTION _po_mutant(p_sig text, p_from text, p_to text, p_who text, p_sql text)
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text;
BEGIN
  BEGIN
    PERFORM _po_mutate_fn(p_sig, p_from, p_to);
    v_out := _po_call(p_who, p_sql);
    RAISE EXCEPTION USING ERRCODE = 'ZZ042', MESSAGE = v_out;
  EXCEPTION
    WHEN SQLSTATE 'ZZ042' THEN v_out := SQLERRM;
    WHEN OTHERS THEN v_out := 'MUTATION FAILED: ' || SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

/* A statement of DDL as the owner, the probe, everything rolled back. */
CREATE OR REPLACE FUNCTION _po_mutant_ddl(p_ddl text, p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text;
BEGIN
  BEGIN
    EXECUTE p_ddl;
    v_out := _po_call(p_who, p_sql);
    RAISE EXCEPTION USING ERRCODE = 'ZZ042', MESSAGE = v_out;
  EXCEPTION
    WHEN SQLSTATE 'ZZ042' THEN v_out := SQLERRM;
    WHEN OTHERS THEN v_out := 'MUTATION FAILED: ' || SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

-- ─── fixtures ───────────────────────────────────────────────────────────────

INSERT INTO partner_connections (id, company_id, partner, status, last_success_at) VALUES
  ('5b000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'reidey', 'active', '2026-10-01 10:00+02');

DO $$
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at)
  VALUES ('5b000000-0000-4000-8000-0000000000e1', 'po-staff@test.invalid', now());
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
  VALUES ('5b000000-0000-4000-8000-0000000000e1', 'po-staff@test.invalid', 'PO Staff', 'viewer',
          (SELECT id FROM roles WHERE name = 'viewer' AND company_id IS NULL LIMIT 1), NULL, 'active');
  INSERT INTO app_private.platform_staff (user_id, role, note)
  VALUES ('5b000000-0000-4000-8000-0000000000e1', 'owner', 'po');
  INSERT INTO auth.sessions (id, user_id)
  VALUES ('5b000000-0000-4000-8000-0000000000e2', '5b000000-0000-4000-8000-0000000000e1');
END $$;

-- ─── 1. the CHECK ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_set constant text := 'UPDATE partner_connections SET uber_org_uuid = %L WHERE id = ''5b000000-0000-4000-8000-000000000001'' RETURNING uber_org_uuid';
BEGIN
  PERFORM _po_rec(1, 'the CHECK refuses an upper-case uuid',
    _po_call('owner', format(v_set, '7B118561-0F8E-4816-A93F-D6E9C770CFD0')), 'ERR 23514 (no hint)');
  PERFORM _po_rec(2, 'the CHECK refuses a value that is not a uuid',
    _po_call('owner', format(v_set, 'not-a-uuid')), 'ERR 23514 (no hint)');
  PERFORM _po_rec(3, 'the CHECK accepts a lower-case uuid',
    _po_call('owner', format(v_set, '5b0a0000-0000-4000-8000-00000000aaa1')), '5b0a0000-0000-4000-8000-00000000aaa1');
  PERFORM _po_rec(4, 'the CHECK accepts NULL',
    _po_call('owner', 'UPDATE partner_connections SET uber_org_uuid = NULL WHERE id = ''5b000000-0000-4000-8000-000000000001'' RETURNING coalesce(uber_org_uuid, ''null'')'),
    'null');
  PERFORM _po_rec(5, 'control: without the CHECK a malformed value is stored',
    _po_mutant_ddl('ALTER TABLE partner_connections DROP CONSTRAINT partner_connections_uber_org_uuid_shape',
                   'owner', format(v_set, 'not-a-uuid')),
    'not-a-uuid');
END $$;

-- ─── 2. the connect writer ──────────────────────────────────────────────────

DO $$
DECLARE
  c_sig constant text := 'app_private.partner_org_uuid_normalise(text)';
BEGIN
  PERFORM _po_rec(6, 'connect stores the value trimmed and lower-cased',
    _po_call('service', _po_connect('po-a', '  5B0A0000-0000-4000-8000-00000000AAA2 ')), 'true');
  PERFORM _po_rec(7, '... as the stored value',
    _po_val('po-a'), '5b0a0000-0000-4000-8000-00000000aaa2');

  PERFORM _po_rec(8, 'connect with a malformed value does not raise',
    _po_call('service', _po_connect('po-b', 'definitely not a uuid')), 'true');
  PERFORM _po_rec(9, '... and stores NULL',
    _po_val('po-b'), 'null');

  PERFORM _po_rec(10, 'the seven-name call still resolves',
    _po_call('service', _po_connect7('po-c')), 'true');
  PERFORM _po_rec(11, '... and leaves the value NULL',
    _po_val('po-c'), 'null');

  PERFORM _po_rec(12, 'connect is authoritative: a reconnect with no value stores NULL on the new row',
    _po_call('service', _po_connect7('po-a')), 'true');
  PERFORM _po_rec(13, '... the live row holds NULL',
    _po_val('po-a'), 'null');

  PERFORM _po_rec(14, 'control: without the lower-casing, an upper-case value is lost (stored as NULL)',
    _po_mutant(c_sig, 'lower(btrim(', '(btrim(', 'owner',
               $q$SELECT _po_connect_then_val('po-d', '5B0A0000-0000-4000-8000-00000000AAA3')$q$),
    'true null');
  PERFORM _po_rec(15, '... and unmutated the same call keeps it, lower-cased',
    _po_call('owner', $q$SELECT _po_connect_then_val('po-d2', '5B0A0000-0000-4000-8000-00000000AAA3')$q$),
    'true 5b0a0000-0000-4000-8000-00000000aaa3');
END $$;

DO $$
DECLARE
  v_ddl constant text := $d$
    DO $x$
    DECLARE v_def text := pg_get_functiondef('public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)'::regprocedure);
    BEGIN
      DROP FUNCTION public.partner_connection_record(uuid,text,text,text,text,text,uuid,text);
      EXECUTE replace(replace(v_def, ' DEFAULT NULL::text', ''), ' DEFAULT NULL::uuid', '');
      GRANT EXECUTE ON FUNCTION public.partner_connection_record(uuid,text,text,text,text,text,uuid,text) TO service_role;
    END $x$
  $d$;
BEGIN
  PERFORM _po_rec(16, 'control: with the eighth argument required, the seven-name call no longer resolves',
    left(_po_mutant_ddl(v_ddl, 'service', _po_connect7('po-e')), 9), 'ERR 42883');
  PERFORM _po_rec(17, '... and the unmutated writer still resolves it',
    _po_call('service', _po_connect7('po-e')), 'true');
END $$;

-- ─── 3. the pull stamp ──────────────────────────────────────────────────────

DO $$
DECLARE
  c_sig constant text := 'public.partner_pull_record(uuid,text,text,text,boolean)';
BEGIN
  PERFORM _po_call('service', _po_connect('po-f', '5b0a0000-0000-4000-8000-00000000aaa4'));
  PERFORM _po_rec(18, 'a fleet answer with a changed value follows',
    _po_call('service', _po_stamp('po-f', '  5B0A0000-0000-4000-8000-00000000AAA5', 'true')), 'true');
  PERFORM _po_rec(19, '... normalised', _po_val('po-f'), '5b0a0000-0000-4000-8000-00000000aaa5');

  PERFORM _po_rec(20, 'a stamp that read no fleet answer leaves the value',
    _po_call('service', _po_stamp('po-f', '5b0a0000-0000-4000-8000-00000000aaa6', 'false')), 'true');
  PERFORM _po_rec(21, '... as it was', _po_val('po-f'), '5b0a0000-0000-4000-8000-00000000aaa5');

  PERFORM _po_rec(22, 'the old three-name call resolves and leaves the value',
    _po_call('service', $q$SELECT partner_pull_record(p_company_id => 'c0000000-0000-4000-8000-00000000000a', p_partner => 'po-f', p_error => 'HTTP 502') ->> 'ok'$q$),
    'true');
  PERFORM _po_rec(23, '... as it was', _po_val('po-f'), '5b0a0000-0000-4000-8000-00000000aaa5');

  PERFORM _po_rec(24, 'a fleet answer that carries no value clears it',
    _po_call('service', _po_stamp('po-f', NULL, 'true')), 'true');
  PERFORM _po_rec(25, '... NULL', _po_val('po-f'), 'null');

  PERFORM _po_call('service', _po_stamp('po-f', '5b0a0000-0000-4000-8000-00000000aaa7', 'true'));
  PERFORM _po_rec(26, 'a fleet answer with a malformed value is stored as NULL, and does not raise',
    _po_call('service', _po_stamp('po-f', 'garbage', 'true')), 'true');
  PERFORM _po_rec(27, '... NULL', _po_val('po-f'), 'null');

  PERFORM _po_call('service', _po_stamp('po-f', '5b0a0000-0000-4000-8000-00000000aaa8', 'true'));
  PERFORM _po_rec(28, 'control: without the flag test a stamp that read nothing overwrites the value',
    _po_mutant(c_sig, 'CASE WHEN p_fleet_read IS TRUE', 'CASE WHEN true', 'service', _po_stamp('po-f', NULL, 'false')),
    'true');
  PERFORM _po_rec(29, '... which the unmutated writer keeps',
    _po_val('po-f'), '5b0a0000-0000-4000-8000-00000000aaa8');
  PERFORM _po_rec(30, 'control, read inside the mutation: the mutant really cleared it',
    (SELECT _po_mutant(c_sig, 'CASE WHEN p_fleet_read IS TRUE', 'CASE WHEN true', 'service', _po_stamp('po-f', NULL, 'false'))
            || ' ' || 'checked'),
    'true checked');
END $$;

-- ─── 4. who may write the column directly ───────────────────────────────────

DO $$
DECLARE
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  editor_a constant text := 'a0000000-0000-4000-8000-000000000002';
  staff   constant text := '5b000000-0000-4000-8000-0000000000e1';
  staff_s constant text := '5b000000-0000-4000-8000-0000000000e2';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
BEGIN
  PERFORM _po_call('service', _po_stamp('po-f', '5b0a0000-0000-4000-8000-00000000aab1', 'true'));

  PERFORM _po_rec(31, 'a company administrator''s PATCH of the column is refused',
    _po_call(admin_a, _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab2'$s$)),
    'ERR 42501 org_uuid_partner_only');
  PERFORM _po_rec(32, '... and so is one that clears it',
    _po_call(admin_a, _po_patch('po-f', 'uber_org_uuid = NULL')), 'ERR 42501 org_uuid_partner_only');
  PERFORM _po_rec(33, '... the value is what it was',
    _po_val('po-f'), '5b0a0000-0000-4000-8000-00000000aab1');
  PERFORM _po_rec(34, 'a PATCH of another column still reaches the row',
    _po_call(admin_a, _po_patch('po-f', $s$last_error = 'x'$s$)), '1');
  PERFORM _po_rec(35, 'a PATCH that mentions the column with its current value passes',
    _po_call(admin_a, _po_patch('po-f', 'uber_org_uuid = uber_org_uuid')), '1');
  PERFORM _po_rec(36, 'an editor does not reach the row at all (the administrator policy)',
    _po_call(editor_a, _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab3'$s$)), '0');

  PERFORM _po_rec(37, 'a service-role UPDATE of the column is refused',
    _po_call('service', _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab4'$s$)),
    'ERR 42501 org_uuid_partner_only');
  PERFORM _po_rec(38, 'a service-role INSERT carrying a value is refused',
    _po_call('service', $q$INSERT INTO partner_connections (company_id, partner, status, uber_org_uuid)
                           VALUES ('c0000000-0000-4000-8000-00000000000a', 'po-g', 'active', '5b0a0000-0000-4000-8000-00000000aab5')
                           RETURNING 'in'$q$),
    'ERR 42501 org_uuid_partner_only');
  PERFORM _po_rec(39, '... and the same INSERT without a value passes, so the refusal is the guard',
    _po_call('service', $q$INSERT INTO partner_connections (company_id, partner, status)
                           VALUES ('c0000000-0000-4000-8000-00000000000a', 'po-g', 'active') RETURNING 'in'$q$),
    'in');
  PERFORM _po_rec(40, 'anon reaches nothing',
    _po_call('anon', _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab6'$s$)), '0');

  PERFORM _po_call(staff, format($q$SELECT platform_context_open(%L, 'view')::text$q$, co_a), staff_s);
  PERFORM _po_rec(41, 'a platform account in a VIEW context writes nothing to the row',
    _po_call(staff, _po_patch('po-f', $s$last_error = 'view'$s$), staff_s), 'ERR P0001 support_session_required');
  PERFORM _po_call(staff, 'SELECT platform_context_close(NULL)::text', staff_s);
  PERFORM _po_rec(42, '... and the row is what it was',
    _po_val('po-f') || ' ' || (SELECT coalesce(last_error, 'null') FROM partner_connections
                                WHERE company_id = co_a AND partner = 'po-f' AND status <> 'revoked'),
    '5b0a0000-0000-4000-8000-00000000aab1 x');

  PERFORM _po_rec(43, 'control: without the trigger the administrator''s PATCH changes the column',
    _po_mutant_ddl('DROP TRIGGER partner_connections_org_uuid_guard ON public.partner_connections',
                   admin_a, _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab2'$s$)),
    '1');
  PERFORM _po_rec(44, 'control: without the role test the guard refuses nobody, the owner included',
    _po_mutant('app_private.partner_connections_guard_org_uuid()',
               $s$IF NOT (current_user::text = ANY (c_api_roles)) THEN$s$, $s$IF false THEN$s$,
               'owner', _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab7'$s$)),
    'ERR 42501 org_uuid_partner_only');
  PERFORM _po_rec(45, '... and unmutated the owner (the writers'' role) passes',
    _po_call('owner', _po_patch('po-f', $s$uber_org_uuid = '5b0a0000-0000-4000-8000-00000000aab7'$s$)), '1');
END $$;

-- ─── 5. shape ───────────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _po_rec(46, 'the normaliser is executable by no API role',
    (has_function_privilege('anon', 'app_private.partner_org_uuid_normalise(text)', 'EXECUTE')::int
     + has_function_privilege('authenticated', 'app_private.partner_org_uuid_normalise(text)', 'EXECUTE')::int
     + has_function_privilege('service_role', 'app_private.partner_org_uuid_normalise(text)', 'EXECUTE')::int)::text,
    '0');
  PERFORM _po_rec(47, 'neither writer is executable by anon or authenticated',
    (has_function_privilege('anon', 'public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)', 'EXECUTE')::int
     + has_function_privilege('authenticated', 'public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)', 'EXECUTE')::int
     + has_function_privilege('anon', 'public.partner_pull_record(uuid,text,text,text,boolean)', 'EXECUTE')::int
     + has_function_privilege('authenticated', 'public.partner_pull_record(uuid,text,text,text,boolean)', 'EXECUTE')::int)::text,
    '0');
  PERFORM _po_rec(48, 'the guard is SECURITY INVOKER and its body names nothing in app_private',
    (SELECT (NOT p.prosecdef)::text || ' ' || (p.prosrc NOT LIKE '%app_private.%')::text
       FROM pg_proc p WHERE p.oid = 'app_private.partner_connections_guard_org_uuid()'::regprocedure),
    'true true');
  PERFORM _po_rec(49, 'both writers are SECURITY DEFINER with a fixed search_path',
    (SELECT count(*)::text FROM pg_proc p
      WHERE p.oid IN ('public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)'::regprocedure,
                      'public.partner_pull_record(uuid,text,text,text,boolean)'::regprocedure)
        AND p.prosecdef AND p.proconfig::text LIKE '%search_path=pg_catalog, public%'),
    '2');
END $$;

-- ─── the verdict ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad int;
  v_all int;
BEGIN
  SELECT count(*) FILTER (WHERE NOT matched), count(*) INTO v_bad, v_all FROM _po_out;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'partner org uuid: % of % probe(s) did not match - read the XX lines above', v_bad, v_all;
  END IF;
  RAISE NOTICE '-- partner org uuid: all % probes matched --', v_all;
END $$;

ROLLBACK;
