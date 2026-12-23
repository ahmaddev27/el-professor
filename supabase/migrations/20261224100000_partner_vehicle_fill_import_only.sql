-- The Fahrzeugtyp fill happens in the administrator's import only.
--
-- 20261223100000 also filled cars.fahrzeugtyp from the roster apply, which the
-- partner-pull edge function calls with the service role. Two defects:
--   * the import that follows the pull then found nothing left to fill, so its
--     "typed" count missed those cars;
--   * a service-role call carries no subject, so a platform account pulling in
--     a support session changed cars with no support_write.cars.update row.
--
-- The roster apply now only stores the proposal. partner_vehicles_import is
-- unchanged: its helper fills every empty linked car of the company and counts
-- them. Make and model are also trimmed of all whitespace, not spaces alone.
--
-- This migration writes no data.

CREATE TEMP TABLE _fzi_before AS
SELECT p.proowner,
       p.prosecdef,
       p.proconfig,
       coalesce(p.proacl::text, '') AS acl
  FROM pg_proc p
 WHERE p.oid = 'public.partner_vehicle_roster_apply(uuid,text,jsonb)'::regprocedure;

CREATE OR REPLACE FUNCTION public.partner_vehicle_roster_apply(
  p_company_id uuid,
  p_partner    text,
  p_vehicles   jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_partner  text := lower(btrim(coalesce(p_partner, '')));
  v_seen     int := 0;
  v_new      int := 0;
  v_row      jsonb;
  v_external text;
  v_existed  boolean;
  v_make     text;
  v_model    text;
  v_type     text;
  -- btrim strips spaces only: a tab, a newline or a no-break space would be
  -- stored as a type and block every later fill.
  c_edges    constant text := '^[\s\u00A0]+|[\s\u00A0]+$';
BEGIN
  IF p_company_id IS NULL OR v_partner = '' THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;
  IF p_vehicles IS NULL OR jsonb_typeof(p_vehicles) <> 'array' THEN
    RAISE EXCEPTION 'the vehicle page is not an array' USING ERRCODE = '22023', HINT = 'invalid_roster';
  END IF;

  FOR v_row IN SELECT * FROM jsonb_array_elements(p_vehicles) LOOP
    v_external := btrim(coalesce(v_row ->> 'id', ''));
    CONTINUE WHEN v_external = '';

    -- Make and model count only as strings; anything else is ignored. The
    -- joined text is capped first and trimmed after, so a cut never leaves a
    -- trailing space.
    v_make  := CASE WHEN jsonb_typeof(v_row -> 'make') = 'string'
                    THEN nullif(regexp_replace(v_row ->> 'make', c_edges, '', 'g'), '') END;
    v_model := CASE WHEN jsonb_typeof(v_row -> 'model') = 'string'
                    THEN nullif(regexp_replace(v_row ->> 'model', c_edges, '', 'g'), '') END;
    v_type  := nullif(regexp_replace(left(concat_ws(' ', v_make, v_model), 80), c_edges, '', 'g'), '');

    SELECT true INTO v_existed FROM public.partner_vehicle_links l
     WHERE l.company_id = p_company_id AND l.partner = v_partner
       AND l.external_vehicle_id = v_external;

    INSERT INTO public.partner_vehicle_links AS l
           (company_id, partner, external_vehicle_id, proposed_plate, proposed_fahrzeugtyp)
    VALUES (p_company_id, v_partner, v_external,
            nullif(btrim(coalesce(v_row ->> 'license_plate', '')), ''), v_type)
    ON CONFLICT (company_id, partner, external_vehicle_id) DO UPDATE
       SET proposed_plate       = excluded.proposed_plate,
           -- An old Reidey sends neither key: keep what an earlier page stored.
           proposed_fahrzeugtyp = coalesce(excluded.proposed_fahrzeugtyp, l.proposed_fahrzeugtyp),
           updated_at           = now();

    v_seen := v_seen + 1;
    IF NOT coalesce(v_existed, false) THEN v_new := v_new + 1; END IF;
    v_existed := NULL;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'seen', v_seen, 'new', v_new);
END;
$$;

REVOKE ALL ON FUNCTION public.partner_vehicle_roster_apply(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_vehicle_roster_apply(uuid, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION app_private.partner_vehicle_fill_fahrzeugtyp(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── self-check ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  c_apply  constant text := 'public.partner_vehicle_roster_apply(uuid,text,jsonb)';
  c_import constant text := 'public.partner_vehicles_import(text)';
  c_fill   constant text := 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)';
  v_old    record;
  v_new    record;
  v_owner  oid;
BEGIN
  SELECT * INTO v_old FROM _fzi_before;
  SELECT p.proowner, p.prosecdef, p.proconfig, coalesce(p.proacl::text, '') AS acl, p.prosrc
    INTO v_new
    FROM pg_proc p
   WHERE p.oid = c_apply::regprocedure;

  IF v_new.prosrc ~* 'partner_vehicle_fill_fahrzeugtyp'
     OR v_new.prosrc ~* 'update\s+(public\.)?cars\M' THEN
    RAISE EXCEPTION 'self-check: the roster apply must write no car';
  END IF;
  IF v_new.proowner IS DISTINCT FROM v_old.proowner
     OR v_new.prosecdef IS DISTINCT FROM v_old.prosecdef
     OR v_new.proconfig IS DISTINCT FROM v_old.proconfig
     OR v_new.acl IS DISTINCT FROM v_old.acl THEN
    RAISE EXCEPTION 'self-check: the roster apply changed its owner, SECURITY DEFINER, config or ACL';
  END IF;
  IF has_function_privilege('anon', c_apply, 'EXECUTE')
     OR has_function_privilege('authenticated', c_apply, 'EXECUTE')
     OR NOT has_function_privilege('service_role', c_apply, 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the roster apply is for service_role alone';
  END IF;
  IF has_function_privilege('anon', c_import, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', c_import, 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the vehicle import is for authenticated alone';
  END IF;

  -- The import runs as its owner, which must reach the helper.
  SELECT p.proowner INTO v_owner FROM pg_proc p WHERE p.oid = c_import::regprocedure;
  IF NOT has_function_privilege(v_owner, c_fill, 'EXECUTE')
     OR NOT has_schema_privilege(v_owner, 'app_private', 'USAGE') THEN
    RAISE EXCEPTION 'self-check: the vehicle import''s owner cannot reach the fill helper';
  END IF;
  IF has_function_privilege('anon', c_fill, 'EXECUTE')
     OR has_function_privilege('authenticated', c_fill, 'EXECUTE')
     OR has_function_privilege('service_role', c_fill, 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the fill helper is reachable by an API role';
  END IF;
END $$;

DROP TABLE _fzi_before;
