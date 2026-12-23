-- cars.fahrzeugtyp from Reidey's make and model.
--
-- Every car created since 08.12.2026 is Reidey-linked and most have a NULL
-- fahrzeugtyp, because the vehicles payload carried no make or model. Reidey is
-- adding two nullable string keys, "make" and "model", to each vehicle. An old
-- Reidey sends neither, so everything here is additive and tolerates absence.
--
--   1. partner_vehicle_links.proposed_fahrzeugtyp text NULL, with the same CHECK
--      as cars.fahrzeugtyp: not blank, at most 80 characters.
--   2. partner_vehicle_roster_apply restated. It reads make and model only when
--      they are JSON strings, trims each, joins the present parts with one
--      space, caps the result at 80 characters and then trims it; an empty
--      result is NULL, and a NULL never replaces a value stored earlier.
--   3. app_private.partner_vehicle_fill_fahrzeugtyp(company): sets
--      cars.fahrzeugtyp from the linked proposal, only where it is NULL, so a
--      value someone typed is never overwritten. Called by the roster apply
--      and by partner_vehicles_import, whose answer gains "typed".
--   4. A self-check that the two restated functions kept owner, SECURITY
--      DEFINER, search_path and ACL, and that the helper is reachable by nobody
--      the API authenticates as.

-- What the two functions looked like before this file, for the self-check.
CREATE TEMP TABLE _fz_before AS
SELECT p.proname,
       p.proowner,
       p.prosecdef,
       p.proconfig,
       coalesce(p.proacl::text, '') AS acl
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.proname IN ('partner_vehicle_roster_apply', 'partner_vehicles_import');

-- ─── 1. the proposal column ─────────────────────────────────────────────────

ALTER TABLE public.partner_vehicle_links
  ADD COLUMN IF NOT EXISTS proposed_fahrzeugtyp text NULL;

ALTER TABLE public.partner_vehicle_links
  DROP CONSTRAINT IF EXISTS partner_vehicle_links_proposed_fahrzeugtyp_check;
ALTER TABLE public.partner_vehicle_links
  ADD CONSTRAINT partner_vehicle_links_proposed_fahrzeugtyp_check
  CHECK (proposed_fahrzeugtyp IS NULL
         OR (btrim(proposed_fahrzeugtyp) <> '' AND length(proposed_fahrzeugtyp) <= 80));

