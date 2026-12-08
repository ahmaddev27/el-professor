-- Uber trips pull through Reidey, the SQL half (owner brief of 08.12.2026).
--
-- What this is for
--   The nightly earnings pull gives El-Professor Uber's money per driver and
--   day. This migration lets the same morning pull Uber's TRIPS (the rows a
--   Fahrtenbuch upload would carry) through Reidey and write them as a
--   Fahrtenbuch import of their own, one per company and month. Nothing here
--   calls Reidey: the edge job `uber_trips` in notify-expiries claims a day,
--   asks Reidey, and hands the answer to the writer below.
--
-- Decisions (the brief's notes, binding)
--   D1  A trip's day is the first ten characters of dispatched_at (Berlin
--       wall text: when the order was transmitted to the driver), or of
--       ordered_at when dispatched_at is null (a ride cancelled before it was
--       dispatched). Neither the status nor started_at decides. It is the day
--       an uploaded file labels "Datum der Fahrt": measured on staging
--       09.12.2026 over 14 286 uploaded trips, the rule reproduces the label
--       for 99.8 % of them, where the start's day missed 5.2 % of the rides
--       starting 00:00 to 03:59 and the order's day missed every pre-reserved
--       ride. Reidey selects a day's trips by the same rule. It is written
--       ONCE, in app_private.uber_trip_day(), and the validation, trip_date
--       and the day keys of the writer all call it. A trip with neither time
--       is malformed (22023).
--       The validation is one rule with two readers: uber_trip_valid() here
--       and tripProblem() in _shared/uber-trips-core.ts refuse the same
--       bodies, and tests/rls/uber-trips-pull.sql holds the fixture list both
--       run (uuid in any case, stored lower; wall times with explicit ranges,
--       never the timestamp cast; distance and cents by value).
--   D2  An empty raw cell is JSON null, never an empty string. Trinkgeld,
--       Geplante Abholzeit and Vorreservierte Fahrt are null, never 0.
--   D3  The raw words are the importer's own: Fahrtstatus Abgeschlossen for a
--       completed trip and Storniert for both cancel codes, Zahlungsart
--       Bargeld for cash and Uber App for every other method. The raw codes
--       stay under the uber_* keys. Times are Reidey's wall text as it is.
--   D4  The writer fills order_transmitted_at through
--       app_private.fahrtenbuch_order_instant(raw), and runs the note autolink
--       for each pull import it wrote into, inside a subtransaction, so a
--       failure never fails the write. CONSEQUENCE for the geschuetzten
--       Fahrten: slice 1 writes no driver id (original_driver_id stays NULL,
--       the name is only text), and the autolink matches a note to a trip by
--       the trip's original_driver_id, so it finds nothing yet. The call is
--       there so the link starts working the day the driver is linked.
--   D5  API roles cannot forge a pull: an import with source other than
--       upload, a trip carrying uber_trip_uuid, and any trip inserted into a
--       pull import are refused by triggers keyed on current_user (the U3
--       pattern of 20261201130000), and source never changes.
--   D6  A day settled partner_not_ready or partner_unavailable is claimed
--       again by a later tick of the same morning; every other outcome is
--       final for that morning.
--
-- Backward compatibility
--   Every change is new, nullable or defaulted, so the release before this one
--   keeps working against the migrated database and SCHEMA_EPOCH does not
--   move. The one relaxed constraint is imported_by, which stays required for
--   every upload.
--
-- What is NOT mirrored from the upload path
--   The car is matched by plate_key equality and taken only when exactly one
--   car of the company has that key; the modal also accepts a substring match.
--   A driver is not matched at all (slice 1). Trinkgeld is empty, so salaries
--   keep reading the earnings pull. Declined offers are an upload-only thing.
--   A real trip landing in a driver-week that already holds a simulated trip
--   is refused by fahrtenbuch_trips_refuse_double_count (20261020110000); the
--   writer catches that one refusal per day, rolls the day back and answers it
--   as outcome refused with held_back simulated_week. Any other error still
--   aborts the call.

-- ─── 1. fahrtenbuch_imports: where an import came from ───────────────────────

ALTER TABLE public.fahrtenbuch_imports
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'upload';

ALTER TABLE public.fahrtenbuch_imports DROP CONSTRAINT IF EXISTS fahrtenbuch_imports_source_check;
ALTER TABLE public.fahrtenbuch_imports
  ADD CONSTRAINT fahrtenbuch_imports_source_check CHECK (source IN ('upload', 'uber_pull'));

ALTER TABLE public.fahrtenbuch_imports ALTER COLUMN imported_by DROP NOT NULL;

