-- Link the driver on an Uber-pulled Fahrtenbuch trip.
--
-- Slice 1 of the trips pull (20261209100000) writes original_driver_id = NULL on
-- every pulled trip: it links no driver by uber_driver_uuid, only the Uber name
-- in original_driver_name. public.note_trip_proposals matches a driver note to a
-- trip BY original_driver_id, so the "Fahrten laut Notiz" / protected-trip dialog
-- found nothing for a pulled month, even though original_driver_name holds the
-- driver's name literally. An uploaded trip has original_driver_id filled at
-- import (the parser's matchDriverName), so only the pull path was blind.
--
-- The durable fix, in three parts, with one shared match rule:
--
--   A. A BEFORE INSERT trigger fills original_driver_id (and assigned_driver_id,
--      when the pull left it NULL) on a pulled trip from the company's own
--      drivers, by an EXACT single normalised-name match. That mirrors the
--      upload's rule minus its substring fallback: an unattended nightly job
--      must never guess a driver. So every FUTURE pulled trip is linked at
--      insert and the problem cannot recur.
--
--   B. The immutability trigger becomes fill-once for original_driver_id and
--      original_driver_name: a NULL -> value transition is allowed; value ->
--      value and value -> NULL stay refused. The statutory guarantee holds (an
--      attributed driver is frozen forever); this only lets a previously-unknown
--      driver be filled in once.
--
--   C. A one-time, re-runnable backfill of the existing pulled trips, skipping
--      any protected trip (its driver is the owner's hand-curated choice and the
--      assigned columns are frozen for it).
--
-- The one match rule lives in app_private.fahrtenbuch_match_driver and is used by
-- both A and C, so the pull path and the backfill can never drift. It is the SQL
-- twin of the parser's `normalise` (lowercase, keep [a-z0-9] only): an exact
-- single match, NULL for none, ambiguous or an empty name.

SET search_path = pg_catalog, public;

-- ─── The shared match rule ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.fahrtenbuch_match_driver(p_company_id uuid, p_name text)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  WITH k AS (
    SELECT regexp_replace(lower(coalesce(p_name, '')), '[^a-z0-9]', '', 'g') AS key
  ),
  m AS (
    SELECT d.id
    FROM public.drivers d, k
    WHERE k.key <> ''
      AND d.company_id = p_company_id
      AND regexp_replace(lower(d.name), '[^a-z0-9]', '', 'g') = k.key
  )
  -- Exactly one driver matches, else NULL. HAVING with no GROUP BY makes the
  -- whole set one group, so count <> 1 returns no row and the function is NULL.
  SELECT (array_agg(id))[1] FROM m HAVING count(*) = 1;
$$;

REVOKE ALL ON FUNCTION app_private.fahrtenbuch_match_driver(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── A. fill the driver at insert, for the pull writer only ──────────────────

-- SECURITY DEFINER, owned by supabase_admin, so the body may name app_private.
-- The assertions.sql catalogue rule forbids a SECURITY INVOKER function an API
-- role can reach from naming a schema that role cannot use (the PR #117 class):
-- an INVOKER trigger here would be refused 42501 the moment an authenticated
-- caller inserted a trip, and the kit refuses the pattern even behind a
-- current_user guard. A definer sidesteps it and keeps the one shared match
-- rule (no inlined duplicate that could drift from the backfill's).
--
-- This cannot be abused by an API role: the WHEN clause fires only for a pulled,
-- unlinked trip (uber_trip_uuid set, original_driver_id NULL), and
-- fahrtenbuch_trips_refuse_pull_forgery refuses any API role inserting such a
-- row. The only writer that reaches it is fahrtenbuch_uber_trips_apply (itself a
-- SECURITY DEFINER function owned by supabase_admin). The body reads only the
-- row's own company and name and writes only NEW; it is a BEFORE INSERT trigger
-- with no other side effect.
CREATE OR REPLACE FUNCTION public.fahrtenbuch_trips_fill_pull_driver()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_drv uuid;
BEGIN
  v_drv := app_private.fahrtenbuch_match_driver(NEW.company_id, NEW.original_driver_name);
  IF v_drv IS NOT NULL THEN
    NEW.original_driver_id := v_drv;
    IF NEW.assigned_driver_id IS NULL THEN
      NEW.assigned_driver_id := v_drv;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- A trigger function cannot be called directly, but revoke anyway to match the
-- SECURITY DEFINER discipline.
REVOKE ALL ON FUNCTION public.fahrtenbuch_trips_fill_pull_driver()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS tg_fahrtenbuch_trips_fill_pull_driver ON public.fahrtenbuch_trips;
CREATE TRIGGER tg_fahrtenbuch_trips_fill_pull_driver
  BEFORE INSERT ON public.fahrtenbuch_trips
  FOR EACH ROW
  WHEN (NEW.uber_trip_uuid IS NOT NULL AND NEW.original_driver_id IS NULL)
  EXECUTE FUNCTION public.fahrtenbuch_trips_fill_pull_driver();

-- ─── B. the immutability trigger becomes fill-once for the driver ────────────

-- 20261209100000's body character for character, except the two original_driver_*
-- terms: a change is refused only when the column already held a value. So a
-- NULL -> value fill is allowed once; value -> value and value -> NULL stay
-- refused, as does every other column. A self-check below proves it.
CREATE OR REPLACE FUNCTION public.protect_fahrtenbuch_immutable_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF (
    OLD.trip_date            IS DISTINCT FROM NEW.trip_date            OR
    OLD.start_time           IS DISTINCT FROM NEW.start_time           OR
    OLD.end_time             IS DISTINCT FROM NEW.end_time             OR
    OLD.duration_minutes     IS DISTINCT FROM NEW.duration_minutes     OR
    OLD.car_id               IS DISTINCT FROM NEW.car_id               OR
    OLD.car_identifier       IS DISTINCT FROM NEW.car_identifier       OR
    OLD.route_start          IS DISTINCT FROM NEW.route_start          OR
    OLD.route_end            IS DISTINCT FROM NEW.route_end            OR
    OLD.description          IS DISTINCT FROM NEW.description          OR
    OLD.price_amount         IS DISTINCT FROM NEW.price_amount         OR
    OLD.cash_amount          IS DISTINCT FROM NEW.cash_amount          OR
    OLD.online_amount        IS DISTINCT FROM NEW.online_amount        OR
    OLD.tip_amount           IS DISTINCT FROM NEW.tip_amount           OR
    OLD.action_amount        IS DISTINCT FROM NEW.action_amount        OR
    OLD.raw_data_json        IS DISTINCT FROM NEW.raw_data_json        OR
    (OLD.original_driver_id   IS NOT NULL AND OLD.original_driver_id   IS DISTINCT FROM NEW.original_driver_id)   OR
    (OLD.original_driver_name IS NOT NULL AND OLD.original_driver_name IS DISTINCT FROM NEW.original_driver_name) OR
    OLD.import_id            IS DISTINCT FROM NEW.import_id            OR
    OLD.company_id           IS DISTINCT FROM NEW.company_id           OR
    OLD.source_status        IS DISTINCT FROM NEW.source_status        OR
    OLD.is_canceled          IS DISTINCT FROM NEW.is_canceled          OR
    OLD.start_at             IS DISTINCT FROM NEW.start_at             OR
    OLD.end_at               IS DISTINCT FROM NEW.end_at               OR
    OLD.time_zone            IS DISTINCT FROM NEW.time_zone            OR
    OLD.time_source          IS DISTINCT FROM NEW.time_source          OR
    OLD.trip_status          IS DISTINCT FROM NEW.trip_status          OR
    OLD.needs_review         IS DISTINCT FROM NEW.needs_review         OR
    OLD.review_reasons       IS DISTINCT FROM NEW.review_reasons       OR
    OLD.currency             IS DISTINCT FROM NEW.currency             OR
    OLD.currency_source      IS DISTINCT FROM NEW.currency_source      OR
    OLD.source_row_key       IS DISTINCT FROM NEW.source_row_key       OR
    OLD.source_row_key_basis IS DISTINCT FROM NEW.source_row_key_basis OR
    OLD.declined_fee_cents   IS DISTINCT FROM NEW.declined_fee_cents   OR
    OLD.order_transmitted_at IS DISTINCT FROM NEW.order_transmitted_at OR
    OLD.uber_trip_uuid       IS DISTINCT FROM NEW.uber_trip_uuid
  ) THEN
    RAISE EXCEPTION
      'fahrtenbuch_trips: immutable fields cannot be modified after insert.';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ─── C. one-time, re-runnable backfill of the existing pulled trips ──────────

-- Fills original_driver_id (and assigned_driver_id, when NULL) on every pulled
-- trip the match rule resolves, skipping a protected trip (its driver is the
-- owner's choice and its assigned columns are frozen). Re-runnable: it only
-- touches rows whose original_driver_id is still NULL, so a driver created later
-- heals its own earlier pulled trips on the next call. Returns the count linked.
CREATE OR REPLACE FUNCTION app_private.fahrtenbuch_backfill_pull_driver(p_company_id uuid DEFAULT NULL)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count bigint := 0;
BEGIN
  WITH cand AS (
    SELECT t.id,
           t.assigned_driver_id,
           app_private.fahrtenbuch_match_driver(t.company_id, t.original_driver_name) AS drv
    FROM public.fahrtenbuch_trips t
    WHERE t.uber_trip_uuid IS NOT NULL
      AND t.original_driver_id IS NULL
      AND (p_company_id IS NULL OR t.company_id = p_company_id)
      AND NOT app_private.trip_is_protected(t.id)
  ),
  upd AS (
    UPDATE public.fahrtenbuch_trips t
       SET original_driver_id = cand.drv,
           assigned_driver_id = CASE WHEN cand.assigned_driver_id IS NULL
                                     THEN cand.drv ELSE cand.assigned_driver_id END
      FROM cand
     WHERE t.id = cand.id AND cand.drv IS NOT NULL
    RETURNING 1
  )
  SELECT count(*) INTO v_count FROM upd;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION app_private.fahrtenbuch_backfill_pull_driver(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  v_n bigint;
BEGIN
  v_n := app_private.fahrtenbuch_backfill_pull_driver(NULL);
  RAISE NOTICE 'uber_pull_link_driver: % existing pulled trips linked to a driver', v_n;
END $$;

-- ─── Self-checks (catalogue + body shape; behaviour is in tests/rls) ─────────

DO $$
DECLARE
  v_def text := pg_get_functiondef('public.protect_fahrtenbuch_immutable_fields()'::regprocedure);
BEGIN
  -- A. the fill trigger exists, BEFORE INSERT, and is SECURITY DEFINER (so its
  -- body may name app_private without tripping assertions.sql's catalogue rule).
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger g
     WHERE g.tgrelid = 'public.fahrtenbuch_trips'::regclass
       AND g.tgname = 'tg_fahrtenbuch_trips_fill_pull_driver'
       AND (g.tgtype & 2) = 2            -- BEFORE
       AND (g.tgtype & 4) = 4            -- INSERT
       AND NOT g.tgisinternal
  ) THEN
    RAISE EXCEPTION 'self-check: the fill trigger is missing or not BEFORE INSERT';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.fahrtenbuch_trips_fill_pull_driver()'::regprocedure) THEN
    RAISE EXCEPTION 'self-check: the fill trigger function must be SECURITY DEFINER';
  END IF;

  -- B. the driver is fill-once; every other column is still refused on any change.
  IF v_def NOT LIKE '%OLD.original_driver_id   IS NOT NULL AND OLD.original_driver_id   IS DISTINCT FROM NEW.original_driver_id%' THEN
    RAISE EXCEPTION 'self-check: original_driver_id is not fill-once';
  END IF;
  IF v_def NOT LIKE '%OLD.original_driver_name IS NOT NULL AND OLD.original_driver_name IS DISTINCT FROM NEW.original_driver_name%' THEN
    RAISE EXCEPTION 'self-check: original_driver_name is not fill-once';
  END IF;
  IF v_def NOT LIKE '%OLD.trip_date            IS DISTINCT FROM NEW.trip_date%'
     OR v_def NOT LIKE '%OLD.uber_trip_uuid       IS DISTINCT FROM NEW.uber_trip_uuid%'
     OR v_def NOT LIKE '%OLD.source_row_key       IS DISTINCT FROM NEW.source_row_key%' THEN
    RAISE EXCEPTION 'self-check: a non-driver column lost its unconditional immutability';
  END IF;

  -- The match rule and the backfill are not reachable by an API role.
  IF has_function_privilege('anon', 'app_private.fahrtenbuch_match_driver(uuid, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.fahrtenbuch_match_driver(uuid, text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.fahrtenbuch_match_driver(uuid, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'app_private.fahrtenbuch_backfill_pull_driver(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.fahrtenbuch_backfill_pull_driver(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.fahrtenbuch_backfill_pull_driver(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: an app_private helper is reachable by an API role';
  END IF;
END $$;
