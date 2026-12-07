-- ════════════════════════════════════════════════════════════════════════════
--  cars.fahrzeugtyp: the vehicle type a car's rides carry in the Fahrzeugtyp column
-- ════════════════════════════════════════════════════════════════════════════
--
--  The simulator wrote the word Mietwagen into the Fahrzeugtyp column of every
--  ride it drew. A real Uber file carries the model ("Toyota Corolla Touring
--  Sports"), so the simulated report differed from it in a column the receiver
--  reads. The type belongs to the car, so it is stored on the car.
--
--  What this adds
--    1. cars.fahrzeugtyp text NULL, with a CHECK: not blank, at most 80 characters.
--    2. app_private.fahrzeugtyp_mode(text[]): the most frequent value of a list
--       given newest first; a tie goes to the value met first, the newest.
--    3. app_private.cars_fahrzeugtyp_backfill(uuid[]): fills the cars with no
--       type from the company's own imported trips, from the key Fahrzeugtyp of
--       raw_data_json (the importer stores each file row under its header name;
--       FAHRTENBUCH_ORIGINAL_COLUMNS spells it Fahrzeugtyp). Run once below for
--       every car. A car with no trip, or only blank or over-long values, stays NULL.
--
--  What it does not touch
--    - The driver delete guard: the column is text, not json and not a column
--      named like driver, so app_private.driver_references() does not read it.
--    - Policies, grants and the cars matrix cells: cars keeps its four policies
--      and its page gate, and a new column on the table changes none of them.
--    - A value is never invented: no trip, no type.
--
--  Comment rule of this repository: PostgreSQL block comments nest, so this file
--  uses line comments only.

ALTER TABLE public.cars ADD COLUMN IF NOT EXISTS fahrzeugtyp text NULL;

ALTER TABLE public.cars DROP CONSTRAINT IF EXISTS cars_fahrzeugtyp_check;
ALTER TABLE public.cars ADD CONSTRAINT cars_fahrzeugtyp_check
  CHECK (fahrzeugtyp IS NULL OR (btrim(fahrzeugtyp) <> '' AND length(fahrzeugtyp) <= 80));

-- The mode of a list ordered newest first. NULL for an empty list.
CREATE OR REPLACE FUNCTION app_private.fahrzeugtyp_mode(p_types text[]) RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT t.v
    FROM unnest(p_types) WITH ORDINALITY AS t(v, pos)
   GROUP BY t.v
   ORDER BY count(*) DESC, min(t.pos) ASC
   LIMIT 1
$$;

-- Fills cars.fahrzeugtyp where it is NULL. p_car_ids NULL means every car.
-- Returns how many cars it filled. Only the company's own trips of that car count.
CREATE OR REPLACE FUNCTION app_private.cars_fahrzeugtyp_backfill(p_car_ids uuid[] DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_filled integer;
BEGIN
  WITH seen AS (
    SELECT t.car_id,
           array_agg(btrim(t.raw_data_json ->> 'Fahrzeugtyp') ORDER BY t.trip_date DESC, t.created_at DESC, t.id DESC) AS types
      FROM public.fahrtenbuch_trips t
      JOIN public.cars c ON c.id = t.car_id AND c.company_id = t.company_id
     WHERE c.fahrzeugtyp IS NULL
       AND (p_car_ids IS NULL OR c.id = ANY (p_car_ids))
       AND btrim(coalesce(t.raw_data_json ->> 'Fahrzeugtyp', '')) <> ''
       AND length(btrim(t.raw_data_json ->> 'Fahrzeugtyp')) <= 80
     GROUP BY t.car_id
  ), picked AS (
    SELECT car_id, app_private.fahrzeugtyp_mode(types) AS fahrzeugtyp FROM seen
  ), done AS (
    UPDATE public.cars c SET fahrzeugtyp = p.fahrzeugtyp
      FROM picked p
     WHERE c.id = p.car_id AND p.fahrzeugtyp IS NOT NULL
    RETURNING c.id
  )
  SELECT count(*) INTO v_filled FROM done;
  RETURN v_filled;
END;
$$;

REVOKE ALL ON FUNCTION app_private.fahrzeugtyp_mode(text[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.cars_fahrzeugtyp_backfill(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- The one backfill.
SELECT app_private.cars_fahrzeugtyp_backfill(NULL);

-- Self-check. The fixture-free half: the column, its CHECK as the catalogue states it,
-- the mode rule, and the grants. The backfill itself (a car with no trip stays NULL,
-- three trips of two types take the mode) is exercised against seeded trips in
-- tests/rls/cars-fahrtenbuch-fahrzeugtyp.sql, because a migration has no company to
-- build trips for and must leave nothing behind.
DO $$
DECLARE
  v_def text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'cars'
                    AND column_name = 'fahrzeugtyp' AND data_type = 'text' AND is_nullable = 'YES') THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: public.cars.fahrzeugtyp is not a nullable text column';
  END IF;

  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.cars'::regclass AND conname = 'cars_fahrzeugtyp_check';
  IF v_def IS NULL OR v_def NOT LIKE '%IS NULL%' OR v_def NOT LIKE '%btrim%' OR v_def NOT LIKE '%<= 80%' THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: the CHECK is missing or has lost a term (%)', v_def;
  END IF;

  IF app_private.fahrzeugtyp_mode(ARRAY['B', 'A', 'A']) IS DISTINCT FROM 'A' THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: the mode of B, A, A is not A';
  END IF;
  IF app_private.fahrzeugtyp_mode(ARRAY['B', 'A']) IS DISTINCT FROM 'B' THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: a tie did not go to the newest (first) value';
  END IF;
  IF app_private.fahrzeugtyp_mode(ARRAY[]::text[]) IS NOT NULL THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: the mode of nothing is not NULL';
  END IF;

  IF has_function_privilege('anon', 'app_private.cars_fahrzeugtyp_backfill(uuid[])', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.cars_fahrzeugtyp_backfill(uuid[])', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.cars_fahrzeugtyp_backfill(uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'cars_fahrzeugtyp self-check: an API role can execute the backfill';
  END IF;
END $$;
