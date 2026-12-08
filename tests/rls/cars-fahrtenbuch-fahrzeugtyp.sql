/*
  cars.fahrzeugtyp (migration 20261207120000).

  Runs after the files before it, against the same throwaway database, as
  supabase_admin. Every check raises on failure; a silent run is a pass. One
  transaction, rolled back at the end.

    1. shape      the column is a nullable text; the CHECK names its three terms
    2. check      a blank value and an 81-character value are each refused BY
                  NAME (cars_fahrzeugtyp_check), so a refusal from some other
                  constraint cannot read as a pass; NULL and 80 characters are
                  accepted
    3. writes     a viewer's UPDATE of the column changes nothing (the page gate
                  hides the row, so zero rows and no error), an administrator's
                  changes it, and another company's administrator changes nothing
    4. backfill   three trips of two types give the mode; a tie goes to the
                  newest trip; a car with no trip stays NULL; a car that already
                  has a type is not overwritten; another company's trip of a
                  car with the same id is not counted (the join names the company)
    5. controls   the backfill function reads the key Fahrzeugtyp: a trip under
                  another key gives nothing

  matrix.sql's cars cells are unchanged: the migration adds a column and no
  policy, grant or trigger to cars, so no cell can move.
*/

\set ON_ERROR_STOP on

BEGIN;

\set company_a '''c0000000-0000-4000-8000-00000000000a'''
\set company_b '''c0000000-0000-4000-8000-00000000000b'''
\set admin_a   '''a0000000-0000-4000-8000-000000000001'''
\set viewer_a  '''a0000000-0000-4000-8000-000000000003'''
\set admin_b   '''b0000000-0000-4000-8000-000000000001'''

-- 1. shape
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'cars' AND column_name = 'fahrzeugtyp'
                    AND data_type = 'text' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'fahrzeugtyp 1: cars.fahrzeugtyp is missing or not a nullable text';
  END IF;
END $$;

INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  ('ca000000-0000-4000-8000-0000000000a1', :company_a, 'FT-A 1', :admin_a),
  ('ca000000-0000-4000-8000-0000000000a2', :company_a, 'FT-A 2', :admin_a),
  ('ca000000-0000-4000-8000-0000000000a3', :company_a, 'FT-A 3', :admin_a),
  ('ca000000-0000-4000-8000-0000000000a4', :company_a, 'FT-A 4', :admin_a),
  ('ca000000-0000-4000-8000-0000000000a5', :company_a, 'FT-A 5', :admin_a);

-- 2. the CHECK, refused by name
DO $$
DECLARE v_name text;
BEGIN
  BEGIN
    UPDATE cars SET fahrzeugtyp = '' WHERE id = 'ca000000-0000-4000-8000-0000000000a1';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS v_name = CONSTRAINT_NAME;
  END;
  IF v_name IS DISTINCT FROM 'cars_fahrzeugtyp_check' THEN
    RAISE EXCEPTION 'fahrzeugtyp 2a: an empty value was refused by % rather than the check', coalesce(v_name, 'nothing');
  END IF;

  v_name := NULL;
  BEGIN
    UPDATE cars SET fahrzeugtyp = '   ' WHERE id = 'ca000000-0000-4000-8000-0000000000a1';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS v_name = CONSTRAINT_NAME;
  END;
  IF v_name IS DISTINCT FROM 'cars_fahrzeugtyp_check' THEN
    RAISE EXCEPTION 'fahrzeugtyp 2b: a blank value was refused by % rather than the check', coalesce(v_name, 'nothing');
  END IF;

  v_name := NULL;
  BEGIN
    UPDATE cars SET fahrzeugtyp = repeat('x', 81) WHERE id = 'ca000000-0000-4000-8000-0000000000a1';
  EXCEPTION WHEN check_violation THEN GET STACKED DIAGNOSTICS v_name = CONSTRAINT_NAME;
  END;
  IF v_name IS DISTINCT FROM 'cars_fahrzeugtyp_check' THEN
    RAISE EXCEPTION 'fahrzeugtyp 2c: 81 characters were refused by % rather than the check', coalesce(v_name, 'nothing');
  END IF;

  UPDATE cars SET fahrzeugtyp = repeat('x', 80) WHERE id = 'ca000000-0000-4000-8000-0000000000a1';
  UPDATE cars SET fahrzeugtyp = NULL WHERE id = 'ca000000-0000-4000-8000-0000000000a1';
END $$;

-- 3. writes: the page gate decides, and the column adds no way round it
CREATE FUNCTION _ft_as(p_user text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', p_user, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

CREATE FUNCTION _ft_write(p_user text, p_value text) RETURNS integer LANGUAGE plpgsql AS $$
DECLARE v_rows integer;
BEGIN
  PERFORM _ft_as(p_user);
  UPDATE public.cars SET fahrzeugtyp = p_value WHERE id = 'ca000000-0000-4000-8000-0000000000a2';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RESET ROLE;
  RETURN v_rows;
END $$;

DO $$
DECLARE v_viewer integer; v_other integer; v_admin integer; v_after text;
BEGIN
  v_viewer := _ft_write('a0000000-0000-4000-8000-000000000003', 'Viewer Typ');
  v_other  := _ft_write('b0000000-0000-4000-8000-000000000001', 'Other Typ');
  IF v_viewer <> 0 THEN RAISE EXCEPTION 'fahrzeugtyp 3a: a viewer changed % row(s)', v_viewer; END IF;
  IF v_other  <> 0 THEN RAISE EXCEPTION 'fahrzeugtyp 3b: another company''s administrator changed % row(s)', v_other; END IF;
  SELECT fahrzeugtyp INTO v_after FROM cars WHERE id = 'ca000000-0000-4000-8000-0000000000a2';
  IF v_after IS NOT NULL THEN RAISE EXCEPTION 'fahrzeugtyp 3c: the refused writes left % behind', v_after; END IF;
  v_admin := _ft_write('a0000000-0000-4000-8000-000000000001', 'Toyota Corolla Touring Sports');
  IF v_admin <> 1 THEN RAISE EXCEPTION 'fahrzeugtyp 3d: an administrator changed % row(s), expected 1', v_admin; END IF;
  SELECT fahrzeugtyp INTO v_after FROM cars WHERE id = 'ca000000-0000-4000-8000-0000000000a2';
  IF v_after IS DISTINCT FROM 'Toyota Corolla Touring Sports' THEN RAISE EXCEPTION 'fahrzeugtyp 3e: the write did not land (%)', v_after; END IF;
  UPDATE cars SET fahrzeugtyp = NULL WHERE id = 'ca000000-0000-4000-8000-0000000000a2';
END $$;

-- 4. the backfill
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, row_count)
VALUES ('11110000-0000-4000-8000-0000000000f1', :company_a, 11, 2026, 'fahrzeugtyp-kit.xlsx', :admin_a, 0);

