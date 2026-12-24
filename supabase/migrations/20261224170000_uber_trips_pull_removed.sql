-- The scheduled Uber trips pull is cancelled (owner, 24.12.2026).
--
-- The job that claimed a company's days every morning, pulled their trips
-- through Reidey and settled each day in a run ledger is removed from the edge
-- function in the same release. This migration removes its database half:
--   * the run ledger public.uber_trip_pull_runs, with its policy, its two
--     context triggers and its CHECKs;
--   * the claim, the settle and the two backfill functions, which only that
--     job called;
--   * the helpers only they used.
--
-- What stays, on purpose: fahrtenbuch_imports.source, fahrtenbuch_trips
-- .uber_trip_uuid, the two forgery triggers, the pulled-day refusal, the driver
-- fill trigger, and the trip writer public.fahrtenbuch_uber_trips_apply with
-- its validation helpers. A pulled trip that is still stored keeps every guard
-- it had, and nothing calls the writer until the system that replaces the pull
-- decides whether it wants it.
--
-- A drop is not backward compatible: deploy/SCHEMA_EPOCH moves in the same
-- commit. The ledger's rows were exported and removed on production by hand
-- before this ran.

CREATE TEMP TABLE _utr_exclusions_before AS
SELECT e.tbl::text AS tbl, e.col::text AS col, e.reason
  FROM app_private.driver_reference_json_exclusions() e;

-- The driver delete guard searches every json column the list below does not
-- name, and its kit refuses an entry that names no real column. Every other
-- row is restated character for character; the ledger's row is gone.
CREATE OR REPLACE FUNCTION app_private.driver_reference_json_exclusions()
RETURNS TABLE (tbl name, col name, reason text)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN QUERY SELECT * FROM (VALUES
    ('fahrtenbuch_trips'::name, 'raw_data_json'::name,
     'the imported file''s own content; the trip names its drivers in columns, which are searched'),
    ('fahrtenbuch_imports', 'source_columns_json',
     'the file''s header names'),
    ('import_column_mappings', 'field_map',
     'a mapping of header names to fields'),
    ('documents', 'content',
     'authored document text; holds no driver id'),
    ('document_blocks', 'content',
     'authored document text; holds no driver id'),
    ('subscription_plans', 'features_json',
     'the platform''s plan catalogue; no company, no driver'),
    ('partner_note_submissions', 'raw_payload',
     'the partner''s own payload; the submission names our driver in its driver_id column'),
    ('partner_receipt_submissions', 'raw_payload',
     'the partner''s own payload; the submission names our driver in its driver_id column'),
    ('uber_pull_runs', 'placed_drivers',
     'the names and the action taken, never an id (20261126110000)'),
    ('uber_pull_runs', 'held_back',
     'the names of the drivers or earners a daily sync left untouched and why, never an id; a CHECK closes its shape (20261202100000)'),
    ('uber_pull_runs', 'unlinked',
     'the names of the earners a daily sync could not attribute to a driver and why, never an id; a CHECK closes its shape (20261130110000)'),
    ('vehicle_day_plans', 'summary',
     'a closed object of fourteen numeric keys (20261022140000); it cannot name a driver'),
    ('historical_reconciliation_results', 'rows_json',
     'no company column and large; the row owns its driver in driver_id, which is a foreign key'),
    ('historical_reconciliation_results', 'corrections_json',
     'as rows_json'),
    ('historical_reconciliation_results', 'totals_json',
     'as rows_json')
  ) AS v(tbl, col, reason);
END;
$$;

REVOKE ALL ON FUNCTION app_private.driver_reference_json_exclusions() FROM PUBLIC, anon, authenticated, service_role;

-- Dropped by name, every overload: a signature restated by hand here could
-- miss one a later migration changed.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE (n.nspname = 'public' AND p.proname IN (
              'uber_trip_pull_claim', 'uber_trip_pull_settle',
              'uber_trip_backfill_days', 'uber_trip_backfill_claim'))
        OR (n.nspname = 'app_private' AND p.proname IN (
              'uber_trip_backfill_floor', 'uber_trip_backfill_morning_limit',
              'uber_trip_backfill_span', 'uber_trip_open_run_stale_after'))
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END $$;

