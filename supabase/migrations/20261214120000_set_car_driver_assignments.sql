/*
  A car with two drivers could not be saved (owner report, 14.12.2026).

  ## What was measured

  Staging, a copy of production data, 14.12.2026: `car_driver_assignments` has
  a `role` column, NOT NULL with the default 'hauptfahrer_1', and a constraint
  `unique_car_role UNIQUE (car_id, role)`. Neither is created by any migration
  in this chain (they exist in production's schema dump only). The browser
  inserted `{car_id, driver_id, created_by, company_id}` and never named a role,
  so the second driver of a car took the same default role as the first and the
  insert failed with 23505 on `unique_car_role`. Reproduced inside a rolled-back
  transaction: delete a car's rows, insert two for the same car, SQLSTATE 23505,
  constraint unique_car_role. No row with a NULL or foreign company_id exists and
  no duplicate (car_id, driver_id) pair exists, so the leads about hidden rows
  were not the cause. No car on staging holds two drivers: the feature never
  worked.

  Two more defects sat on the same path. CarModal deleted a car's assignments
  and then inserted, as two requests, so the failed insert left the car with NO
  driver (the first one, too, was gone). And its catch turned any message
  containing 'duplicate key' into "a vehicle with this plate exists".

  ## What this adds

  `public.set_car_driver_assignments(p_car_id, p_driver_ids)` replaces a car's
  drivers in ONE transaction and gives the first driver 'hauptfahrer_1' and the
  second 'hauptfahrer_2' (both values the live CHECK `valid_driver_role` allows).
  It is SECURITY INVOKER on purpose, like `company_role_save`: the policies of
  20260917130000 and 20260923130000 stay the boundary, the function adds
  atomicity, argument validation and a stable reason. It resolves the company
  with get_active_company_id(), asks current_role_permits('cars', true), refuses
  a car or a driver of another company, more than two distinct drivers, and
  answers a unique_violation as a reason instead of raising, so the delete it
  follows is rolled back with it (the exception block is a subtransaction).
  Nothing here names app_private: authenticated holds no USAGE on it.

  Outcomes are return values: {"success": true} or {"success": false,
  "reason": ...} with reason one of not_authorized, invalid_argument,
  too_many_drivers, car_not_found, driver_not_found, assignment_conflict.

  Additive only: a new function. No SCHEMA_EPOCH bump.
*/

CREATE OR REPLACE FUNCTION public.set_car_driver_assignments(
  p_car_id     uuid,
  p_driver_ids uuid[]
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_company uuid := public.get_active_company_id();
  v_ids     uuid[];
BEGIN
  IF v_company IS NULL OR auth.uid() IS NULL
     OR NOT COALESCE(public.current_role_permits('cars', true), false) THEN
    RETURN jsonb_build_object('success', false, 'reason', 'not_authorized');
  END IF;

  IF p_car_id IS NULL OR p_driver_ids IS NULL
     OR array_position(p_driver_ids, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'reason', 'invalid_argument');
  END IF;

  -- The order the caller chose is the order of the roles.
  SELECT COALESCE(array_agg(id ORDER BY first_pos), '{}'::uuid[]) INTO v_ids
    FROM (SELECT id, min(pos) AS first_pos
            FROM unnest(p_driver_ids) WITH ORDINALITY AS u(id, pos)
           GROUP BY id) d;

  IF cardinality(v_ids) > 2 THEN
    RETURN jsonb_build_object('success', false, 'reason', 'too_many_drivers');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.cars WHERE id = p_car_id AND company_id = v_company) THEN
    RETURN jsonb_build_object('success', false, 'reason', 'car_not_found');
  END IF;

  IF (SELECT count(*) FROM public.drivers
       WHERE id = ANY (v_ids) AND company_id = v_company) <> cardinality(v_ids) THEN
    RETURN jsonb_build_object('success', false, 'reason', 'driver_not_found');
  END IF;

  BEGIN
    DELETE FROM public.car_driver_assignments WHERE car_id = p_car_id;

    INSERT INTO public.car_driver_assignments (car_id, driver_id, role, created_by, company_id)
    SELECT p_car_id, d.id,
           CASE d.pos WHEN 1 THEN 'hauptfahrer_1' ELSE 'hauptfahrer_2' END,
           auth.uid(), v_company
      FROM unnest(v_ids) WITH ORDINALITY AS d(id, pos);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('success', false, 'reason', 'assignment_conflict');
  END;

  RETURN jsonb_build_object('success', true);
END $$;

COMMENT ON FUNCTION public.set_car_driver_assignments(uuid, uuid[]) IS
  'Replaces a car''s drivers in one transaction (at most two, roles hauptfahrer_1 and '
  'hauptfahrer_2 in the order given). SECURITY INVOKER: the policies stay the boundary.';

REVOKE ALL ON FUNCTION public.set_car_driver_assignments(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.set_car_driver_assignments(uuid, uuid[]) TO authenticated;

DO $$
BEGIN
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.set_car_driver_assignments(uuid, uuid[])'::regprocedure) THEN
    RAISE EXCEPTION 'set_car_driver_assignments must stay SECURITY INVOKER';
  END IF;
  IF has_function_privilege('anon', 'public.set_car_driver_assignments(uuid, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'set_car_driver_assignments is executable by anon';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.set_car_driver_assignments(uuid, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'set_car_driver_assignments is not executable by authenticated';
  END IF;
END $$;