-- ─── 2. the helper ──────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.partner_vehicle_fill_fahrzeugtyp(p_company_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_filled integer := 0;
BEGIN
  IF p_company_id IS NULL THEN
    RETURN 0;
  END IF;

  -- Only a car with no type yet, so a value someone typed is never replaced.
  -- A car linked twice takes the newest proposal.
  UPDATE public.cars c
     SET fahrzeugtyp = (
           SELECT l.proposed_fahrzeugtyp
             FROM public.partner_vehicle_links l
            WHERE l.company_id = p_company_id AND l.car_id = c.id
              AND l.status = 'linked' AND l.proposed_fahrzeugtyp IS NOT NULL
            ORDER BY l.updated_at DESC, l.id
            LIMIT 1)
   WHERE c.company_id = p_company_id
     AND c.fahrzeugtyp IS NULL
     AND EXISTS (SELECT 1 FROM public.partner_vehicle_links l
                  WHERE l.company_id = p_company_id AND l.car_id = c.id
                    AND l.status = 'linked' AND l.proposed_fahrzeugtyp IS NOT NULL);
  GET DIAGNOSTICS v_filled = ROW_COUNT;
  RETURN v_filled;
END;
$$;

REVOKE ALL ON FUNCTION app_private.partner_vehicle_fill_fahrzeugtyp(uuid) FROM PUBLIC, anon, authenticated;

-- ─── 3. the roster apply, restated ──────────────────────────────────────────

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
                    THEN nullif(btrim(v_row ->> 'make'), '') END;
    v_model := CASE WHEN jsonb_typeof(v_row -> 'model') = 'string'
                    THEN nullif(btrim(v_row ->> 'model'), '') END;
    v_type  := nullif(btrim(left(concat_ws(' ', v_make, v_model), 80)), '');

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

  PERFORM app_private.partner_vehicle_fill_fahrzeugtyp(p_company_id);

  RETURN jsonb_build_object('ok', true, 'seen', v_seen, 'new', v_new);
END;
$$;

REVOKE ALL ON FUNCTION public.partner_vehicle_roster_apply(uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_vehicle_roster_apply(uuid, text, jsonb) TO service_role;

-- ─── 4. the vehicle import, restated ────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.partner_vehicles_import(p_partner text DEFAULT 'reidey')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_company uuid := public.get_active_company_id();
  v_caller  uuid := auth.uid();
  v_member  uuid;
  v_partner text := lower(btrim(coalesce(p_partner, '')));
  v_link    record;
  v_key     text;
  v_plate   text;
  v_car     uuid;
  v_created int := 0;
  v_typed   int := 0;
  v_linked  int := 0;
  v_skipped jsonb := '[]'::jsonb;
  v_reason  text;
BEGIN
  IF v_caller IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'Keine Berechtigung.' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  SELECT up.company_id INTO v_member FROM public.user_profiles up WHERE up.user_id = v_caller;
  IF v_member IS DISTINCT FROM v_company THEN
    RAISE EXCEPTION 'a platform session imports nothing'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;

  IF NOT public.is_company_admin() THEN
    RAISE EXCEPTION 'Keine Berechtigung.' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  IF v_partner = '' THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('partner_fleet_import:' || v_company::text, 0));

  FOR v_link IN
    SELECT * FROM public.partner_vehicle_links l
     WHERE l.company_id = v_company AND l.partner = v_partner AND l.status = 'pending'
     ORDER BY l.created_at, l.id
  LOOP
    v_key := app_private.partner_plate_key(v_link.proposed_plate);
    v_car := NULL;
    v_reason := NULL;

    IF v_key = '' THEN
      v_reason := 'plate_missing';
    ELSE
      SELECT c.id INTO v_car FROM public.cars c
       WHERE c.company_id = v_company AND app_private.partner_plate_key(c.kennzeichen) = v_key
         AND NOT EXISTS (SELECT 1 FROM public.partner_vehicle_links x
                          WHERE x.company_id = v_company AND x.partner = v_partner
                            AND x.car_id = c.id)
       ORDER BY c.created_at, c.id LIMIT 1;

      IF v_car IS NULL AND EXISTS (
        SELECT 1 FROM public.cars c
         WHERE c.company_id = v_company AND app_private.partner_plate_key(c.kennzeichen) = v_key
      ) THEN
        v_reason := 'plate_duplicate';
      END IF;
    END IF;

    IF v_reason IS NULL AND v_car IS NULL THEN
      v_plate := upper(regexp_replace(btrim(v_link.proposed_plate), '\s+', ' ', 'g'));
      BEGIN
        INSERT INTO public.cars (kennzeichen, created_by, company_id)
        VALUES (v_plate, v_caller, v_company)
        RETURNING id INTO v_car;
        v_created := v_created + 1;
      EXCEPTION
        WHEN unique_violation THEN
          -- The column is unique across all companies. Which company holds it
          -- is not ours to say.
          v_reason := 'plate_unavailable';
          v_car := NULL;
        WHEN SQLSTATE 'P0001' THEN
          IF SQLERRM LIKE 'Fahrzeuglimit%' THEN
            v_reason := 'limit_reached';
            v_car := NULL;
          ELSE
            RAISE;
          END IF;
      END;
    ELSIF v_reason IS NULL THEN
      v_linked := v_linked + 1;
    END IF;

    IF v_reason IS NULL THEN
      UPDATE public.partner_vehicle_links
         SET status = 'linked', car_id = v_car,
             linked_by = v_caller, linked_at = now(), updated_at = now()
       WHERE id = v_link.id;
    ELSE
      v_skipped := v_skipped || jsonb_build_object(
        'link_id', v_link.id, 'plate', v_link.proposed_plate, 'reason', v_reason);
    END IF;
  END LOOP;

  v_typed := app_private.partner_vehicle_fill_fahrzeugtyp(v_company);

  RETURN jsonb_build_object('ok', true, 'created', v_created, 'linked', v_linked, 'typed', v_typed,
                            'skipped_count', jsonb_array_length(v_skipped), 'skipped', v_skipped);
END;
$$;

REVOKE ALL ON FUNCTION public.partner_vehicles_import(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.partner_vehicles_import(text) TO authenticated;

-- ─── 5. self-check ──────────────────────────────────────────────────────────

DO $$
DECLARE
  v_name text;
  v_old  record;
  v_new  record;
BEGIN
  FOR v_name IN SELECT unnest(ARRAY['partner_vehicle_roster_apply', 'partner_vehicles_import']) LOOP
    SELECT * INTO v_old FROM _fz_before WHERE proname = v_name;
    SELECT p.proowner, p.prosecdef, p.proconfig, coalesce(p.proacl::text, '') AS acl
      INTO v_new
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.proname = v_name;

    IF v_old.proname IS NULL THEN
      RAISE EXCEPTION 'self-check: % did not exist before this migration', v_name;
    END IF;
    IF v_new.proowner IS DISTINCT FROM v_old.proowner
       OR v_new.prosecdef IS DISTINCT FROM v_old.prosecdef
       OR v_new.proconfig IS DISTINCT FROM v_old.proconfig
       OR v_new.acl IS DISTINCT FROM v_old.acl THEN
      RAISE EXCEPTION 'self-check: % changed its owner, SECURITY DEFINER, config or ACL', v_name;
    END IF;
    IF v_new.prosecdef IS NOT TRUE
       OR v_new.proconfig IS NULL
       OR NOT ('search_path=pg_catalog, public' = ANY (v_new.proconfig)) THEN
      RAISE EXCEPTION 'self-check: % is not SECURITY DEFINER with a pinned search_path', v_name;
    END IF;
  END LOOP;

  IF has_function_privilege('anon', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the roster apply is for service_role alone';
  END IF;
  IF has_function_privilege('anon', 'public.partner_vehicles_import(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.partner_vehicles_import(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the vehicle import is for authenticated alone';
  END IF;

  IF has_function_privilege('anon', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the fill helper is reachable by an API role';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.oid = 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)'::regprocedure
       AND p.prosecdef AND 'search_path=pg_catalog, public' = ANY (p.proconfig)
  ) THEN
    RAISE EXCEPTION 'self-check: the fill helper lost SECURITY DEFINER or its search_path';
  END IF;
END $$;

DROP TABLE _fz_before;