-- No CASCADE: a foreign key or a view this migration does not know about must
-- stop the release, not disappear with the table.
DROP TABLE public.uber_trip_pull_runs;

-- Only the ledger's held_back CHECK called it, so it goes after the table.
DROP FUNCTION app_private.uber_trip_held_back_ok(jsonb);

DO $$
DECLARE
  v_left text;
  v_diff text;
BEGIN
  -- 1. Nothing of the ledger is left.
  IF to_regclass('public.uber_trip_pull_runs') IS NOT NULL THEN
    RAISE EXCEPTION 'self-check: the run ledger still exists';
  END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_left
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('public', 'app_private')
     AND (p.proname LIKE 'uber\_trip\_pull\_%' OR p.proname LIKE 'uber\_trip\_backfill\_%'
          OR p.proname IN ('uber_trip_held_back_ok', 'uber_trip_open_run_stale_after'));
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'self-check: a ledger function is left: %', v_left;
  END IF;

  -- 2. No function that stays still names what was dropped.
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_left
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('public', 'app_private')
     AND p.prokind = 'f'
     AND (p.prosrc LIKE '%uber_trip_pull_runs%' OR p.prosrc LIKE '%uber_trip_pull_claim%'
          OR p.prosrc LIKE '%uber_trip_pull_settle%' OR p.prosrc LIKE '%uber_trip_backfill_%'
          OR p.prosrc LIKE '%uber_trip_held_back_ok%' OR p.prosrc LIKE '%uber_trip_open_run_stale_after%');
  IF v_left IS NOT NULL THEN
    RAISE EXCEPTION 'self-check: a function still names a dropped object: %', v_left;
  END IF;

  -- 3. The exclusion list lost exactly the ledger's row and changed no other.
  SELECT string_agg(d.tbl || '.' || d.col, ', ') INTO v_diff
    FROM (
      (SELECT b.tbl, b.col, b.reason FROM _utr_exclusions_before b
        WHERE NOT (b.tbl = 'uber_trip_pull_runs' AND b.col = 'held_back')
       EXCEPT
       SELECT e.tbl::text, e.col::text, e.reason FROM app_private.driver_reference_json_exclusions() e)
      UNION ALL
      (SELECT e.tbl::text, e.col::text, e.reason FROM app_private.driver_reference_json_exclusions() e
       EXCEPT
       SELECT b.tbl, b.col, b.reason FROM _utr_exclusions_before b
        WHERE NOT (b.tbl = 'uber_trip_pull_runs' AND b.col = 'held_back'))
    ) d;
  IF v_diff IS NOT NULL THEN
    RAISE EXCEPTION 'self-check: the json exclusion list changed beyond the ledger row: %', v_diff;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM _utr_exclusions_before b
                  WHERE b.tbl = 'uber_trip_pull_runs' AND b.col = 'held_back') THEN
    RAISE EXCEPTION 'self-check: the ledger row was not in the list this migration started from';
  END IF;
  IF has_function_privilege('anon', 'app_private.driver_reference_json_exclusions()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.driver_reference_json_exclusions()', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.driver_reference_json_exclusions()', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the exclusion list is reachable by an API role';
  END IF;

  -- 4. What stays is still there: the writer for service_role alone, and the
  --    three guards on a stored pulled trip.
  IF to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid,date,date,date[],jsonb)') IS NULL THEN
    RAISE EXCEPTION 'self-check: the trip writer is gone';
  END IF;
  IF has_function_privilege('anon', 'public.fahrtenbuch_uber_trips_apply(uuid,date,date,date[],jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fahrtenbuch_uber_trips_apply(uuid,date,date,date[],jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: the trip writer is reachable by a client';
  END IF;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE NOT t.tgisinternal
         AND t.tgname IN ('fahrtenbuch_imports_a_refuse_pull_forgery',
                          'fahrtenbuch_trips_a_refuse_pull_forgery',
                          'fahrtenbuch_trips_b_refuse_pulled_day')) <> 3 THEN
    RAISE EXCEPTION 'self-check: a guard on stored pulled trips is gone';
  END IF;
END $$;

DROP TABLE _utr_exclusions_before;