-- A pull has no person behind it; an upload always does. NULL-safe: a NULL
-- source cannot occur (NOT NULL) and imported_by is tested with IS NOT NULL.
ALTER TABLE public.fahrtenbuch_imports DROP CONSTRAINT IF EXISTS fahrtenbuch_imports_imported_by_check;
ALTER TABLE public.fahrtenbuch_imports
  ADD CONSTRAINT fahrtenbuch_imports_imported_by_check
  CHECK (source <> 'upload' OR imported_by IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS fahrtenbuch_imports_pull_month_key
  ON public.fahrtenbuch_imports (company_id, year, month)
  WHERE source = 'uber_pull';

COMMENT ON COLUMN public.fahrtenbuch_imports.source IS
  'upload (a file a person imported) or uber_pull (written by the Uber trips pull, one per company and month). Never changes (20261209100000).';

-- ─── 2. fahrtenbuch_trips: the Uber trip's own id ────────────────────────────

ALTER TABLE public.fahrtenbuch_trips
  ADD COLUMN IF NOT EXISTS uber_trip_uuid uuid;

CREATE UNIQUE INDEX IF NOT EXISTS fahrtenbuch_trips_company_uber_trip_uuid
  ON public.fahrtenbuch_trips (company_id, uber_trip_uuid)
  WHERE uber_trip_uuid IS NOT NULL;

-- The day_pulled trigger asks "does this company and day hold a pulled trip".
CREATE INDEX IF NOT EXISTS fahrtenbuch_trips_pulled_day_idx
  ON public.fahrtenbuch_trips (company_id, trip_date)
  WHERE uber_trip_uuid IS NOT NULL;

-- The row key of a pulled trip is its own id, so the same trip can never be
-- stored twice. Written NULL-safe: coalesce(.., false) so no branch yields NULL.
ALTER TABLE public.fahrtenbuch_trips DROP CONSTRAINT IF EXISTS fahrtenbuch_trips_source_row_key_check;
ALTER TABLE public.fahrtenbuch_trips
  ADD CONSTRAINT fahrtenbuch_trips_source_row_key_check CHECK (
    (source_row_key IS NULL AND source_row_key_basis IS NULL)
    OR (coalesce(source_row_key ~ '^[0-9a-f]{64}$', false)
        AND coalesce(source_row_key_basis IN ('derived_order_transmission', 'derived_driver_start_plate'), false))
    OR (coalesce(source_row_key ~ '^uber_trip:[0-9a-f-]{36}$', false)
        AND source_row_key_basis IS NOT DISTINCT FROM 'uber_trip_uuid'
        AND uber_trip_uuid IS NOT NULL)
  );

-- The immutability trigger: 20261208100000's body character for character, plus
-- uber_trip_uuid. A self-check below proves every old column is still refused.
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
    OLD.original_driver_id   IS DISTINCT FROM NEW.original_driver_id   OR
    OLD.original_driver_name IS DISTINCT FROM NEW.original_driver_name OR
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

-- ─── 3. Forgery: only the writer makes a pull ────────────────────────────────

-- SECURITY INVOKER on purpose: current_user is the caller's role, and the
-- sanctioned writer is a SECURITY DEFINER function, so it runs as its owner,
-- which is never an API role. Nothing here names app_private.
CREATE OR REPLACE FUNCTION public.fahrtenbuch_imports_refuse_pull_forgery()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_api_roles CONSTANT text[] := ARRAY['anon', 'authenticated', 'service_role'];
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.source IS DISTINCT FROM OLD.source THEN
    RAISE EXCEPTION 'fahrtenbuch_imports: source never changes'
      USING ERRCODE = '42501', HINT = 'pull_source_immutable';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.source IS DISTINCT FROM 'upload'
     AND current_user::text = ANY (c_api_roles) THEN
    RAISE EXCEPTION 'fahrtenbuch_imports: an Uber pull import is written by the pull only'
      USING ERRCODE = '42501', HINT = 'pull_import_refused';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.fahrtenbuch_trips_refuse_pull_forgery()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_api_roles CONSTANT text[] := ARRAY['anon', 'authenticated', 'service_role'];
BEGIN
  IF NOT (current_user::text = ANY (c_api_roles)) THEN
    RETURN NEW;
  END IF;
  IF NEW.uber_trip_uuid IS NOT NULL THEN
    RAISE EXCEPTION 'fahrtenbuch_trips: an Uber trip is written by the pull only'
      USING ERRCODE = '42501', HINT = 'pull_trip_refused';
  END IF;
  IF EXISTS (SELECT 1 FROM public.fahrtenbuch_imports i
              WHERE i.id = NEW.import_id AND i.source IS DISTINCT FROM 'upload') THEN
    RAISE EXCEPTION 'fahrtenbuch_trips: a pull import takes no row from a client'
      USING ERRCODE = '42501', HINT = 'pull_trip_refused';
  END IF;
  RETURN NEW;
END;
$$;

-- An upload may not add a trip to a day the pull already holds: the same ride
-- would be counted twice. Not ENABLE ALWAYS, so a restore is never blocked.
CREATE OR REPLACE FUNCTION public.fahrtenbuch_trips_refuse_pulled_day()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- One reading of a ride's day on both sides: the file's "Datum der Fahrt"
  -- is the day the order was transmitted, and the pull dates a ride by the
  -- same moment (D1), so the label alone matches. A ride labelled the day
  -- before and started after midnight is that day's ride for the pull too.
  IF NEW.uber_trip_uuid IS NULL AND EXISTS (
       SELECT 1 FROM public.fahrtenbuch_trips t
        WHERE t.company_id = NEW.company_id
          AND t.uber_trip_uuid IS NOT NULL
          AND t.trip_date = NEW.trip_date) THEN
    RAISE EXCEPTION 'fahrtenbuch_trips: the day already holds trips pulled from Uber'
      USING ERRCODE = 'P0001', HINT = 'day_pulled';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fahrtenbuch_imports_refuse_pull_forgery() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fahrtenbuch_trips_refuse_pull_forgery()   FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fahrtenbuch_trips_refuse_pulled_day()     FROM PUBLIC, anon, authenticated, service_role;

-- The _a_ names sort first, so a forgery is answered before any other trigger.
DROP TRIGGER IF EXISTS fahrtenbuch_imports_a_refuse_pull_forgery ON public.fahrtenbuch_imports;
CREATE TRIGGER fahrtenbuch_imports_a_refuse_pull_forgery
  BEFORE INSERT OR UPDATE OF source ON public.fahrtenbuch_imports
  FOR EACH ROW EXECUTE FUNCTION public.fahrtenbuch_imports_refuse_pull_forgery();
ALTER TABLE public.fahrtenbuch_imports ENABLE ALWAYS TRIGGER fahrtenbuch_imports_a_refuse_pull_forgery;

DROP TRIGGER IF EXISTS fahrtenbuch_trips_a_refuse_pull_forgery ON public.fahrtenbuch_trips;
CREATE TRIGGER fahrtenbuch_trips_a_refuse_pull_forgery
  BEFORE INSERT ON public.fahrtenbuch_trips
  FOR EACH ROW EXECUTE FUNCTION public.fahrtenbuch_trips_refuse_pull_forgery();
ALTER TABLE public.fahrtenbuch_trips ENABLE ALWAYS TRIGGER fahrtenbuch_trips_a_refuse_pull_forgery;

DROP TRIGGER IF EXISTS fahrtenbuch_trips_b_refuse_pulled_day ON public.fahrtenbuch_trips;
CREATE TRIGGER fahrtenbuch_trips_b_refuse_pulled_day
  BEFORE INSERT ON public.fahrtenbuch_trips
  FOR EACH ROW EXECUTE FUNCTION public.fahrtenbuch_trips_refuse_pulled_day();

-- The shape of a run's held_back: NULL, or an array of at most five objects
-- with exactly the key reason, whose value is one of three words. A CASE, so
-- every branch is a plain true or false and no NULL lets a bad shape through.
-- One copy: the table's CHECK and the settle function both call it.
CREATE OR REPLACE FUNCTION app_private.uber_trip_held_back_ok(p_held_back jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN p_held_back IS NULL THEN true
    WHEN jsonb_typeof(p_held_back) <> 'array' THEN false
    WHEN jsonb_array_length(p_held_back) > 5 THEN false
    WHEN jsonb_path_exists(p_held_back, 'strict $[*] ? (@.type() != "object")') THEN false
    WHEN jsonb_path_exists(p_held_back, 'lax $[*].keyvalue() ? (@.key != "reason")') THEN false
    WHEN jsonb_path_exists(p_held_back, 'lax $[*] ? (!exists(@.reason))') THEN false
    WHEN jsonb_path_exists(p_held_back, 'lax $[*] ? (@.reason.type() != "string")') THEN false
    WHEN jsonb_path_exists(p_held_back, 'lax $[*] ? (@.reason != "day_uploaded" && @.reason != "partner_not_ready" && @.reason != "simulated_week")') THEN false
    ELSE true
  END;
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_held_back_ok(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 4. uber_trip_pull_runs: one row per claimed day and morning ─────────────

CREATE TABLE IF NOT EXISTS public.uber_trip_pull_runs (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid        NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  day_key          date        NOT NULL,
  occurrence_day   date        NOT NULL,
  claimed_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz,
  outcome          text,
  detail           text,
  rows_inserted    integer     NOT NULL DEFAULT 0,
  rows_seen_changed integer    NOT NULL DEFAULT 0,
  rows_unchanged   integer     NOT NULL DEFAULT 0,
  held_back        jsonb,
  CONSTRAINT uber_trip_pull_runs_once UNIQUE NULLS NOT DISTINCT (company_id, day_key, occurrence_day),
  CONSTRAINT uber_trip_pull_runs_outcome_check CHECK (outcome IS NULL OR outcome IN (
    'imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
    'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
    'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed')),
  CONSTRAINT uber_trip_pull_runs_settled_check CHECK ((settled_at IS NULL) = (outcome IS NULL)),
  CONSTRAINT uber_trip_pull_runs_counts_check
    CHECK (rows_inserted >= 0 AND rows_seen_changed >= 0 AND rows_unchanged >= 0),
  CONSTRAINT uber_trip_pull_runs_detail_check CHECK (detail IS NULL OR length(detail) <= 200),
  CONSTRAINT uber_trip_pull_runs_held_back_check CHECK (app_private.uber_trip_held_back_ok(held_back))
);

CREATE INDEX IF NOT EXISTS uber_trip_pull_runs_company_day_idx
  ON public.uber_trip_pull_runs (company_id, day_key DESC);

COMMENT ON TABLE public.uber_trip_pull_runs IS
  'One row per Uber trips pull the job has claimed: a company, an operating day and the morning (occurrence_day). outcome IS NULL means claimed and not settled. Written by the pull functions only (20261209100000).';

ALTER TABLE public.uber_trip_pull_runs ENABLE ROW LEVEL SECURITY;

DO $mig$
DECLARE
  p record;
BEGIN
  FOR p IN SELECT policyname FROM pg_policies
            WHERE schemaname = 'public' AND tablename = 'uber_trip_pull_runs' LOOP
    EXECUTE format('DROP POLICY %I ON public.uber_trip_pull_runs', p.policyname);
  END LOOP;

  CREATE POLICY uber_trip_pull_runs_select ON public.uber_trip_pull_runs
    FOR SELECT TO authenticated
    USING (company_id = (SELECT public.get_active_company_id())
           OR (SELECT public.platform_reads_company_data()));

  -- Both context triggers: the rule is keyed on the policies naming
  -- get_active_company_id(), not on who writes today.
  DROP TRIGGER IF EXISTS refuse_read_only_context_write ON public.uber_trip_pull_runs;
  CREATE TRIGGER refuse_read_only_context_write
    BEFORE INSERT OR UPDATE OR DELETE ON public.uber_trip_pull_runs
    FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_read_only_context_write();

  DROP TRIGGER IF EXISTS record_support_write ON public.uber_trip_pull_runs;
  CREATE TRIGGER record_support_write
    AFTER INSERT OR UPDATE OR DELETE ON public.uber_trip_pull_runs
    FOR EACH ROW
    WHEN (current_setting('app_private.support_write_context', true) <> '')
    EXECUTE FUNCTION app_private.record_support_write();
END $mig$;

REVOKE ALL ON public.uber_trip_pull_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.uber_trip_pull_runs TO authenticated;

-- ─── 5. The driver delete guard: held_back holds no driver id ────────────────

-- Restated from 20261202100000 row for row, plus the one new column. The temp
-- table is not ON COMMIT DROP because the RLS kit applies a migration
-- statement by statement; the self-check drops it.
DO $$
BEGIN
  CREATE TEMP TABLE _ut_exclusions_before AS
    SELECT e.tbl::text AS tbl, e.col::text AS col, e.reason
      FROM app_private.driver_reference_json_exclusions() e;
END $$;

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
     'as rows_json'),
    ('uber_trip_pull_runs', 'held_back',
     'a closed list of reasons (day_uploaded, partner_not_ready, simulated_week), never a name or an id; a CHECK closes its shape (20261209100000)')
  ) AS v(tbl, col, reason);
END;
$$;

REVOKE ALL ON FUNCTION app_private.driver_reference_json_exclusions() FROM PUBLIC, anon, authenticated, service_role;

-- ─── 6. Helpers (app_private, no grants) ─────────────────────────────────────

-- A Berlin wall time as Reidey writes it, YYYY-MM-DD HH:MM:SS, read by explicit
-- ranges and never by the timestamp cast, which accepts 24:00:00 and rolls a
-- 60th second over: a year from 0001, a real calendar date (Gregorian leap
-- years), hour 00 to 23, minute and second 00 to 59. isWallTime() in
-- _shared/uber-trips-core.ts is the same rule.
CREATE OR REPLACE FUNCTION app_private.uber_trip_wall_ok(p_text text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_y integer;
  v_m integer;
  v_d integer;
BEGIN
  IF p_text IS NULL OR p_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN
    RETURN false;
  END IF;
  v_y := substr(p_text, 1, 4)::integer;
  v_m := substr(p_text, 6, 2)::integer;
  v_d := substr(p_text, 9, 2)::integer;
  RETURN v_y >= 1
     AND v_m BETWEEN 1 AND 12
     AND v_d BETWEEN 1 AND CASE
           WHEN v_m = 2 THEN CASE WHEN v_y % 4 = 0 AND (v_y % 100 <> 0 OR v_y % 400 = 0) THEN 29 ELSE 28 END
           WHEN v_m IN (4, 6, 9, 11) THEN 30
           ELSE 31 END
     AND substr(p_text, 12, 2)::integer <= 23
     AND substr(p_text, 15, 2)::integer <= 59
     AND substr(p_text, 18, 2)::integer <= 59;
END;
$$;

-- D1, written once. A trip belongs to the day its order was transmitted to the
-- driver (dispatched_at), or, when it never was, to the day it was ordered.
-- The status and the start do not decide. NULL when neither is a wall time,
-- which the validation reads as malformed. tripDay() in
-- _shared/uber-trips-core.ts is the same rule.
CREATE OR REPLACE FUNCTION app_private.uber_trip_day(p_dispatched_at text, p_ordered_at text)
RETURNS date
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_text text := coalesce(p_dispatched_at, p_ordered_at);
BEGIN
  IF NOT app_private.uber_trip_wall_ok(v_text) THEN
    RETURN NULL;
  END IF;
  RETURN left(v_text, 10)::date;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Whole cents as a dot-decimal string with two decimals, by string arithmetic.
CREATE OR REPLACE FUNCTION app_private.uber_trip_cents_text(p_cents bigint)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN p_cents IS NULL THEN NULL
              ELSE (p_cents / 100)::text || '.' || lpad((p_cents % 100)::text, 2, '0') END;
$$;

-- One trip of Reidey's answer against the contract: every key present, every
-- value of its type. Any failure, a cast error included, reads as false.
-- tripProblem() in _shared/uber-trips-core.ts runs the same rules, and
-- tests/rls/uber-trips-pull.sql holds the one fixture list both are run on:
--   uuid      8-4-4-4-12 hex digits in any case (stored lower case)
--   text      null, or a string holding a character other than space, tab,
--             line feed, carriage return, form feed and vertical tab
--   time      null, or a wall time by app_private.uber_trip_wall_ok()
--   distance  null, or a number from 0 to below 10 000 000 with at most six
--             decimals, judged by its value (equal to itself rounded to six)
--   status    one of the three codes
--   position  null, or an object with numeric lat and lon, |lat| <= 90 and
--             |lon| <= 180
--   cents     null, or a whole number from 0 to 999 999 999, by its value
--   day       dispatched_at or, when that is null, ordered_at is present
-- tripProblem() also refuses, as text, a string jsonb cannot hold (U+0000, a
-- surrogate without its pair): such a trip fails the cast before it gets here.
CREATE OR REPLACE FUNCTION app_private.uber_trip_valid(t jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_uuid CONSTANT text := '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$';
  k text;
  v numeric;
BEGIN
  IF jsonb_typeof(t) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['uber_trip_uuid', 'uber_driver_uuid', 'uber_vehicle_uuid',
      'driver_first_name', 'driver_last_name', 'plate', 'service_type', 'pickup_address',
      'dropoff_address', 'product_type', 'payment_method', 'ordered_at', 'arrived_at',
      'dispatched_at', 'started_at', 'distance_km', 'status', 'vehicle_position_at_dispatch',
      'fare_cents', 'rider_total_cents'] LOOP
    IF NOT (t ? k) THEN RETURN false; END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'uber_trip_uuid') IS DISTINCT FROM 'string'
     OR (t ->> 'uber_trip_uuid') !~ c_uuid THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['uber_driver_uuid', 'uber_vehicle_uuid'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR (t ->> k) !~ c_uuid) THEN RETURN false; END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['driver_first_name', 'driver_last_name', 'plate', 'service_type',
      'pickup_address', 'dropoff_address', 'product_type', 'payment_method'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR (t ->> k) !~ '[^ \t\n\r\f\v]') THEN RETURN false; END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['ordered_at', 'arrived_at', 'dispatched_at', 'started_at'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR NOT app_private.uber_trip_wall_ok(t ->> k)) THEN
      RETURN false;
    END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'status') IS DISTINCT FROM 'string'
     OR (t ->> 'status') NOT IN ('completed', 'rider_cancelled', 'driver_cancelled') THEN
    RETURN false;
  END IF;

  FOREACH k IN ARRAY ARRAY['fare_cents', 'rider_total_cents'] LOOP
    IF jsonb_typeof(t -> k) <> 'null' THEN
      IF jsonb_typeof(t -> k) <> 'number' THEN RETURN false; END IF;
      v := (t ->> k)::numeric;
      IF v < 0 OR v > 999999999 OR v <> trunc(v) THEN RETURN false; END IF;
    END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'distance_km') <> 'null' THEN
    IF jsonb_typeof(t -> 'distance_km') <> 'number' THEN RETURN false; END IF;
    v := (t ->> 'distance_km')::numeric;
    IF v < 0 OR v >= 10000000 OR v <> round(v, 6) THEN RETURN false; END IF;
  END IF;

  IF jsonb_typeof(t -> 'vehicle_position_at_dispatch') <> 'null' THEN
    IF jsonb_typeof(t -> 'vehicle_position_at_dispatch') <> 'object'
       OR jsonb_typeof(t -> 'vehicle_position_at_dispatch' -> 'lat') IS DISTINCT FROM 'number'
       OR jsonb_typeof(t -> 'vehicle_position_at_dispatch' -> 'lon') IS DISTINCT FROM 'number'
       OR abs((t -> 'vehicle_position_at_dispatch' ->> 'lat')::numeric) > 90
       OR abs((t -> 'vehicle_position_at_dispatch' ->> 'lon')::numeric) > 180 THEN RETURN false; END IF;
  END IF;

  RETURN app_private.uber_trip_day(t ->> 'dispatched_at', t ->> 'ordered_at') IS NOT NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