-- car 1: three trips, two types, the mode is the older one
-- car 3: a tie, the newest trip's type wins
-- car 4: already typed, never overwritten
-- car 5: a trip under a different key, and no car 2 trip at all
INSERT INTO fahrtenbuch_trips (company_id, import_id, car_id, trip_date, original_driver_name, assigned_driver_name, raw_data_json) VALUES
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a1', DATE '2026-11-03', 'F', 'F', '{"Fahrzeugtyp": "Alt Typ"}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a1', DATE '2026-11-04', 'F', 'F', '{"Fahrzeugtyp": "Alt Typ"}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a1', DATE '2026-11-20', 'F', 'F', '{"Fahrzeugtyp": "Neu Typ"}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a3', DATE '2026-11-03', 'F', 'F', '{"Fahrzeugtyp": "Erster"}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a3', DATE '2026-11-09', 'F', 'F', '{"Fahrzeugtyp": " Zweiter "}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a4', DATE '2026-11-09', 'F', 'F', '{"Fahrzeugtyp": "Fremd"}'),
  (:company_a, '11110000-0000-4000-8000-0000000000f1', 'ca000000-0000-4000-8000-0000000000a5', DATE '2026-11-09', 'F', 'F', '{"fahrzeugtyp": "Falscher Schluessel", "Beschreibung": "x"}');
UPDATE cars SET fahrzeugtyp = 'Eigener Typ' WHERE id = 'ca000000-0000-4000-8000-0000000000a4';

DO $$
DECLARE
  v_filled integer;
  v_type text;
  v_id text;
BEGIN
  v_filled := app_private.cars_fahrzeugtyp_backfill(NULL);
  IF v_filled <> 2 THEN RAISE EXCEPTION 'fahrzeugtyp 4a: the backfill filled % car(s), expected 2 (the mode car and the tie car)', v_filled; END IF;

  FOR v_id, v_type IN
    SELECT right(id::text, 2), fahrzeugtyp FROM cars WHERE id::text LIKE 'ca000000-0000-4000-8000-0000000000a%' ORDER BY id
  LOOP
    IF v_id = 'a1' AND v_type IS DISTINCT FROM 'Alt Typ' THEN RAISE EXCEPTION 'fahrzeugtyp 4b: three trips of two types gave % instead of the mode', v_type; END IF;
    IF v_id = 'a2' AND v_type IS NOT NULL THEN RAISE EXCEPTION 'fahrzeugtyp 4c: a car with no trip got %', v_type; END IF;
    IF v_id = 'a3' AND v_type IS DISTINCT FROM 'Zweiter' THEN RAISE EXCEPTION 'fahrzeugtyp 4d: a tie gave % instead of the newest trip''s type (trimmed)', v_type; END IF;
    IF v_id = 'a4' AND v_type IS DISTINCT FROM 'Eigener Typ' THEN RAISE EXCEPTION 'fahrzeugtyp 4e: a typed car was overwritten with %', v_type; END IF;
    IF v_id = 'a5' AND v_type IS NOT NULL THEN RAISE EXCEPTION 'fahrzeugtyp 4f: a trip under another key gave %', v_type; END IF;
  END LOOP;

  -- Run twice: nothing left to fill, nothing changes.
  IF app_private.cars_fahrzeugtyp_backfill(NULL) <> 0 THEN RAISE EXCEPTION 'fahrzeugtyp 4g: the backfill is not idempotent'; END IF;
END $$;

-- 4h. A trip of another company naming this car does not count: the join names the company.
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, row_count)
VALUES ('11110000-0000-4000-8000-0000000000f2', :company_b, 11, 2026, 'fahrzeugtyp-kit-b.xlsx', :admin_b, 0);
INSERT INTO fahrtenbuch_trips (company_id, import_id, car_id, trip_date, original_driver_name, assigned_driver_name, raw_data_json)
VALUES (:company_b, '11110000-0000-4000-8000-0000000000f2', 'ca000000-0000-4000-8000-0000000000a2', DATE '2026-11-09', 'F', 'F', '{"Fahrzeugtyp": "Fremde Firma"}');

DO $$
BEGIN
  PERFORM app_private.cars_fahrzeugtyp_backfill(NULL);
  IF (SELECT fahrzeugtyp FROM cars WHERE id = 'ca000000-0000-4000-8000-0000000000a2') IS NOT NULL THEN
    RAISE EXCEPTION 'fahrzeugtyp 4h: another company''s trip typed this company''s car';
  END IF;
  RAISE NOTICE '── cars.fahrzeugtyp: all probes matched ──';
END $$;

ROLLBACK;
