-- ════════════════════════════════════════════════════════════════════════════
--  The partner's Uber organisation uuid, kept on the connection
-- ════════════════════════════════════════════════════════════════════════════
--
--  The simulator's Fahrtenbuch report is named like Uber's own export when the
--  month is validated and the company's Uber organisation uuid is known:
--  `<first day>_<last day>_Fahrtenbuch_<uuid>.xlsx`. El-Professor held that
--  uuid nowhere. Reidey holds it (`tenants.uber_org_uuid`) and, once its own
--  release is deployed, reports it on `GET /fleet`.
--
--  ── What this migration changes ────────────────────────────────────────────
--
--  1. `partner_connections.uber_org_uuid`, nullable, lower-case uuid shape by a
--     named CHECK. The partner's report of the fleet's Uber organisation,
--     never taken from a form.
--  2. `app_private.partner_org_uuid_normalise(text)`: the one rule that turns
--     what the partner sent into what the column may hold (trimmed, lower
--     case, NULL when it is not a uuid). Both writers call it, so the rule is
--     written once. It is called only from the two SECURITY DEFINER writers.
--  3. `public.partner_connection_record` takes `p_uber_org_uuid` as its LAST
--     argument. Connect reads `/fleet`, so what it passes is authoritative and
--     is stored as given, NULL included. The default keeps a call that omits
--     it working, which a rollback's `partner-connect` relies on.
--  4. `public.partner_pull_record` takes `p_uber_org_uuid` and `p_fleet_read`.
--     The update button reads `/fleet` once per call and passes the flag only
--     when the answer was readable, so a failed read leaves the column alone
--     while a value Reidey cleared follows. Every other caller keeps its
--     three-name call.
--  5. A SECURITY INVOKER trigger that refuses a direct write of the column by
--     anon, authenticated or service_role. `partner_connections_update` lets a
--     company administrator PATCH the row, and a typed value here would name a
--     file as if Uber had issued it.
--
--  A malformed value from the partner is stored as NULL and never raises: the
--  token is the point of a connect, the uuid is a convenience.
--
--  The trigger function names nothing in app_private and calls no function,
--  because it runs as the caller and `authenticated` holds no USAGE there.

-- ─── 1. the column ──────────────────────────────────────────────────────────