-- The raw_data_json of a pulled trip: the importer's 18 column names with the
-- upload's own words (D3), then the eight uber_* keys. A key the source has no
-- value for is JSON null (D2); Trinkgeld, Geplante Abholzeit and Vorreservierte
-- Fahrt are always null here. "Datum der Fahrt" is p_day, the trip's day by
-- D1, which is what an uploaded file's label means: the day the order was
-- transmitted. The three uuids are stored lower case, so a repeat that differs
-- only in the case of a uuid reads as unchanged.
CREATE OR REPLACE FUNCTION app_private.uber_trip_raw(t jsonb, p_day date)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'Datum/Uhrzeit Auftragseingang', t -> 'ordered_at',
    'Uhrzeit der Auftragsuebermittlung', t -> 'dispatched_at',
    'Geplante Abholzeit', 'null'::jsonb,
    'Datum der Fahrt', to_jsonb(p_day::text),
    'Fahrtstatus', to_jsonb(CASE WHEN t ->> 'status' = 'completed' THEN 'Abgeschlossen' ELSE 'Storniert' END),
    'Standort des Fahrzeugs bei Auftragsuebermittlung',
      CASE WHEN jsonb_typeof(t -> 'vehicle_position_at_dispatch') = 'object'
           THEN to_jsonb((t -> 'vehicle_position_at_dispatch' ->> 'lat') || ' '
                         || (t -> 'vehicle_position_at_dispatch' ->> 'lon'))
           ELSE 'null'::jsonb END,
    'Uhrzeit des Fahrtbeginns', t -> 'started_at',
    'Uhrzeit des Fahrtendes', t -> 'arrived_at',
    'Kennzeichen', t -> 'plate',
    'Fahrzeugtyp', t -> 'product_type',
    'Fahrername',
      coalesce(to_jsonb(nullif(btrim(coalesce(t ->> 'driver_first_name', '') || ' '
                                     || coalesce(t ->> 'driver_last_name', '')), '')), 'null'::jsonb),
    'Fahrpreis',
      coalesce(to_jsonb(app_private.uber_trip_cents_text((t ->> 'fare_cents')::numeric::bigint)), 'null'::jsonb),
    'Trinkgeld', 'null'::jsonb,
    'Kilometer', CASE WHEN jsonb_typeof(t -> 'distance_km') = 'number'
                      THEN to_jsonb(t ->> 'distance_km') ELSE 'null'::jsonb END,
    'Zahlungsart', to_jsonb(CASE WHEN lower(coalesce(t ->> 'payment_method', '')) = 'cash'
                                 THEN 'Bargeld' ELSE 'Uber App' END),
    'Abholort', t -> 'pickup_address',
    'Zielort', t -> 'dropoff_address',
    'Vorreservierte Fahrt', 'null'::jsonb,
    'uber_trip_uuid', to_jsonb(lower(t ->> 'uber_trip_uuid')),
    'uber_driver_uuid', coalesce(to_jsonb(lower(t ->> 'uber_driver_uuid')), 'null'::jsonb),
    'uber_vehicle_uuid', coalesce(to_jsonb(lower(t ->> 'uber_vehicle_uuid')), 'null'::jsonb),
    'uber_service_type', t -> 'service_type',
    'uber_trip_status', t -> 'status',
    'uber_product_type', t -> 'product_type',
    'uber_rider_total',
      coalesce(to_jsonb(app_private.uber_trip_cents_text((t ->> 'rider_total_cents')::numeric::bigint)), 'null'::jsonb),
    'uber_payment_method', t -> 'payment_method');
