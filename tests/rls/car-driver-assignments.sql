/*
  set_car_driver_assignments (migration 20261214120000).

  The bug: a car with two drivers could not be saved. The browser never named
  car_driver_assignments.role, whose default is 'hauptfahrer_1' under
  UNIQUE (car_id, role), so the second driver failed with 23505 on
  unique_car_role, after the delete had already emptied the car.

    1. control   the old browser shape (no role, two rows) is refused by NAME,
                 unique_car_role, so the rest is measured against the real defect
    2. replace   an administrator sets two drivers: both rows, roles in the
                 order given; then one driver: one row; then none: none
    3. refusals  three drivers, an unknown driver, a car of another company, a
                 NULL list and a viewer are each refused with their reason and
                 leave the car's drivers exactly as they were
    4. dedupe    the same driver twice is one assignment
    5. conflict  a row the caller's policies hide (company_id NULL) makes the
                 insert collide; the answer is assignment_conflict and the delete
                 is rolled back with it
    6. grants    anon cannot execute it; it is SECURITY INVOKER

  One transaction, rolled back. Synthetic ids only.
*/

\set ON_ERROR_STOP on

BEGIN;

\set company_a '''c0000000-0000-4000-8000-00000000000a'''
\set company_b '''c0000000-0000-4000-8000-00000000000b'''
\set admin_a   '''a0000000-0000-4000-8000-000000000001'''

INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  ('ca000000-0000-4000-8000-0000000000d1', :company_a, 'CD-A 1', :admin_a),
  ('ca000000-0000-4000-8000-0000000000d2', :company_b, 'CD-B 1', :admin_a);

INSERT INTO drivers (id, company_id, name, status) VALUES
  ('d1000000-0000-4000-8000-0000000000a1', :company_a, 'Kit Fahrer Eins', 'active'),
  ('d1000000-0000-4000-8000-0000000000a2', :company_a, 'Kit Fahrer Zwei', 'active'),
  ('d1000000-0000-4000-8000-0000000000a3', :company_a, 'Kit Fahrer Drei', 'active'),
  ('d1000000-0000-4000-8000-0000000000b1', :company_b, 'Kit Fahrer Fremd', 'active');

CREATE FUNCTION _cd_as(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', p_user, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

-- The answer of the RPC as one principal, then back to the owner.
CREATE FUNCTION _cd_set(p_user text, p_car uuid, p_drivers uuid[]) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v jsonb;
BEGIN
  PERFORM _cd_as(p_user);
  v := public.set_car_driver_assignments(p_car, p_drivers);
  RESET ROLE;
  RETURN v;
END $$;

-- "driver:role,driver:role" in role order, for comparing a car's rows.
CREATE FUNCTION _cd_rows(p_car uuid) RETURNS text LANGUAGE sql AS $$
  SELECT COALESCE(string_agg(right(driver_id::text, 2) || ':' || role, ',' ORDER BY role), '')
    FROM car_driver_assignments WHERE car_id = p_car
$$;

-- 1. control: the defect, by name
DO $$
DECLARE v_name text;
BEGIN
  BEGIN
    INSERT INTO car_driver_assignments (car_id, driver_id, created_by, company_id) VALUES
      ('ca000000-0000-4000-8000-0000000000d1', 'd1000000-0000-4000-8000-0000000000a1', 'a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a'),
      ('ca000000-0000-4000-8000-0000000000d1', 'd1000000-0000-4000-8000-0000000000a2', 'a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a');
  EXCEPTION WHEN unique_violation THEN GET STACKED DIAGNOSTICS v_name = CONSTRAINT_NAME;
  END;
  IF v_name IS DISTINCT FROM 'unique_car_role' THEN
    RAISE EXCEPTION 'cardrivers 1: two rows without a role were refused by % rather than unique_car_role', coalesce(v_name, 'nothing');
  END IF;
END $$;

-- 2. replace
DO $$
DECLARE v jsonb; v_rows text;
  c uuid := 'ca000000-0000-4000-8000-0000000000d1';
  a1 uuid := 'd1000000-0000-4000-8000-0000000000a1';
  a2 uuid := 'd1000000-0000-4000-8000-0000000000a2';
BEGIN
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a2]);
  IF v IS DISTINCT FROM '{"success": true}'::jsonb THEN RAISE EXCEPTION 'cardrivers 2a: %', v; END IF;
  v_rows := _cd_rows(c);
  IF v_rows IS DISTINCT FROM 'a1:hauptfahrer_1,a2:hauptfahrer_2' THEN RAISE EXCEPTION 'cardrivers 2b: rows were %', v_rows; END IF;

  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a2]);
  v_rows := _cd_rows(c);
  IF (v->>'success') <> 'true' OR v_rows IS DISTINCT FROM 'a2:hauptfahrer_1' THEN RAISE EXCEPTION 'cardrivers 2c: % rows %', v, v_rows; END IF;

  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a2]);
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, '{}');
  IF (v->>'success') <> 'true' OR _cd_rows(c) <> '' THEN RAISE EXCEPTION 'cardrivers 2d: % rows %', v, _cd_rows(c); END IF;