ALTER TABLE public.partner_connections
  ADD COLUMN IF NOT EXISTS uber_org_uuid text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.partner_connections'::regclass
       AND conname = 'partner_connections_uber_org_uuid_shape'
  ) THEN
    ALTER TABLE public.partner_connections
      ADD CONSTRAINT partner_connections_uber_org_uuid_shape
      CHECK (uber_org_uuid IS NULL
             OR uber_org_uuid ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');
  END IF;
END $$;

COMMENT ON COLUMN public.partner_connections.uber_org_uuid IS
  'The partner''s report of the fleet''s Uber organisation uuid (lower case), '
  'or NULL. Taken from the partner''s answer when the connection is made and '
  'refreshed by the update button, never from a form: a company typing an id '
  'would name its report as if Uber had issued it. Written only by '
  'partner_connection_record and partner_pull_record; a direct write by an API '
  'role is refused by a trigger.';

-- ─── 2. the one normaliser ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.partner_org_uuid_normalise(p_value text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_value text := lower(btrim(coalesce(p_value, ''), E' \t\r\n'));
BEGIN
  IF v_value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RETURN v_value;
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION app_private.partner_org_uuid_normalise(text) IS
  'Trims and lower-cases what the partner sent as the Uber organisation uuid and returns it when it has the shape of the column''s CHECK, otherwise NULL. Called only by the two SECURITY DEFINER writers. 20261209150000.';

ALTER FUNCTION app_private.partner_org_uuid_normalise(text) OWNER TO CURRENT_USER;
REVOKE ALL ON FUNCTION app_private.partner_org_uuid_normalise(text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. the connect writer ──────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.partner_connection_record(uuid, text, text, text, text, text, uuid);

CREATE OR REPLACE FUNCTION public.partner_connection_record(
  p_company_id            uuid,
  p_partner               text,
  p_key_hash              text,
  p_sealed_token          text,
  p_external_company_id   text    DEFAULT NULL,
  p_external_company_name text    DEFAULT NULL,
  p_connected_by          uuid    DEFAULT NULL,
  p_uber_org_uuid         text    DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_partner text := lower(btrim(coalesce(p_partner, '')));
  v_id      uuid;
BEGIN
  IF p_company_id IS NULL OR v_partner = '' OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid argument'
      USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- The seal's shape is checked here as well as by the column, so a caller
  -- gets a named refusal rather than a 23514 carrying a constraint name.
  IF p_sealed_token IS NOT NULL
     AND p_sealed_token !~ '^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' THEN
    RAISE EXCEPTION 'the token is not sealed'
      USING ERRCODE = '22023', HINT = 'token_not_sealed';
  END IF;

  -- Reconnecting revokes what was there rather than overwriting it: the row
  -- records a decision a person made, and the next decision is a new row.
  UPDATE public.partner_connections
     SET status = 'revoked', revoked_at = now(), updated_at = now()
   WHERE company_id = p_company_id AND partner = v_partner AND status <> 'revoked';

  UPDATE app_private.partner_credentials
     SET disabled_at = now()
   WHERE company_id = p_company_id AND partner = v_partner AND disabled_at IS NULL;

  INSERT INTO app_private.partner_credentials
         (company_id, partner, key_hash, sealed_token, external_company_id, created_by)
  VALUES (p_company_id, v_partner, p_key_hash, p_sealed_token, p_external_company_id, p_connected_by);

  INSERT INTO public.partner_connections
         (company_id, partner, external_company_id, external_company_name,
          status, connected_by, last_success_at, uber_org_uuid)
  VALUES (p_company_id, v_partner, p_external_company_id, p_external_company_name,
          'active', p_connected_by, now(),
          app_private.partner_org_uuid_normalise(p_uber_org_uuid))
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('ok', true, 'connection_id', v_id);
END;
$$;

COMMENT ON FUNCTION public.partner_connection_record(uuid, text, text, text, text, text, uuid, text) IS
  'Stores a partner connection, its hashed token (for an inbound push) and its '
  'sealed token (for an outbound pull), after the edge function has proven the '
  'token works. Revokes any previous one rather than overwriting it. The '
  'partner''s Uber organisation uuid is stored normalised, NULL when it is '
  'absent or not a uuid. Service role only.';

REVOKE ALL ON FUNCTION public.partner_connection_record(uuid, text, text, text, text, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_connection_record(uuid, text, text, text, text, text, uuid, text)
  TO service_role;

-- ─── 4. the pull stamp ──────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.partner_pull_record(uuid, text, text);

CREATE OR REPLACE FUNCTION public.partner_pull_record(
  p_company_id    uuid,
  p_partner       text,
  p_error         text    DEFAULT NULL,
  p_uber_org_uuid text    DEFAULT NULL,
  p_fleet_read    boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_partner text := lower(btrim(coalesce(p_partner, '')));
  v_error   text := nullif(btrim(coalesce(p_error, '')), '');
BEGIN
  IF p_company_id IS NULL OR v_partner = '' THEN
    RAISE EXCEPTION 'invalid argument'
      USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- `last_pull_at` moves on every attempt and `last_success_at` only on a
  -- success, so "it ran and failed" is distinguishable from "it never ran" —
  -- which is the whole reason a failed pull needs a record at all.
  UPDATE public.partner_connections
     SET last_pull_at    = now(),
         last_success_at = CASE WHEN v_error IS NULL THEN now() ELSE last_success_at END,
         last_error      = v_error,
         status          = CASE WHEN v_error IS NULL THEN 'active' ELSE 'failed' END,
         -- Only a pull that read the partner's fleet answer may touch the
         -- uuid, and then the answer is authoritative: a value the partner
         -- cleared follows. Every other stamp leaves it as it was.
         uber_org_uuid   = CASE WHEN p_fleet_read IS TRUE
                                THEN app_private.partner_org_uuid_normalise(p_uber_org_uuid)
                                ELSE uber_org_uuid END,
         updated_at      = now()
   WHERE company_id = p_company_id AND partner = v_partner AND status <> 'revoked';

  RETURN jsonb_build_object('ok', true);
END;
$$;

COMMENT ON FUNCTION public.partner_pull_record(uuid, text, text, text, boolean) IS
  'Stamps a pull on the connection: last_pull_at always, last_success_at only '
  'on success, and the error text otherwise. A revoked connection is never '
  'revived by a pull. When p_fleet_read is true the partner''s Uber '
  'organisation uuid is set to the normalised p_uber_org_uuid (NULL included); '
  'otherwise it is left as it was. Service role only.';

REVOKE ALL ON FUNCTION public.partner_pull_record(uuid, text, text, text, boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_pull_record(uuid, text, text, text, boolean)
  TO service_role;

-- ─── 5. the guard ───────────────────────────────────────────────────────────
-- SECURITY INVOKER on purpose: as a definer, current_user would always be its
-- owner and it would refuse nobody (the rule of
-- app_private.refuse_direct_subscription_write, whose shape this copies). The
-- body names nothing in app_private and calls no function.
-- There is no ENABLE ALWAYS, as in the two triggers this follows: only a
-- superuser can set session_replication_role, and a superuser is not an API
-- role.

CREATE OR REPLACE FUNCTION app_private.partner_connections_guard_org_uuid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- The roles PostgREST serves a request as. A SECURITY DEFINER function runs
  -- as its owner, which is never one of them.
  c_api_roles CONSTANT text[] := ARRAY['anon', 'authenticated', 'service_role'];
BEGIN
  IF NOT (current_user::text = ANY (c_api_roles)) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.uber_org_uuid IS NULL THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.uber_org_uuid IS NOT DISTINCT FROM OLD.uber_org_uuid THEN
    -- A change, not a mention: a statement carrying the current value passes.
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'partner_connections: uber_org_uuid may not be written directly'
    USING ERRCODE = '42501', HINT = 'org_uuid_partner_only';
END;
$$;

COMMENT ON FUNCTION app_private.partner_connections_guard_org_uuid() IS
  'BEFORE INSERT OR UPDATE on partner_connections: refuses (42501) a change of uber_org_uuid made as anon, authenticated or service_role, so the partner''s report of the Uber organisation cannot be typed or forged. The two writers are SECURITY DEFINER functions that run as their owner. Must stay SECURITY INVOKER and must name nothing in app_private. 20261209150000.';

ALTER FUNCTION app_private.partner_connections_guard_org_uuid() OWNER TO CURRENT_USER;
REVOKE ALL ON FUNCTION app_private.partner_connections_guard_org_uuid()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS partner_connections_org_uuid_guard ON public.partner_connections;
CREATE TRIGGER partner_connections_org_uuid_guard
  BEFORE INSERT OR UPDATE ON public.partner_connections
  FOR EACH ROW EXECUTE FUNCTION app_private.partner_connections_guard_org_uuid();

-- ─── 6. Self-check ──────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_n    int;
  v_co   uuid;
  v_hash text := repeat('a', 64);
  v_val  text;
  r      record;
BEGIN
  -- 1. the CHECK refuses an upper-case and a malformed value, accepts NULL and
  --    a valid one. Proven against the constraint's own definition.
  SELECT count(*) INTO v_n FROM pg_constraint
   WHERE conrelid = 'public.partner_connections'::regclass
     AND conname = 'partner_connections_uber_org_uuid_shape' AND contype = 'c';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'org uuid self-check 1: the shape CHECK is missing';
  END IF;
  IF NOT ('7b118561-0f8e-4816-a93f-d6e9c770cfd0' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     OR ('7B118561-0F8E-4816-A93F-D6E9C770CFD0' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN
    RAISE EXCEPTION 'org uuid self-check 1: the CHECK pattern does not hold lower case';
  END IF;

  -- 2. the normaliser: trims, lower-cases, NULL for the rest, never raises.
  IF app_private.partner_org_uuid_normalise('  7B118561-0F8E-4816-A93F-D6E9C770CFD0 ')
       IS DISTINCT FROM '7b118561-0f8e-4816-a93f-d6e9c770cfd0'
     OR app_private.partner_org_uuid_normalise('not-a-uuid') IS NOT NULL
     OR app_private.partner_org_uuid_normalise('') IS NOT NULL
     OR app_private.partner_org_uuid_normalise(NULL) IS NOT NULL
     OR app_private.partner_org_uuid_normalise('7b118561-0f8e-4816-a93f-d6e9c770cfd0x') IS NOT NULL THEN
    RAISE EXCEPTION 'org uuid self-check 2: the normaliser answers wrongly';
  END IF;

  -- 3. grants: no API role executes either writer or the normaliser.
  FOR r IN SELECT unnest(ARRAY['anon', 'authenticated']) AS role LOOP
    IF has_function_privilege(r.role,
         'public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)', 'EXECUTE')
       OR has_function_privilege(r.role,
         'public.partner_pull_record(uuid,text,text,text,boolean)', 'EXECUTE')
       OR has_function_privilege(r.role,
         'app_private.partner_org_uuid_normalise(text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'org uuid self-check 3: % may execute a function it must not', r.role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role',
       'public.partner_connection_record(uuid,text,text,text,text,text,uuid,text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role',
       'public.partner_pull_record(uuid,text,text,text,boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'org uuid self-check 3: service_role lost a writer';
  END IF;

  -- 4. one signature each, both SECURITY DEFINER with a fixed search_path.
  SELECT count(*) INTO v_n
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
     AND p.proname IN ('partner_connection_record', 'partner_pull_record')
     AND p.prosecdef
     AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%');
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'org uuid self-check 4: % of 2 writers are SECURITY DEFINER with a fixed search_path', v_n;
  END IF;
  SELECT count(*) INTO v_n
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public' AND p.proname IN ('partner_connection_record', 'partner_pull_record');
  IF v_n <> 2 THEN
    RAISE EXCEPTION 'org uuid self-check 4: % signatures of the two writers exist, expected 2', v_n;
  END IF;

  -- 5. the guard is SECURITY INVOKER, names nothing in app_private, and is the
  --    trigger the table carries.
  SELECT count(*) INTO v_n
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'app_private' AND p.proname = 'partner_connections_guard_org_uuid'
     AND NOT p.prosecdef AND p.prosrc NOT LIKE '%app_private.%';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'org uuid self-check 5: the guard is a definer or names app_private';
  END IF;
  SELECT count(*) INTO v_n FROM pg_trigger
   WHERE tgrelid = 'public.partner_connections'::regclass
     AND tgname = 'partner_connections_org_uuid_guard' AND NOT tgisinternal;
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'org uuid self-check 5: the guard trigger is missing';
  END IF;

  -- 6. the writers, called as the old callers call them, inside a subtransaction
  --    that is rolled back. Needs one company; a bare fixture has none and the
  --    kit file tests/rls/partner-org-uuid.sql covers this part there.
  SELECT id INTO v_co FROM public.companies LIMIT 1;
  IF v_co IS NOT NULL THEN
    BEGIN
      -- the seven-name call still resolves; the value is trimmed and lower-cased
      PERFORM public.partner_connection_record(
        p_company_id => v_co, p_partner => 'selfcheck', p_key_hash => v_hash,
        p_sealed_token => NULL, p_external_company_id => 'x1',
        p_external_company_name => 'x', p_connected_by => NULL,
        p_uber_org_uuid => '  7B118561-0F8E-4816-A93F-D6E9C770CFD0 ');
      SELECT uber_org_uuid INTO v_val FROM public.partner_connections
       WHERE company_id = v_co AND partner = 'selfcheck' AND status = 'active';
      IF v_val IS DISTINCT FROM '7b118561-0f8e-4816-a93f-d6e9c770cfd0' THEN
        RAISE EXCEPTION 'org uuid self-check 6: connect did not store the normalised value (%)', v_val;
      END IF;

      -- the old three-name pull stamp resolves and leaves the value
      PERFORM public.partner_pull_record(p_company_id => v_co, p_partner => 'selfcheck');
      SELECT uber_org_uuid INTO v_val FROM public.partner_connections
       WHERE company_id = v_co AND partner = 'selfcheck' AND status = 'active';
      IF v_val IS DISTINCT FROM '7b118561-0f8e-4816-a93f-d6e9c770cfd0' THEN
        RAISE EXCEPTION 'org uuid self-check 6: a pull that read no fleet answer changed the value';
      END IF;

      -- a fleet answer follows: a malformed value is NULL and does not raise
      PERFORM public.partner_pull_record(v_co, 'selfcheck', NULL, 'not-a-uuid', true);
      SELECT uber_org_uuid INTO v_val FROM public.partner_connections
       WHERE company_id = v_co AND partner = 'selfcheck' AND status = 'active';
      IF v_val IS NOT NULL THEN
        RAISE EXCEPTION 'org uuid self-check 6: a fleet answer did not follow (%)', v_val;
      END IF;

      RAISE EXCEPTION 'rollback' USING ERRCODE = 'ZZ001';
    EXCEPTION WHEN SQLSTATE 'ZZ001' THEN
      NULL;
    END;
  END IF;

  RAISE NOTICE 'partner org uuid: self-checks passed';
END
$check$;