$$;

-- The month's pull import, created on first use. The partial unique index is
-- the arbiter, so two concurrent writers end on one row.
CREATE OR REPLACE FUNCTION app_private.uber_trip_import_for(p_company_id uuid, p_year integer, p_month integer)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
BEGIN
  SELECT i.id INTO v_id FROM public.fahrtenbuch_imports i
   WHERE i.company_id = p_company_id AND i.year = p_year AND i.month = p_month AND i.source = 'uber_pull';
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;

  INSERT INTO public.fahrtenbuch_imports
    (company_id, month, year, file_name, imported_by, status, row_count, source_columns_json, source)
  VALUES
    (p_company_id, p_month, p_year, 'Uber-Abruf ' || p_year::text || '-' || lpad(p_month::text, 2, '0'),
     NULL, 'confirmed', 0,
     jsonb_build_array('Datum/Uhrzeit Auftragseingang', 'Uhrzeit der Auftragsuebermittlung',
       'Geplante Abholzeit', 'Datum der Fahrt', 'Fahrtstatus',
       'Standort des Fahrzeugs bei Auftragsuebermittlung', 'Uhrzeit des Fahrtbeginns',
       'Uhrzeit des Fahrtendes', 'Kennzeichen', 'Fahrzeugtyp', 'Fahrername', 'Fahrpreis',
       'Trinkgeld', 'Kilometer', 'Zahlungsart', 'Abholort', 'Zielort', 'Vorreservierte Fahrt'),
     'uber_pull')
  ON CONFLICT (company_id, year, month) WHERE source = 'uber_pull' DO NOTHING;

  SELECT i.id INTO v_id FROM public.fahrtenbuch_imports i
   WHERE i.company_id = p_company_id AND i.year = p_year AND i.month = p_month AND i.source = 'uber_pull';
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_wall_ok(text)               FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_day(text, text)              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_cents_text(bigint)           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_valid(jsonb)                 FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_raw(jsonb, date)             FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_import_for(uuid, integer, integer) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 7. The claim ────────────────────────────────────────────────────────────

-- How long a claimed day may stay open before the next tick claims it again.
-- The worker is stopped at 60 s, so a run still open after ten minutes was cut
-- off (a crash, a timeout) and will never be settled. One copy: the claim and
-- the card's "interrupted" label (10 minutes, src/lib/uberTripsOutcomeLabels.ts)
-- both follow it.
CREATE OR REPLACE FUNCTION app_private.uber_trip_open_run_stale_after()
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$ SELECT interval '10 minutes' $$;

REVOKE ALL ON FUNCTION app_private.uber_trip_open_run_stale_after() FROM PUBLIC, anon, authenticated, service_role;

-- The morning is Berlin's operating day today (04:00 start). The window is the
-- seven days before it. A day settled partner_not_ready or partner_unavailable
-- is reopened (D6), and so is a run a crashed worker left open for longer than
-- app_private.uber_trip_open_run_stale_after(); every other existing row is
-- final for that morning.
CREATE OR REPLACE FUNCTION public.uber_trip_pull_claim(
  p_company_id uuid,
  p_day        date,
  p_occurrence date
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_id    uuid;
  v_today date;
BEGIN
  IF p_company_id IS NULL OR p_day IS NULL OR p_occurrence IS NULL THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: company, day and morning are required' USING ERRCODE = '22023';
  END IF;

  v_today := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;

  IF p_occurrence NOT IN (v_today, v_today - 1) THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: the morning must be today or yesterday' USING ERRCODE = '22023';
  END IF;
  IF p_day >= v_today OR p_day > p_occurrence - 1 OR p_day < p_occurrence - 7 THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: the day must be one of the seven before the morning' USING ERRCODE = '22023';
  END IF;

  -- uber_pull_daily_candidates' terms, the live subscription included: the
  -- list already holds only such companies, and this is the second wall.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.uber_trip_pull_runs AS r (company_id, day_key, occurrence_day)
  VALUES (p_company_id, p_day, p_occurrence)
  ON CONFLICT ON CONSTRAINT uber_trip_pull_runs_once DO UPDATE
     SET claimed_at = now(), settled_at = NULL, outcome = NULL, detail = NULL,
         rows_inserted = 0, rows_seen_changed = 0, rows_unchanged = 0, held_back = NULL
   WHERE r.outcome IN ('partner_not_ready', 'partner_unavailable')
      OR (r.outcome IS NULL AND r.claimed_at < now() - app_private.uber_trip_open_run_stale_after())
  RETURNING r.id INTO v_id;

  RETURN v_id;
END $fn$;

COMMENT ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) IS
  'Claims one day of the seven before the morning for the Uber trips pull; NULL when the company may not be pulled or the day is held. A day settled partner_not_ready or partner_unavailable is reopened, and so is a run left open for over ten minutes. service_role only. 20261209100000.';

-- ─── 8. The settle ───────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.uber_trip_pull_settle(
  p_run_id       uuid,
  p_outcome      text,
  p_detail       text,
  p_inserted     integer,
  p_seen_changed integer,
  p_unchanged    integer,
  p_held_back    jsonb
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_rows integer;
BEGIN
  IF p_run_id IS NULL OR p_outcome IS NULL THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: run and outcome are required' USING ERRCODE = '22023';
  END IF;

  IF p_outcome NOT IN ('imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
       'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
       'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed')
     OR length(p_detail) > 200
     OR least(coalesce(p_inserted, 0), coalesce(p_seen_changed, 0), coalesce(p_unchanged, 0)) < 0
     OR NOT app_private.uber_trip_held_back_ok(p_held_back) THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: the outcome, detail, counts or held_back are not valid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    UPDATE public.uber_trip_pull_runs
       SET settled_at = now(), outcome = p_outcome, detail = p_detail,
           rows_inserted = coalesce(p_inserted, 0),
           rows_seen_changed = coalesce(p_seen_changed, 0),
           rows_unchanged = coalesce(p_unchanged, 0),
           held_back = p_held_back
     WHERE id = p_run_id AND settled_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: the outcome, detail, counts or held_back are not valid'
      USING ERRCODE = '22023';
  END;

  RETURN v_rows > 0;
END $fn$;

COMMENT ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb) IS
  'Settles an open Uber trips pull run once; false when already settled or unknown; 22023 for a value the table refuses. service_role only. 20261209100000.';