END $$;

-- 3. refusals leave the car as it was
DO $$
DECLARE v jsonb; c uuid := 'ca000000-0000-4000-8000-0000000000d1';
  a1 uuid := 'd1000000-0000-4000-8000-0000000000a1';
  a2 uuid := 'd1000000-0000-4000-8000-0000000000a2';
  a3 uuid := 'd1000000-0000-4000-8000-0000000000a3';
  b1 uuid := 'd1000000-0000-4000-8000-0000000000b1';
  v_before text;
BEGIN
  PERFORM _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a2]);
  v_before := _cd_rows(c);

  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a2, a3]);
  IF v->>'reason' IS DISTINCT FROM 'too_many_drivers' THEN RAISE EXCEPTION 'cardrivers 3a: %', v; END IF;
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, b1]);
  IF v->>'reason' IS DISTINCT FROM 'driver_not_found' THEN RAISE EXCEPTION 'cardrivers 3b: %', v; END IF;
  v := _cd_set('b0000000-0000-4000-8000-000000000001', c, ARRAY[b1]);
  IF v->>'reason' IS DISTINCT FROM 'car_not_found' THEN RAISE EXCEPTION 'cardrivers 3c: %', v; END IF;
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, NULL);
  IF v->>'reason' IS DISTINCT FROM 'invalid_argument' THEN RAISE EXCEPTION 'cardrivers 3d: %', v; END IF;
  v := _cd_set('a0000000-0000-4000-8000-000000000003', c, ARRAY[a1]);
  IF v->>'reason' IS DISTINCT FROM 'not_authorized' THEN RAISE EXCEPTION 'cardrivers 3e: a viewer got %', v; END IF;
  v := _cd_set('a0000000-0000-4000-8000-000000000001', 'ca000000-0000-4000-8000-0000000000d2', ARRAY[a1]);
  IF v->>'reason' IS DISTINCT FROM 'car_not_found' THEN RAISE EXCEPTION 'cardrivers 3f: another company''s car: %', v; END IF;

  IF _cd_rows(c) IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'cardrivers 3g: a refusal changed the car: % -> %', v_before, _cd_rows(c);
  END IF;
END $$;

-- 4. the same driver twice is one assignment
DO $$
DECLARE v jsonb; c uuid := 'ca000000-0000-4000-8000-0000000000d1';
  a1 uuid := 'd1000000-0000-4000-8000-0000000000a1';
BEGIN
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a1]);
  IF (v->>'success') <> 'true' OR _cd_rows(c) <> 'a1:hauptfahrer_1' THEN RAISE EXCEPTION 'cardrivers 4: % rows %', v, _cd_rows(c); END IF;
END $$;

-- 5. a row the policies hide makes the insert collide: reason, and the delete is undone
DO $$
DECLARE v jsonb; c uuid := 'ca000000-0000-4000-8000-0000000000d1';
  a1 uuid := 'd1000000-0000-4000-8000-0000000000a1';
  a2 uuid := 'd1000000-0000-4000-8000-0000000000a2';
  v_before text;
BEGIN
  DELETE FROM car_driver_assignments WHERE car_id = c;
  INSERT INTO car_driver_assignments (car_id, driver_id, role, created_by, company_id)
    VALUES (c, a2, 'hauptfahrer_2', 'a0000000-0000-4000-8000-000000000001', NULL),
           (c, a1, 'hauptfahrer_1', 'a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a');
  v_before := _cd_rows(c);
  v := _cd_set('a0000000-0000-4000-8000-000000000001', c, ARRAY[a1, a2]);
  IF v->>'reason' IS DISTINCT FROM 'assignment_conflict' THEN RAISE EXCEPTION 'cardrivers 5a: %', v; END IF;
  IF _cd_rows(c) IS DISTINCT FROM v_before THEN
    RAISE EXCEPTION 'cardrivers 5b: the failed replace changed the car: % -> %', v_before, _cd_rows(c);
  END IF;
END $$;

-- 6. grants and shape
DO $$
BEGIN
  IF has_function_privilege('anon', 'public.set_car_driver_assignments(uuid, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'cardrivers 6a: anon can execute it';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'public.set_car_driver_assignments(uuid, uuid[])'::regprocedure) THEN
    RAISE EXCEPTION 'cardrivers 6b: it must be SECURITY INVOKER';
  END IF;
END $$;

ROLLBACK;