-- ─── 9. The writer ───────────────────────────────────────────────────────────

-- Reidey's answer for [p_from, p_to] becomes trips, append-only by the trip's
-- own id. One entry per calendar day comes back. A day Reidey did not report
-- ready writes nothing; a ready day that already holds an uploaded trip writes
-- nothing either (the upload is the record); every other ready day inserts the
-- trips it has not stored yet. A stored trip is never changed, only counted:
-- changed_seen is a trip Uber now describes differently than what is stored.
CREATE OR REPLACE FUNCTION public.fahrtenbuch_uber_trips_apply(
  p_company_id uuid,
  p_from       date,
  p_to         date,
  p_ready_days date[],
  p_trips      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_bad CONSTANT text := 'fahrtenbuch_uber_trips_apply: the arguments do not match the contract';
  v_day      date;
  v_days     jsonb := '[]'::jsonb;
  v_row      record;
  v_t        jsonb;
  v_raw      jsonb;
  v_import   uuid;
  v_touched  uuid[] := ARRAY[]::uuid[];
  v_ins      integer;
  v_chg      integer;
  v_same     integer;
  v_seen     integer;
  v_outcome  text;
  v_held     jsonb;
  v_old      jsonb;
  v_n        integer;
  v_completed boolean;
  v_name     text;
  v_times    record;
  v_start_time time;
  v_end_time   time;
  v_duration integer;
  v_reasons  text[];
  v_car      uuid;
  v_car_n    integer;
  v_price    numeric(10,2);
  v_cash     boolean;
  v_lo       timestamptz;
  v_hi       timestamptz;
  v_notes    uuid[];
  v_note     uuid;
  v_hint     text;
BEGIN
  IF p_company_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_ready_days IS NULL OR p_trips IS NULL THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF p_to < p_from OR p_to - p_from > 30 THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_ready_days) d WHERE d IS NULL OR d < p_from OR d > p_to) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_trips) <> 'array' OR jsonb_array_length(p_trips) > 20000 THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_trips) e WHERE NOT app_private.uber_trip_valid(e)) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_trips) e
        WHERE app_private.uber_trip_day(e ->> 'dispatched_at', e ->> 'ordered_at')
              NOT BETWEEN p_from AND p_to) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) <> count(DISTINCT lower(e ->> 'uber_trip_uuid')) FROM jsonb_array_elements(p_trips) e) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;

  -- The same company gate as the claim, uber_pull_daily_candidates' terms: a
  -- lapsed subscription is written nothing, whoever holds the service key.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_blocked');
  END IF;

  FOR v_day IN SELECT g::date FROM generate_series(p_from, p_to, interval '1 day') g LOOP
    v_ins := 0; v_chg := 0; v_same := 0; v_seen := 0; v_held := NULL;

    IF NOT (v_day = ANY (p_ready_days)) THEN
      v_outcome := 'partner_not_ready';
      v_held := '[{"reason": "partner_not_ready"}]'::jsonb;
    -- An uploaded file labels a ride with the day its order was transmitted,
    -- the same day D1 dates a pulled ride by, so the label alone matches. A ride
    -- labelled the day before and started after midnight belongs to the day
    -- before for both sources and holds back nothing here.
    ELSIF EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
                   WHERE t.company_id = p_company_id AND t.uber_trip_uuid IS NULL
                     AND t.trip_date = v_day) THEN
      v_outcome := 'day_uploaded';
      v_held := '[{"reason": "day_uploaded"}]'::jsonb;
    ELSE
     -- One subtransaction per day: the double-count refusal of a driver-week that
     -- holds simulated trips (20261020110000) holds back that day only, never
     -- the call. Every other exception still propagates.
     BEGIN
      v_import := NULL;
      FOR v_row IN
        SELECT e.value AS trip, e.ordinality AS idx
          FROM jsonb_array_elements(p_trips) WITH ORDINALITY e
         WHERE app_private.uber_trip_day(e.value ->> 'dispatched_at', e.value ->> 'ordered_at') = v_day
         ORDER BY e.ordinality
      LOOP
        v_t := v_row.trip;
        v_seen := v_seen + 1;
        v_raw := app_private.uber_trip_raw(v_t, v_day);

        IF v_import IS NULL THEN
          v_import := app_private.uber_trip_import_for(
            p_company_id, extract(year FROM v_day)::integer, extract(month FROM v_day)::integer);
        END IF;

        v_completed := v_t ->> 'status' = 'completed';
        v_name := nullif(btrim(coalesce(v_t ->> 'driver_first_name', '') || ' '
                               || coalesce(v_t ->> 'driver_last_name', '')), '');

        -- A cancelled trip has no journey: no clock times, as the importer does.
        IF v_completed THEN
          SELECT * INTO v_times FROM app_private.fahrtenbuch_times_from_cells(
            v_t -> 'started_at', v_t -> 'arrived_at', v_day, NULL, NULL);
          v_start_time := CASE WHEN v_t ->> 'started_at' IS NOT NULL
                               THEN substr(v_t ->> 'started_at', 12, 5)::time END;
          v_end_time := CASE WHEN v_t ->> 'arrived_at' IS NOT NULL
                             THEN substr(v_t ->> 'arrived_at', 12, 5)::time END;
        ELSE
          SELECT NULL::timestamptz AS start_at, NULL::timestamptz AS end_at, NULL::text AS time_zone,
                 'missing'::text AS time_source INTO v_times;
          v_start_time := NULL; v_end_time := NULL;
        END IF;

        v_duration := NULL;
        IF v_times.start_at IS NOT NULL AND v_times.end_at >= v_times.start_at THEN
          v_duration := (extract(epoch FROM date_trunc('minute', v_times.end_at)
                                          - date_trunc('minute', v_times.start_at)) / 60)::integer;
        ELSIF v_start_time IS NOT NULL AND v_end_time IS NOT NULL THEN
          v_duration := (extract(epoch FROM (v_end_time - v_start_time)) / 60)::integer;
          IF v_duration < 0 THEN v_duration := v_duration + 1440; END IF;
        END IF;

        v_reasons := ARRAY[]::text[];
        IF v_name IS NULL THEN v_reasons := array_append(v_reasons, 'missing_driver'::text); END IF;
        IF v_completed THEN
          IF v_t ->> 'started_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_start'::text); END IF;
          IF v_t ->> 'arrived_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_end'::text); END IF;
          IF v_times.time_source = 'ambiguous' THEN v_reasons := array_append(v_reasons, 'unreadable_start'::text); END IF;
          IF v_times.time_source = 'source_start_end' AND v_times.end_at < v_times.start_at THEN
            v_reasons := array_append(v_reasons, 'end_before_start'::text);
          END IF;
        END IF;

        SELECT count(*), min(c.id::text)::uuid INTO v_car_n, v_car
          FROM public.cars c
         WHERE c.company_id = p_company_id AND app_private.plate_key(v_t ->> 'plate') IS NOT NULL
           AND app_private.plate_key(c.kennzeichen) = app_private.plate_key(v_t ->> 'plate');
        IF v_car_n <> 1 THEN v_car := NULL; END IF;

        v_price := coalesce((v_t ->> 'fare_cents')::numeric, 0) / 100;
        v_cash := lower(coalesce(v_t ->> 'payment_method', '')) = 'cash';

        INSERT INTO public.fahrtenbuch_trips (
          company_id, import_id, trip_date, start_time, end_time, duration_minutes,
          original_driver_id, original_driver_name, assigned_driver_id, assigned_driver_name,
          car_id, car_identifier, route_start, route_end,
          price_amount, cash_amount, online_amount, tip_amount, action_amount,
          raw_data_json, plausibility_status, source_status, is_canceled, source_row_index,
          start_at, end_at, time_zone, time_source, trip_status, needs_review, review_reasons,
          currency, currency_source, source_row_key, source_row_key_basis,
          order_transmitted_at, uber_trip_uuid)
        VALUES (
          p_company_id, v_import, v_day, v_start_time, v_end_time, v_duration,
          NULL, coalesce(v_name, ''), NULL, coalesce(v_name, ''),
          v_car, v_t ->> 'plate', v_t ->> 'pickup_address', v_t ->> 'dropoff_address',
          v_price,
          CASE WHEN v_completed AND v_cash THEN v_price ELSE 0 END,
          CASE WHEN v_completed AND NOT v_cash THEN v_price ELSE 0 END,
          0, 0,
          v_raw, CASE WHEN v_completed THEN 'pending' ELSE 'canceled' END,
          v_raw ->> 'Fahrtstatus', NOT v_completed, v_row.idx::integer,
          v_times.start_at, v_times.end_at, v_times.time_zone, v_times.time_source,
          CASE WHEN v_completed THEN 'completed' ELSE 'cancelled' END,
          cardinality(v_reasons) > 0, v_reasons,
          'EUR', 'assumed', 'uber_trip:' || lower(v_t ->> 'uber_trip_uuid'), 'uber_trip_uuid',
          app_private.fahrtenbuch_order_instant(v_raw), (v_t ->> 'uber_trip_uuid')::uuid)
        ON CONFLICT (company_id, uber_trip_uuid) WHERE uber_trip_uuid IS NOT NULL DO NOTHING;
        GET DIAGNOSTICS v_n = ROW_COUNT;

        IF v_n > 0 THEN
          v_ins := v_ins + 1;
        ELSE
          SELECT t.raw_data_json INTO v_old FROM public.fahrtenbuch_trips t
           WHERE t.company_id = p_company_id AND t.uber_trip_uuid = (v_t ->> 'uber_trip_uuid')::uuid;
          IF v_old IS DISTINCT FROM v_raw THEN v_chg := v_chg + 1; ELSE v_same := v_same + 1; END IF;
        END IF;
      END LOOP;

      IF v_ins > 0 THEN
        UPDATE public.fahrtenbuch_imports SET row_count = row_count + v_ins WHERE id = v_import;
        IF NOT (v_import = ANY (v_touched)) THEN v_touched := array_append(v_touched, v_import); END IF;
      END IF;
      v_outcome := CASE WHEN v_ins > 0 THEN 'imported'
                        WHEN v_seen > 0 THEN 'unchanged'
                        ELSE 'nothing_to_import' END;
     EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
      IF v_hint IS DISTINCT FROM 'simulated_double_count_refused' THEN
        RAISE;
      END IF;
      v_ins := 0; v_chg := 0; v_same := 0; v_seen := 0;
      v_outcome := 'refused';
      v_held := '[{"reason": "simulated_week"}]'::jsonb;
     END;
    END IF;

    v_days := v_days || jsonb_build_array(jsonb_build_object(
      'day', v_day::text, 'outcome', v_outcome, 'inserted', v_ins,
      'changed_seen', v_chg, 'unchanged', v_same, 'held_back', v_held));
  END LOOP;

  -- D4. The note autolink for each import written into. Every step is its own
  -- subtransaction: a failure is dropped, never raised.
  FOREACH v_import IN ARRAY v_touched LOOP
    BEGIN
      SELECT min(t.order_transmitted_at), max(t.order_transmitted_at) INTO v_lo, v_hi
        FROM public.fahrtenbuch_trips t
       WHERE t.import_id = v_import AND t.company_id = p_company_id;
      IF v_lo IS NOT NULL THEN
        SELECT array_agg(n.id) INTO v_notes
          FROM public.driver_notes n
         WHERE n.company_id = p_company_id
           AND n.ride_offer_uuid IS NOT NULL
           AND ((n.ride_ordered_at BETWEEN v_lo - app_private.note_trip_autolink_tolerance()
                                       AND v_hi + app_private.note_trip_autolink_tolerance())
             OR (n.ride_requested_at BETWEEN v_lo - app_private.note_trip_autolink_tolerance()
                                         AND v_hi + app_private.note_trip_autolink_tolerance()))
           AND NOT EXISTS (SELECT 1 FROM public.driver_note_trips l
                            WHERE l.note_id = n.id AND l.removed_at IS NULL);
        IF v_notes IS NOT NULL THEN
          FOREACH v_note IN ARRAY v_notes LOOP
            BEGIN
              PERFORM app_private.note_trip_autolink(p_company_id, ARRAY[v_note], v_import);
            EXCEPTION WHEN OTHERS THEN
              NULL;
            END;
          END LOOP;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'days', v_days);
END $fn$;

COMMENT ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) IS
  'Writes Reidey''s trips for a range as Fahrtenbuch trips of the month''s pull import, append-only by the trip''s own id; one entry per day. 22023 for a broken contract. service_role only. 20261209100000.';

REVOKE ALL ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) TO service_role;

-- ─── 10. Self-checks ─────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_fn      text;
  v_role    text;
  v_frag    text;
  v_hint    text;
  v_state   text;
  v_refused boolean;
  v_trip    jsonb := jsonb_build_object(
    'uber_trip_uuid', '11111111-1111-4111-8111-111111111111', 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123', 'service_type', 'UberX',
    'pickup_address', 'Musterstrasse 1', 'dropoff_address', 'Musterstrasse 2', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', '2026-12-01 23:50:00', 'arrived_at', '2026-12-02 00:20:00',
    'dispatched_at', '2026-12-01 23:51:00', 'started_at', '2026-12-02 00:00:00', 'distance_km', 7.5,
    'status', 'completed', 'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000);
BEGIN
  -- 1. The three RPCs: service_role only, definer, fixed search_path.
  FOREACH v_fn IN ARRAY ARRAY[
    'public.uber_trip_pull_claim(uuid, date, date)',
    'public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb)',
    'public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      RAISE EXCEPTION 'uber trips pull self-check 1: % is missing', v_fn;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_function_privilege(v_role, to_regprocedure(v_fn), 'EXECUTE') THEN
        RAISE EXCEPTION 'uber trips pull self-check 1: % may call %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('service_role', to_regprocedure(v_fn), 'EXECUTE') THEN
      RAISE EXCEPTION 'uber trips pull self-check 1: service_role may not call %', v_fn;
    END IF;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_fn))
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_fn)
                        AND p.proconfig @> ARRAY['search_path=pg_catalog, public']) THEN
      RAISE EXCEPTION 'uber trips pull self-check 1: % is not a definer with a fixed search_path', v_fn;
    END IF;
  END LOOP;

  -- 2. Helpers and trigger functions: nobody may execute them; the triggers are invokers.
  FOREACH v_fn IN ARRAY ARRAY[
    'app_private.uber_trip_wall_ok(text)',
    'app_private.uber_trip_day(text, text)', 'app_private.uber_trip_cents_text(bigint)',
    'app_private.uber_trip_valid(jsonb)', 'app_private.uber_trip_raw(jsonb, date)',
    'app_private.uber_trip_import_for(uuid, integer, integer)', 'app_private.uber_trip_held_back_ok(jsonb)',
    'app_private.uber_trip_open_run_stale_after()',
    'public.fahrtenbuch_imports_refuse_pull_forgery()', 'public.fahrtenbuch_trips_refuse_pull_forgery()',
    'public.fahrtenbuch_trips_refuse_pulled_day()'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, to_regprocedure(v_fn), 'EXECUTE') THEN
        RAISE EXCEPTION 'uber trips pull self-check 2: % may call %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.fahrtenbuch_imports_refuse_pull_forgery()', 'public.fahrtenbuch_trips_refuse_pull_forgery()',
    'public.fahrtenbuch_trips_refuse_pulled_day()'] LOOP
    IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_fn)) THEN
      RAISE EXCEPTION 'uber trips pull self-check 2: % is SECURITY DEFINER and would refuse nobody', v_fn;
    END IF;
  END LOOP;

  -- 3. D1: the one day rule. Dispatched before midnight and started after it
  --    is the day of the dispatch; no dispatch is the day of the order; the
  --    wall-time ranges are explicit.
  IF app_private.uber_trip_day('2026-12-01 23:55:00', '2026-12-01 23:50:00') IS DISTINCT FROM DATE '2026-12-01'
     OR app_private.uber_trip_day('2026-12-02 00:01:00', '2026-12-01 23:58:00') IS DISTINCT FROM DATE '2026-12-02'
     OR app_private.uber_trip_day(NULL, '2026-12-01 23:50:00') IS DISTINCT FROM DATE '2026-12-01'
     OR app_private.uber_trip_day(NULL, NULL) IS NOT NULL
     OR app_private.uber_trip_day('2026-02-30 10:00:00', NULL) IS NOT NULL
     OR NOT app_private.uber_trip_wall_ok('2028-02-29 23:59:59')
     OR app_private.uber_trip_wall_ok('2026-02-29 10:00:00')
     OR app_private.uber_trip_wall_ok('2100-02-29 10:00:00')
     OR NOT app_private.uber_trip_wall_ok('2000-02-29 10:00:00')
     OR app_private.uber_trip_wall_ok('2026-12-01 24:00:00')
     OR app_private.uber_trip_wall_ok('2026-12-01 23:60:00')
     OR app_private.uber_trip_wall_ok('2026-12-01 23:59:60')
     OR app_private.uber_trip_wall_ok('2026-04-31 10:00:00')
     OR app_private.uber_trip_wall_ok('0000-01-01 10:00:00') THEN
    RAISE EXCEPTION 'uber trips pull self-check 3: the day rule is not the one in the header';
  END IF;

  -- 4. The contract check: a good trip passes, and each broken copy is refused.
  IF NOT app_private.uber_trip_valid(v_trip) THEN
    RAISE EXCEPTION 'uber trips pull self-check 4: a good trip is refused';
  END IF;
  FOREACH v_frag IN ARRAY ARRAY['uber_trip_uuid', 'fare_cents', 'status', 'started_at', 'plate'] LOOP
    IF app_private.uber_trip_valid(v_trip - v_frag) THEN
      RAISE EXCEPTION 'uber trips pull self-check 4: a trip without % is accepted', v_frag;
    END IF;
  END LOOP;
  IF app_private.uber_trip_valid(v_trip || '{"fare_cents": -5}')
     OR app_private.uber_trip_valid(v_trip || '{"status": "refunded"}')
     OR app_private.uber_trip_valid(v_trip || '{"started_at": "2026-02-31 10:00:00"}')
     OR app_private.uber_trip_valid(v_trip || '{"plate": ""}')
     OR app_private.uber_trip_valid(v_trip || '{"distance_km": -1}')
     OR app_private.uber_trip_valid(v_trip || '{"uber_trip_uuid": "not-a-uuid"}')
     OR app_private.uber_trip_valid(v_trip || '{"vehicle_position_at_dispatch": {"lat": 91, "lon": 7}}')
     OR app_private.uber_trip_valid(v_trip || '{"dispatched_at": null, "ordered_at": null}')
     OR app_private.uber_trip_valid(v_trip || '{"started_at": "2026-12-01 24:00:00"}')
     OR app_private.uber_trip_valid(v_trip || '{"distance_km": 12.1234567}')
     OR app_private.uber_trip_valid(v_trip || '{"plate": "\t"}') THEN
    RAISE EXCEPTION 'uber trips pull self-check 4: a broken trip is accepted';
  END IF;
  IF NOT app_private.uber_trip_valid(v_trip || '{"uber_trip_uuid": "AAAAAAAA-1111-4111-8111-111111111111"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"dispatched_at": null, "status": "rider_cancelled"}') THEN
    RAISE EXCEPTION 'uber trips pull self-check 4: a good trip in another shape is refused';
  END IF;

  -- 5. The raw object: 26 keys, the importer's words, nulls as JSON null.
  IF (SELECT count(*) FROM jsonb_object_keys(app_private.uber_trip_raw(v_trip, DATE '2026-12-02'))) <> 26
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'Abgeschlossen'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Zahlungsart' IS DISTINCT FROM 'Bargeld'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Fahrpreis' IS DISTINCT FROM '18.50'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Kilometer' IS DISTINCT FROM '7.5'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Fahrername' IS DISTINCT FROM 'Max Muster'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Standort des Fahrzeugs bei Auftragsuebermittlung' IS DISTINCT FROM '51.5 7.1'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip, DATE '2026-12-02') -> 'Trinkgeld') IS DISTINCT FROM 'null'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip, DATE '2026-12-02') -> 'Geplante Abholzeit') IS DISTINCT FROM 'null'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip, DATE '2026-12-02') -> 'Vorreservierte Fahrt') IS DISTINCT FROM 'null'
     OR app_private.uber_trip_raw(v_trip || '{"status": "driver_cancelled", "payment_method": "card"}', DATE '2026-12-01') ->> 'Fahrtstatus' IS DISTINCT FROM 'Storniert'
     OR app_private.uber_trip_raw(v_trip || '{"payment_method": "card"}', DATE '2026-12-02') ->> 'Zahlungsart' IS DISTINCT FROM 'Uber App'
     OR app_private.uber_trip_raw(v_trip || '{"uber_trip_uuid": "AAAAAAAA-1111-4111-8111-111111111111"}', DATE '2026-12-01') ->> 'uber_trip_uuid'
          IS DISTINCT FROM 'aaaaaaaa-1111-4111-8111-111111111111'
     OR app_private.fahrtenbuch_order_instant(app_private.uber_trip_raw(v_trip, DATE '2026-12-02')) IS NULL THEN
    RAISE EXCEPTION 'uber trips pull self-check 5: the raw construction is not the documented one';
  END IF;

  -- 6. The immutability trigger: the new column and one old column are refused,
  --    an assignment column still moves. Fired on a scratch copy.
  CREATE TEMP TABLE _ut_probe_trips (LIKE public.fahrtenbuch_trips INCLUDING DEFAULTS);
  CREATE TRIGGER _ut_probe_trips BEFORE UPDATE ON _ut_probe_trips
    FOR EACH ROW EXECUTE FUNCTION public.protect_fahrtenbuch_immutable_fields();
  INSERT INTO _ut_probe_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, uber_trip_uuid)
  VALUES (gen_random_uuid(), gen_random_uuid(), DATE '2026-12-01', 'probe', 'probe', gen_random_uuid());
  v_refused := false;
  BEGIN
    UPDATE _ut_probe_trips SET uber_trip_uuid = gen_random_uuid();
  EXCEPTION WHEN raise_exception THEN v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips pull self-check 6: the trigger let uber_trip_uuid change';
  END IF;
  v_refused := false;
  BEGIN
    UPDATE _ut_probe_trips SET order_transmitted_at = now();
  EXCEPTION WHEN raise_exception THEN v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips pull self-check 6: the restatement lost order_transmitted_at';
  END IF;
  v_refused := false;
  BEGIN
    UPDATE _ut_probe_trips SET trip_date = DATE '2026-12-02';
  EXCEPTION WHEN raise_exception THEN v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips pull self-check 6: the restatement lost trip_date';
  END IF;
  UPDATE _ut_probe_trips SET assignment_note = 'probe';
  DROP TABLE _ut_probe_trips;

  -- 7. The import source never changes (probed on a scratch copy).
  CREATE TEMP TABLE _ut_probe_imports (LIKE public.fahrtenbuch_imports INCLUDING DEFAULTS);
  CREATE TRIGGER _ut_probe_imports BEFORE INSERT OR UPDATE OF source ON _ut_probe_imports
    FOR EACH ROW EXECUTE FUNCTION public.fahrtenbuch_imports_refuse_pull_forgery();
  INSERT INTO _ut_probe_imports (company_id, month, year, file_name, imported_by, source)
  VALUES (gen_random_uuid(), 1, 2000, 'probe', gen_random_uuid(), 'upload');
  v_refused := false;
  BEGIN
    UPDATE _ut_probe_imports SET source = 'uber_pull';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    v_refused := v_hint = 'pull_source_immutable';
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips pull self-check 7: source changed';
  END IF;
  DROP TABLE _ut_probe_imports;

  -- 8. The forgery triggers: present, enabled ALWAYS where promised, first in name order.
  IF (SELECT count(*) FROM pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'A'
         AND ((t.tgrelid = 'public.fahrtenbuch_imports'::regclass AND t.tgname = 'fahrtenbuch_imports_a_refuse_pull_forgery')
           OR (t.tgrelid = 'public.fahrtenbuch_trips'::regclass AND t.tgname = 'fahrtenbuch_trips_a_refuse_pull_forgery'))) <> 2
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.fahrtenbuch_trips'::regclass
                      AND t.tgname = 'fahrtenbuch_trips_b_refuse_pulled_day' AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'uber trips pull self-check 8: a forgery or day trigger is missing or not enabled as promised';
  END IF;
  IF has_table_privilege('authenticated', 'public.fahrtenbuch_imports', 'INSERT') THEN
    BEGIN
      SET LOCAL ROLE authenticated;
      INSERT INTO public.fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source)
      VALUES ('00000000-0000-4000-8000-000000000000', 1, 2000, 'self-check', '00000000-0000-4000-8000-000000000000', 'uber_pull');
      RAISE EXCEPTION 'uber trips pull self-check 8: an authenticated pull import was accepted';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
      v_state := SQLSTATE;
      IF v_state IS DISTINCT FROM '42501' OR v_hint IS DISTINCT FROM 'pull_import_refused' THEN
        RAISE EXCEPTION 'uber trips pull self-check 8: refused for another reason (% / %): %', v_state, v_hint, SQLERRM;
      END IF;
    END;
    RESET ROLE;
  END IF;
  IF has_table_privilege('authenticated', 'public.fahrtenbuch_trips', 'INSERT') THEN
    BEGIN
      SET LOCAL ROLE authenticated;
      INSERT INTO public.fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, uber_trip_uuid)
      VALUES ('00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000000', DATE '2000-01-01', 'x', 'x',
              '00000000-0000-4000-8000-000000000001');
      RAISE EXCEPTION 'uber trips pull self-check 8: an authenticated pulled trip was accepted';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
      v_state := SQLSTATE;
      IF v_state IS DISTINCT FROM '42501' OR v_hint IS DISTINCT FROM 'pull_trip_refused' THEN
        RAISE EXCEPTION 'uber trips pull self-check 8: refused for another reason (% / %): %', v_state, v_hint, SQLERRM;
      END IF;
    END;
    RESET ROLE;
  END IF;

  -- 9. The run table: one SELECT policy, SELECT for authenticated only, both
  --    context triggers, the closed shapes.
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uber_trip_pull_runs') <> 1
     OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'uber_trip_pull_runs'
                       AND cmd = 'SELECT' AND roles = '{authenticated}'
                       AND qual LIKE '%get_active_company_id%') THEN
    RAISE EXCEPTION 'uber trips pull self-check 9: the run table does not carry exactly the tenant SELECT policy';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'public.uber_trip_pull_runs', 'INSERT, UPDATE, DELETE, TRUNCATE')
       OR (v_role <> 'authenticated' AND has_table_privilege(v_role, 'public.uber_trip_pull_runs', 'SELECT'))
       OR (v_role = 'authenticated' AND NOT has_table_privilege(v_role, 'public.uber_trip_pull_runs', 'SELECT')) THEN
      RAISE EXCEPTION 'uber trips pull self-check 9: % holds the wrong privileges on the run table', v_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.uber_trip_pull_runs'::regclass
                   AND t.tgname = 'refuse_read_only_context_write' AND t.tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.uber_trip_pull_runs'::regclass
                      AND t.tgname = 'record_support_write' AND t.tgenabled = 'O') THEN
    RAISE EXCEPTION 'uber trips pull self-check 9: the run table lacks a context trigger';
  END IF;

  CREATE TEMP TABLE _ut_probe_runs (LIKE public.uber_trip_pull_runs INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  FOREACH v_frag IN ARRAY ARRAY[
    $q$ (outcome) VALUES ('bogus') $q$,
    $q$ (outcome) VALUES ('imported') $q$,
    $q$ (detail) VALUES (repeat('x', 201)) $q$,
    $q$ (rows_inserted) VALUES (-1) $q$,
    $q$ (held_back) VALUES ('{"reason": "day_uploaded"}') $q$,
    $q$ (held_back) VALUES ('[{"reason": "other"}]') $q$,
    $q$ (held_back) VALUES ('[{"reason": "day_uploaded", "name": "Max Muster"}]') $q$,
    $q$ (held_back) VALUES ('[{"reason": 3}]') $q$,
    $q$ (held_back) VALUES ('["day_uploaded"]') $q$,
    $q$ (held_back) VALUES ('[{}]') $q$] LOOP
    v_refused := false;
    BEGIN
      EXECUTE 'INSERT INTO _ut_probe_runs (company_id, day_key, occurrence_day, ' || btrim(substr(btrim(v_frag), 2, strpos(btrim(v_frag), ')') - 2)) || ') '
              || 'SELECT gen_random_uuid(), DATE ''2026-12-01'', DATE ''2026-12-02'', '
              || btrim(substr(btrim(v_frag), strpos(btrim(v_frag), 'VALUES') + 6));
    EXCEPTION WHEN check_violation THEN v_refused := true;
    END;
    IF NOT v_refused THEN
      RAISE EXCEPTION 'uber trips pull self-check 9: the run table accepted %', v_frag;
    END IF;
  END LOOP;
  DROP TABLE _ut_probe_runs;

  -- 10. The exclusions are 20261202100000's, plus exactly the held_back of the new table.
  SELECT string_agg(b.tbl || '.' || b.col, ', ') INTO v_frag
    FROM _ut_exclusions_before b
   WHERE NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                      WHERE e.tbl::text = b.tbl AND e.col::text = b.col AND e.reason = b.reason);
  IF v_frag IS NOT NULL THEN
    RAISE EXCEPTION 'uber trips pull self-check 10: the exclusions lost or changed %', v_frag;
  END IF;
  SELECT string_agg(e.tbl::text || '.' || e.col::text, ', ') INTO v_frag
    FROM app_private.driver_reference_json_exclusions() e
   WHERE NOT EXISTS (SELECT 1 FROM _ut_exclusions_before b WHERE b.tbl = e.tbl::text AND b.col = e.col::text);
  IF v_frag IS NOT NULL AND v_frag <> 'uber_trip_pull_runs.held_back' THEN
    RAISE EXCEPTION 'uber trips pull self-check 10: the exclusions gained %, not exactly the new held_back', v_frag;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                  WHERE e.tbl = 'uber_trip_pull_runs' AND e.col = 'held_back') THEN
    RAISE EXCEPTION 'uber trips pull self-check 10: the new held_back is not excluded';
  END IF;
  DROP TABLE _ut_exclusions_before;

  -- 11. The row key accepts the pulled shape, refuses a malformed one.
  CREATE TEMP TABLE _ut_probe_keys (LIKE public.fahrtenbuch_trips INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  INSERT INTO _ut_probe_keys (company_id, import_id, trip_date, original_driver_name, assigned_driver_name,
                              source_row_key, source_row_key_basis, uber_trip_uuid)
  VALUES (gen_random_uuid(), gen_random_uuid(), DATE '2026-12-01', 'p', 'p',
          'uber_trip:11111111-1111-4111-8111-111111111111', 'uber_trip_uuid', '11111111-1111-4111-8111-111111111111');
  FOREACH v_frag IN ARRAY ARRAY['uber_trip:xyz', 'uber_trip:11111111-1111-4111-8111-111111111111 '] LOOP
    v_refused := false;
    BEGIN
      INSERT INTO _ut_probe_keys (company_id, import_id, trip_date, original_driver_name, assigned_driver_name,
                                  source_row_key, source_row_key_basis, uber_trip_uuid)
      VALUES (gen_random_uuid(), gen_random_uuid(), DATE '2026-12-01', 'p', 'p', v_frag, 'uber_trip_uuid', gen_random_uuid());
    EXCEPTION WHEN check_violation THEN v_refused := true;
    END;
    IF NOT v_refused THEN
      RAISE EXCEPTION 'uber trips pull self-check 11: the row key check accepted %', v_frag;
    END IF;
  END LOOP;
  v_refused := false;
  BEGIN
    INSERT INTO _ut_probe_keys (company_id, import_id, trip_date, original_driver_name, assigned_driver_name,
                                source_row_key, source_row_key_basis)
    VALUES (gen_random_uuid(), gen_random_uuid(), DATE '2026-12-01', 'p', 'p',
            'uber_trip:11111111-1111-4111-8111-111111111112', 'uber_trip_uuid');
  EXCEPTION WHEN check_violation THEN v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips pull self-check 11: a pulled row key with no uber_trip_uuid was accepted';
  END IF;
  DROP TABLE _ut_probe_keys;

  -- 12. imported_by stays required for an upload.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.fahrtenbuch_imports'::regclass
                   AND conname = 'fahrtenbuch_imports_imported_by_check')
     OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.fahrtenbuch_imports'::regclass
                  AND attname = 'imported_by' AND attnotnull) THEN
    RAISE EXCEPTION 'uber trips pull self-check 12: imported_by is not nullable-with-a-check';
  END IF;
END
$check$;
