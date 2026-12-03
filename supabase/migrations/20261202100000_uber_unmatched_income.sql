/*
  Uber earnings of earners Reidey cannot place are booked without a driver
  (owner, 02.12.2026).

  The owner's words: the earnings of drivers we deleted, who left us, are still
  in Uber's history; they must be pulled, without adding the drivers back.

  Until now Reidey sent only a name and a trip count for an earner it could not
  attribute to one of its drivers, so the day was recorded as a gap and the
  money was never booked. Reidey's next release sends that earner's four figures
  and its Uber driver uuid. This migration lets both writers book them:

  - Rows of such an earner are keyed `uber:<uuid>` (lower case, the uuid's
    characters only, `^uber:[a-z0-9-]{1,64}$`) in `income.source_driver_key`
    and stored under Reidey's spelling of the name, trimmed and with control
    characters turned into spaces. No driver is created, none is linked, and
    `partner_driver_links` is not touched. A name is never invented: an earner
    without a name or without a uuid is not booked and stays a recorded gap.
  - A driver key (Reidey's digits) still needs a confirmed link and is still
    stored under OUR drivers row's name. An `uber:` key never takes a driver:
    neither writer joins it to a link.
  - The take-along. When Reidey later places that earner (a driver is added
    back), the driver's rows carry the same uuid. Each writer then deletes the
    `uber:<uuid>` rows of the days it writes for that driver in the same
    transaction, so the day is never counted twice.

  What each part does:

    1. `uber_pull_runs.unmatched` may mark an earner `booked: true`; its CHECK
       becomes a closed shape and `uber_pull_note_unmatched` stores the mark.
    2. `held_back` gains the reason `driver_rows_unreported` (below).
    3. The driver delete guard's exclusion of `held_back` is reworded: the
       column now also names earners. Every other row is carried character for
       character; self-check 3 compares the two sets.
    4. `income_uber_day_sync` (the nightly writer) is restated from
       20261130110000. `p_reported` also takes objects: a driver id with the
       Uber uuid Reidey gave it, or an `uber:` key with the name its rows carry.
       A plain string is read exactly as before.
    5. `income_import_uber` (the Umsätze button and the history button in the
       browser) is restated from 20261014100000 with 20261016170000's amount
       clause: it takes `uber:` rows and a driver row's Uber uuid.

  Two rules that keep a day from being counted twice:

  - The take-along above, in both writers. A driver whose day is held back
    (`week_imported`, `manual_rows`) deletes nothing, and an unlinked driver
    is not written at all, so neither takes anything along.
  - An earner is held back as `driver_rows_unreported` (the nightly writer) or
    refused as `unmatched_day_has_driver_rows` (the button) when Uber rows of a
    driver Reidey does not report for that day are stored: that driver may be
    the earner Reidey no longer places, and both would be counted.

  Backward compatible, so no SCHEMA_EPOCH bump: the previous release's edge
  functions send plain strings and rows without a name, which both writers read
  as before, and a run note without `booked` is a gap as before. Rolling the
  code back leaves the restated functions in place, and they serve it unchanged.
*/

-- --- 1. The unmatched earners of a run may be marked booked ----------------

-- `unmatched` holds names and trip counts, never an id. It was closed only to
-- "an array of at most 200"; it gains a key, so its shape is closed here: each
-- element an object with exactly `name` (a string), `trips` (a number or null)
-- and, when present, `booked` (true, never false). A CHECK whose expression is
-- NULL lets the row through, so the tests run in a CASE in which every branch
-- is a plain true or false (held_back's pattern). The driver delete guard keeps
-- searching the column.
ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_unmatched_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_unmatched_check CHECK (
    CASE
      WHEN jsonb_typeof(unmatched) <> 'array' THEN false
      WHEN jsonb_array_length(unmatched) > 200 THEN false
      WHEN jsonb_path_exists(unmatched, 'strict $[*] ? (@.type() != "object")') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*].keyvalue() ? (@.key != "name" && @.key != "trips" && @.key != "booked")') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*] ? (!exists(@.name) || !exists(@.trips))') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*] ? (@.name.type() != "string")') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*] ? (@.trips.type() != "number" && @.trips.type() != "null")') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*] ? (exists(@.booked) && @.booked.type() != "boolean")') THEN false
      WHEN jsonb_path_exists(unmatched, 'lax $[*] ? (exists(@.booked) && @.booked == false)') THEN false
      ELSE true
    END);

COMMENT ON COLUMN public.uber_pull_runs.unmatched IS
  'The Uber earners Reidey could not place on this day: [{name, trips[, booked]}]. booked: true when their earnings were written in this run without a driver (income.source_driver_key uber:<uuid>, 20261202100000); without it no earnings arrived for them and none were written, which makes the day a gap. Written by uber_pull_note_unmatched before the day is written. Names, never an id.';

CREATE OR REPLACE FUNCTION public.uber_pull_note_unmatched(p_run_id uuid, p_unmatched jsonb)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_clean jsonb;
  v_rows  integer;
BEGIN
  IF p_run_id IS NULL OR p_unmatched IS NULL OR jsonb_typeof(p_unmatched) <> 'array'
     OR jsonb_array_length(p_unmatched) > 200 THEN
    RAISE EXCEPTION 'uber_pull_note_unmatched: a run and an array of at most 200 are required'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_unmatched) e
     WHERE NOT (
       jsonb_typeof(e) = 'object'
       AND jsonb_typeof(e->'name') = 'string'
       AND length(btrim(e->>'name')) BETWEEN 1 AND 100
       AND (e->'trips' IS NULL OR jsonb_typeof(e->'trips') = 'null'
            OR (jsonb_typeof(e->'trips') = 'number' AND e->>'trips' ~ '^[0-9]{1,9}$'))
       -- 20261202100000: an earner booked without a driver is marked true;
       -- anything else under the key is a malformed entry, not "not booked".
       AND (e->'booked' IS NULL OR e->'booked' = 'true'::jsonb)
     )
  ) THEN
    RAISE EXCEPTION 'uber_pull_note_unmatched: an entry is malformed' USING ERRCODE = '22023';
  END IF;

  -- Rebuilt from the known keys, so nothing else a caller sends is stored.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'name', regexp_replace(btrim(e->>'name'), '[[:cntrl:]]', ' ', 'g'),
           'trips', CASE WHEN jsonb_typeof(e->'trips') = 'number' THEN (e->>'trips')::integer END)
           || CASE WHEN e->'booked' = 'true'::jsonb THEN '{"booked": true}'::jsonb ELSE '{}'::jsonb END
         ORDER BY ord), '[]'::jsonb)
    INTO v_clean
    FROM jsonb_array_elements(p_unmatched) WITH ORDINALITY AS t(e, ord);

  UPDATE public.uber_pull_runs
     SET unmatched = v_clean
   WHERE id = p_run_id AND settled_at IS NULL;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END $fn$;

COMMENT ON FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) IS
  'Records the earners Reidey could not place on an OPEN claim, before the day is written; booked: true marks one whose earnings are written without a driver (20261202100000). Answers false for a settled or unknown claim. service_role only.';

-- --- 2. held_back: an earner held for a driver Reidey no longer reports -----

ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_held_back_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_held_back_check CHECK (
    CASE
      WHEN jsonb_typeof(held_back) <> 'array' THEN false
      WHEN jsonb_array_length(held_back) > 500 THEN false
      WHEN jsonb_path_exists(held_back, 'strict $[*] ? (@.type() != "object")') THEN false
      WHEN jsonb_path_exists(held_back, 'lax $[*].keyvalue() ? (@.key != "name" && @.key != "reason")') THEN false
      WHEN jsonb_path_exists(held_back, 'lax $[*] ? (!exists(@.name) || !exists(@.reason))') THEN false
      WHEN jsonb_path_exists(held_back, 'lax $[*] ? (@.name.type() != "string" || @.reason.type() != "string")') THEN false
      WHEN jsonb_path_exists(held_back, 'lax $[*] ? (@.reason != "week_imported" && @.reason != "manual_rows" && @.reason != "driver_rows_unreported")') THEN false
      ELSE true
    END);

COMMENT ON COLUMN public.uber_pull_runs.held_back IS
  'Drivers and earners the daily sync left untouched on purpose: [{name, reason}], reason week_imported (the day lies inside an Uber row covering several days), manual_rows (hand-typed income under that name in that business week) or driver_rows_unreported (an earner booked without a driver, on a day holding Uber rows of a driver Reidey did not report; 20261202100000). Our drivers row''s name for a driver, Reidey''s for an earner; never an amount and never an id, which uber_pull_runs_held_back_check enforces and the driver delete guard relies on.';

-- --- 3. The exclusion of held_back is reworded -----------------------------

/*
  `held_back` now also names an earner booked without a driver. It still holds
  a name and a reason and never an id, so the driver delete guard still need
  not search it. Restated with every row of 20261130110000 character for
  character except that one reason; self-check 3 compares the two sets.
*/
-- Not ON COMMIT DROP: the RLS kit applies a migration statement by statement,
-- each in its own transaction. The self-check drops it.
DO $$
BEGIN
  CREATE TEMP TABLE _un_exclusions_before AS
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
     'as rows_json')
  ) AS v(tbl, col, reason);
END;
$$;

REVOKE ALL ON FUNCTION app_private.driver_reference_json_exclusions() FROM PUBLIC, anon, authenticated, service_role;

-- --- 4. The nightly writer books an earner without a driver -----------------

CREATE OR REPLACE FUNCTION public.income_uber_day_sync(
  p_run_id   uuid,
  p_rows     jsonb,
  p_reported jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_partner CONSTANT text := 'reidey';
  c_source  CONSTANT text := 'uber';
  v_run       public.uber_pull_runs%ROWTYPE;
  v_company   uuid;
  v_day       date;
  v_monday    date;
  v_entries   jsonb;
  v_keys      text[];
  v_changed   text[];
  v_along     text[];
  v_held      jsonb;
  v_unbooked  integer;
  v_expected  integer;
  v_inserted  integer := 0;
  v_booked    integer := 0;
  v_deleted   integer := 0;
  v_taken     integer := 0;
  v_outcome   text;
  v_state     text;
  v_hint      text;
BEGIN
  -- Everything below runs in this block, so a refusal raised ANYWHERE in it,
  -- after the delete included, is turned into a return value by the handler at
  -- the end and the block's writes are rolled back with it.
  BEGIN
    IF p_run_id IS NULL THEN
      RAISE EXCEPTION 'a run is required' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    SELECT * INTO v_run FROM public.uber_pull_runs r WHERE r.id = p_run_id FOR UPDATE;
    IF NOT FOUND OR v_run.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'the run is not open' USING ERRCODE = '22023', HINT = 'run_not_open';
    END IF;
    IF v_run.pass <> 'daily' THEN
      RAISE EXCEPTION 'not a daily claim' USING ERRCODE = '22023', HINT = 'wrong_pass';
    END IF;
    v_company := v_run.company_id;
    v_day     := v_run.day_key;
    v_monday  := date_trunc('week', v_day::timestamp)::date;

    IF NOT EXISTS (
      SELECT 1 FROM public.companies c
       WHERE c.id = v_company
         AND c.approval_status = 'approved'
         AND c.status = 'active'
         AND c.subscription_status = 'active'
         AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
    ) THEN
      RAISE EXCEPTION 'the company is not active' USING ERRCODE = '42501', HINT = 'company_blocked';
    END IF;

    IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 2000
       OR p_reported IS NULL OR jsonb_typeof(p_reported) <> 'array'
       OR jsonb_array_length(p_reported) = 0 OR jsonb_array_length(p_reported) > 2000 THEN
      RAISE EXCEPTION 'invalid rows' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    -- A reported entry is one of three shapes (20261202100000):
    --   "4711"                                     a Reidey driver id, as before;
    --   {"key": "4711", "uber_driver_uuid": "u-1"}  the same, with the Uber
    --                                              uuid Reidey gave the driver;
    --   {"key": "uber:u-1", "name": "..."}         an earner Reidey could not
    --                                              place, booked under that name.
    -- Each branch is coalesced, so a missing member refuses rather than passes.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_reported) k
       WHERE NOT CASE
         WHEN jsonb_typeof(k) = 'string' THEN coalesce((k #>> '{}') ~ '^[0-9]{1,18}$', false)
         WHEN jsonb_typeof(k) <> 'object' THEN false
         WHEN (k - 'key' - 'uber_driver_uuid') = '{}'::jsonb THEN coalesce(
                jsonb_typeof(k->'key') = 'string' AND k->>'key' ~ '^[0-9]{1,18}$'
                AND jsonb_typeof(k->'uber_driver_uuid') = 'string'
                AND k->>'uber_driver_uuid' ~ '^[a-z0-9-]{1,64}$', false)
         WHEN (k - 'key' - 'name') = '{}'::jsonb THEN coalesce(
                jsonb_typeof(k->'key') = 'string' AND k->>'key' ~ '^uber:[a-z0-9-]{1,64}$'
                AND jsonb_typeof(k->'name') = 'string'
                AND length(btrim(k->>'name')) BETWEEN 1 AND 100, false)
         ELSE false
       END
    ) THEN
      RAISE EXCEPTION 'a reported driver is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    -- One record per key: the key, the driver's uuid (or NULL), the earner's
    -- name as it is stored (or NULL). Identical entries collapse.
    SELECT coalesce(jsonb_agg(DISTINCT jsonb_build_object(
             'key',  CASE WHEN jsonb_typeof(k) = 'string' THEN k #>> '{}' ELSE k->>'key' END,
             'uuid', CASE WHEN jsonb_typeof(k) = 'object' THEN k->>'uber_driver_uuid' END,
             'name', CASE WHEN jsonb_typeof(k) = 'object' AND k->>'key' ~ '^uber:[a-z0-9-]{1,64}$'
                          THEN regexp_replace(btrim(k->>'name'), '[[:cntrl:]]', ' ', 'g') END)), '[]'::jsonb)
      INTO v_entries
      FROM jsonb_array_elements(p_reported) k;

    -- A key reported twice in two ways, a uuid two drivers share, or the same
    -- Uber account reported as a driver and as an earner: which rows belong to
    -- whom is unknown, so nothing is written.
    IF EXISTS (SELECT 1 FROM jsonb_to_recordset(v_entries) AS r(key text, uuid text, name text)
                GROUP BY r.key HAVING count(*) > 1)
       OR EXISTS (SELECT 1 FROM jsonb_to_recordset(v_entries) AS r(key text, uuid text, name text)
                   WHERE r.uuid IS NOT NULL GROUP BY r.uuid HAVING count(*) > 1)
       OR EXISTS (SELECT 1 FROM jsonb_to_recordset(v_entries) AS a(key text, uuid text, name text)
                    JOIN jsonb_to_recordset(v_entries) AS b(key text, uuid text, name text)
                      ON b.key = 'uber:' || a.uuid) THEN
      RAISE EXCEPTION 'reported drivers disagree' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    -- The row shape of the system writer, the amount clause of 20261016170000
    -- included: a figure below zero for umsatz, aktionen and trinkgeld only.
    -- A driver's row carries no name (ours is read through the link); an
    -- earner's row carries the name it is stored under.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE NOT (
         jsonb_typeof(e) = 'object'
         AND CASE
               WHEN e->>'external_driver_id' ~ '^[0-9]{1,18}$' THEN e->'driver_name' IS NULL
               WHEN e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$'
                 THEN coalesce(jsonb_typeof(e->'driver_name') = 'string', false)
               ELSE false
             END
         AND e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld', 'bargeld')
         AND jsonb_typeof(e->'amount') = 'string'
         AND (e->>'amount' ~ '^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$'
              OR (e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld')
                  AND e->>'amount' ~ '^-(0\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\.[0-9]{1,2})?)$'))
         AND e->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         AND e->>'period_start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         AND e->>'period_end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
         AND e->>'week' ~ '^[1-5]$'
         AND length(coalesce(e->>'description', '')) BETWEEN 1 AND 200
         AND (e->'trip_count' IS NULL OR jsonb_typeof(e->'trip_count') = 'null'
              OR e->>'trip_count' ~ '^[0-9]{1,9}$')
       )
    ) THEN
      RAISE EXCEPTION 'a row is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    -- A row must belong to a reported key (an earner's under the reported
    -- name), and each type once per key.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE NOT EXISTS (
         SELECT 1 FROM jsonb_to_recordset(v_entries) AS r(key text, uuid text, name text)
          WHERE r.key = e->>'external_driver_id'
            AND (r.name IS NULL
                 OR r.name = regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g')))
    ) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       GROUP BY e->>'external_driver_id', e->>'type' HAVING count(*) > 1
    ) THEN
      RAISE EXCEPTION 'rows and reported drivers disagree' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    BEGIN
      -- One operating day: the claim's day and no other.
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_rows) e
         WHERE (e->>'period_start')::date <> v_day
            OR (e->>'period_end')::date   <> v_day
            OR (e->>'date')::date         <> v_day
      ) THEN
        RAISE EXCEPTION 'a row is not the claimed day' USING ERRCODE = '22023', HINT = 'wrong_day';
      END IF;
    EXCEPTION
      WHEN invalid_datetime_format OR datetime_field_overflow THEN
        RAISE EXCEPTION 'a date is not a date' USING ERRCODE = '22023', HINT = 'invalid_request';
    END;

    -- The human path's own key, so a button import and a morning sync of one
    -- company never interleave.
    PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_company::text, 0));

    -- A row for a driver with no confirmed link is refused. Since 20261130110000
    -- the job sends no such row: it records the earner on the run first
    -- (uber_pull_note_unlinked) and writes the linked drivers, so this refusal
    -- is reached only when a link is taken apart between the job's read and
    -- this write. An earner's `uber:` row needs no link and never takes one.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$'
         AND NOT EXISTS (
         SELECT 1
           FROM public.partner_driver_links l
           JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
          WHERE l.company_id = v_company AND l.partner = c_partner
            AND l.external_driver_id = e->>'external_driver_id' AND l.status = 'linked')
    ) THEN
      RAISE EXCEPTION 'some drivers have no confirmed link'
        USING ERRCODE = '22023', HINT = 'driver_not_linked';
    END IF;

    -- Judge every linked driver Reidey reported who has something for this
    -- day: new rows, stored ones, or (20261202100000) rows booked earlier
    -- without a driver under the Uber uuid Reidey now gives it. A reported
    -- driver with none of these has nothing to sync and is not listed. An
    -- unlinked reported driver with no rows is ignored: rows keyed to a link
    -- that was taken apart are not ours to move.
    --
    -- Judge every earner booked without a driver the same way, under the name
    -- Reidey reported. One is also held back when Uber rows of a driver Reidey
    -- did not report today cover the day: that driver may be the earner Reidey
    -- no longer places, and a driver it does not report is never touched, so
    -- booking the earner would count the day twice.
    WITH reported AS (
      SELECT r.key, r.uuid, r.name
        FROM jsonb_to_recordset(v_entries) AS r(key text, uuid text, name text)
    ),
    linked AS (
      SELECT r.key, d.name, r.uuid
        FROM reported r
        JOIN public.partner_driver_links l
          ON l.company_id = v_company AND l.partner = c_partner
         AND l.external_driver_id = r.key AND l.status = 'linked'
        JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
       WHERE r.key ~ '^[0-9]{1,18}$'
         AND (p_rows @> jsonb_build_array(jsonb_build_object('external_driver_id', r.key))
          OR EXISTS (
               SELECT 1 FROM public.income i
                WHERE i.company_id = v_company AND i.source = c_source
                  AND i.source_driver_key = r.key
                  AND i.source_period_start = v_day AND i.source_period_end = v_day)
          OR EXISTS (
               SELECT 1 FROM public.income i
                WHERE i.company_id = v_company AND i.source = c_source
                  AND i.source_driver_key = 'uber:' || r.uuid
                  AND i.source_period_start = v_day AND i.source_period_end = v_day))
    ),
    earners AS (
      SELECT r.key, r.name, NULL::text AS uuid
        FROM reported r
       WHERE r.key ~ '^uber:[a-z0-9-]{1,64}$'
         AND (p_rows @> jsonb_build_array(jsonb_build_object('external_driver_id', r.key))
          OR EXISTS (
               SELECT 1 FROM public.income i
                WHERE i.company_id = v_company AND i.source = c_source
                  AND i.source_driver_key = r.key
                  AND i.source_period_start = v_day AND i.source_period_end = v_day))
    ),
    judged AS (
      SELECT k.key, k.name, k.uuid, k.earner,
             CASE
               WHEN EXISTS (
                 SELECT 1 FROM public.income i
                  WHERE i.company_id = v_company AND i.source = c_source
                    AND i.source_driver_key = k.key
                    AND i.source_period_start <> i.source_period_end
                    AND i.source_period_start <= v_day AND i.source_period_end >= v_day)
                 THEN 'week_imported'
               WHEN EXISTS (
                 SELECT 1 FROM public.income i
                  WHERE i.company_id = v_company AND i.source IS NULL
                    AND lower(btrim(i.driver_name)) = lower(btrim(k.name))
                    AND i.date BETWEEN v_monday AND v_monday + 6)
                 THEN 'manual_rows'
               WHEN k.earner AND EXISTS (
                 SELECT 1 FROM public.income i
                  WHERE i.company_id = v_company AND i.source = c_source
                    AND i.source_driver_key ~ '^[0-9]{1,18}$'
                    AND i.source_period_start <= v_day AND i.source_period_end >= v_day
                    AND NOT EXISTS (SELECT 1 FROM reported r WHERE r.key = i.source_driver_key))
                 THEN 'driver_rows_unreported'
             END AS held
        FROM (SELECT l.key, l.name, l.uuid, false AS earner FROM linked l
              UNION ALL
              SELECT e.key, e.name, e.uuid, true AS earner FROM earners e) k
    )
    SELECT coalesce(array_agg(j.key ORDER BY j.key) FILTER (WHERE j.held IS NULL), ARRAY[]::text[]),
           coalesce(jsonb_agg(jsonb_build_object('name', j.name, 'reason', j.held) ORDER BY j.name, j.key)
                      FILTER (WHERE j.held IS NOT NULL), '[]'::jsonb),
           coalesce(array_agg('uber:' || j.uuid ORDER BY j.uuid)
                      FILTER (WHERE j.held IS NULL AND NOT j.earner AND j.uuid IS NOT NULL), ARRAY[]::text[])
      INTO v_keys, v_held, v_along
      FROM judged j;

    -- A key changed when the stored set of (type, amount, trip count) of the
    -- day differs from the new one in either direction; for an earner the
    -- name it is stored under counts too, so Reidey's corrected spelling is
    -- written. EXCEPT compares NULLs as equal, which is what a missing trip
    -- count needs.
    WITH incoming AS (
      SELECT e->>'external_driver_id' AS key, e->>'type' AS type,
             (e->>'amount')::numeric(12,2) AS amount,
             CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END AS trip_count,
             CASE WHEN e->>'external_driver_id' ~ '^uber:'
                  THEN regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g') END AS nm
        FROM jsonb_array_elements(p_rows) e
    ),
    stored AS (
      SELECT i.source_driver_key AS key, i.type, i.amount, i.trip_count,
             CASE WHEN i.source_driver_key ~ '^uber:' THEN i.driver_name END AS nm
        FROM public.income i
       WHERE i.company_id = v_company AND i.source = c_source
         AND i.source_period_start = v_day AND i.source_period_end = v_day
         AND i.source_driver_key = ANY (v_keys)
    )
    SELECT coalesce(array_agg(k ORDER BY k), ARRAY[]::text[]) INTO v_changed
      FROM unnest(v_keys) AS k
     WHERE EXISTS (SELECT s.type, s.amount, s.trip_count, s.nm FROM stored s WHERE s.key = k
                   EXCEPT
                   SELECT n.type, n.amount, n.trip_count, n.nm FROM incoming n WHERE n.key = k)
        OR EXISTS (SELECT n.type, n.amount, n.trip_count, n.nm FROM incoming n WHERE n.key = k
                   EXCEPT
                   SELECT s.type, s.amount, s.trip_count, s.nm FROM stored s WHERE s.key = k);

    BEGIN
      -- Only the changed keys' single-day Uber rows of this day, of this
      -- company. Never a row covering several days, never a hand-typed row.
      DELETE FROM public.income i
       WHERE i.company_id = v_company
         AND i.source = c_source
         AND i.source_period_start = v_day
         AND i.source_period_end = v_day
         AND i.source_driver_key = ANY (v_changed);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;

      -- The take-along: a linked driver judged and not held, carrying an Uber
      -- uuid, takes this day's rows booked earlier without a driver under that
      -- uuid with it, whether or not its own figures changed. Its own rows say
      -- the same earnings now, and both would be counted.
      DELETE FROM public.income i
       WHERE i.company_id = v_company
         AND i.source = c_source
         AND i.source_period_start = v_day
         AND i.source_period_end = v_day
         AND i.source_driver_key = ANY (v_along);
      GET DIAGNOSTICS v_taken = ROW_COUNT;
      v_deleted := v_deleted + v_taken;

      INSERT INTO public.income
             (description, amount, type, driver_name, date, week, trip_count, company_id,
              source, source_period_start, source_period_end, source_driver_key)
      SELECT e->>'description', (e->>'amount')::numeric(12,2), e->>'type',
             d.name,   -- OUR row's name, character for character
             v_day, (e->>'week')::integer,
             CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END,
             v_company, c_source, v_day, v_day, e->>'external_driver_id'
        FROM jsonb_array_elements(p_rows) e
        JOIN public.partner_driver_links l
          ON l.company_id = v_company AND l.partner = c_partner
         AND l.external_driver_id = e->>'external_driver_id' AND l.status = 'linked'
        JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
       WHERE e->>'external_driver_id' = ANY (v_changed)
         AND e->>'external_driver_id' ~ '^[0-9]{1,18}$';
      GET DIAGNOSTICS v_inserted = ROW_COUNT;

      -- An earner's rows: Reidey's name, no driver, no link.
      INSERT INTO public.income
             (description, amount, type, driver_name, date, week, trip_count, company_id,
              source, source_period_start, source_period_end, source_driver_key)
      SELECT e->>'description', (e->>'amount')::numeric(12,2), e->>'type',
             regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g'),
             v_day, (e->>'week')::integer,
             CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END,
             v_company, c_source, v_day, v_day, e->>'external_driver_id'
        FROM jsonb_array_elements(p_rows) e
       WHERE e->>'external_driver_id' = ANY (v_changed)
         AND e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$';
      GET DIAGNOSTICS v_booked = ROW_COUNT;
      v_inserted := v_inserted + v_booked;
    EXCEPTION
      WHEN unique_violation THEN
        RAISE EXCEPTION 'this day was already imported' USING ERRCODE = '23505', HINT = 'already_imported';
    END;

    SELECT count(*) INTO v_expected
      FROM jsonb_array_elements(p_rows) e
     WHERE e->>'external_driver_id' = ANY (v_changed);
    IF v_inserted <> v_expected THEN
      -- The join dropped a row: a link that vanished mid-call. Nothing stays.
      RAISE EXCEPTION 'some drivers have no confirmed link'
        USING ERRCODE = '22023', HINT = 'driver_not_linked';
    END IF;

    -- An unmatched earner is a gap unless it was booked: marked so on the run
    -- AND reported here as an earner under the same name. A note without the
    -- mark, which is every note of the previous release, is a gap as before.
    SELECT count(*) INTO v_unbooked
      FROM jsonb_array_elements(v_run.unmatched) n
     WHERE NOT (coalesce(n->'booked' = 'true'::jsonb, false)
                AND EXISTS (SELECT 1 FROM jsonb_to_recordset(v_entries) AS r(key text, uuid text, name text)
                             WHERE r.key ~ '^uber:[a-z0-9-]{1,64}$' AND r.name = n->>'name'));

    v_outcome := CASE
      WHEN v_unbooked + jsonb_array_length(v_run.skipped)
           + jsonb_array_length(v_run.unlinked) > 0 THEN 'imported_with_gap'
      WHEN v_inserted + v_deleted > 0 THEN 'imported'
      ELSE 'unchanged'
    END;

    -- Settled in the transaction that wrote the rows.
    UPDATE public.uber_pull_runs
       SET outcome = v_outcome, settled_at = now(),
           rows_written = v_inserted, rows_deleted = v_deleted,
           driver_count = cardinality(v_keys), held_back = v_held
     WHERE id = v_run.id;

    RETURN jsonb_build_object(
      'ok', true, 'outcome', v_outcome,
      'inserted', v_inserted, 'deleted', v_deleted,
      'changed_drivers', cardinality(v_changed),
      'unchanged_drivers', cardinality(v_keys) - cardinality(v_changed),
      'held_back', jsonb_array_length(v_held));
  EXCEPTION
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_hint = PG_EXCEPTION_HINT;
      -- Only the refusals raised above become values. Anything else is a
      -- defect and propagates; the message text is never returned.
      IF v_state NOT IN ('22023', '23505', '42501') OR coalesce(v_hint, '') = '' THEN
        RAISE;
      END IF;
      RETURN jsonb_build_object('ok', false, 'reason', v_hint);
  END;
END $fn$;

COMMENT ON FUNCTION public.income_uber_day_sync(uuid, jsonb, jsonb) IS
  'The nightly writer of one company''s Uber day. Rewrites only the changed drivers'' single-day rows, holds back a week imported as one row or one with hand-typed income, and books an earner Reidey could not place under uber:<uuid> with Reidey''s name, no driver and no link; a driver carrying that uuid later takes those rows of the day with it (20261202100000). service_role only. Refusals are return values.';

-- --- 5. The button's writer books an earner without a driver ----------------

CREATE OR REPLACE FUNCTION public.income_import_uber(p_rows jsonb, p_replace boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_partner CONSTANT text := 'reidey';
  c_source  CONSTANT text := 'uber';
  v_company  uuid := public.get_active_company_id();
  v_member   uuid;
  v_unlinked text;
  v_inserted integer;
  v_booked   integer := 0;
  v_drivers  integer;
  v_deleted  integer := 0;
  v_taken    integer := 0;
BEGIN
  IF v_company IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  SELECT up.company_id INTO v_member
    FROM public.user_profiles up WHERE up.user_id = auth.uid();
  IF v_member IS DISTINCT FROM v_company THEN
    RAISE EXCEPTION 'a platform session imports nothing'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;

  IF NOT public.current_role_permits('income', true) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  IF p_replace IS NULL THEN
    RAISE EXCEPTION 'invalid replace flag' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR jsonb_array_length(p_rows) = 0 OR jsonb_array_length(p_rows) > 2000 THEN
    RAISE EXCEPTION 'invalid rows' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- Every element must have exactly the shape the browser builds. Regexes first,
  -- casts after, so a malformed value is a refusal and not a stray cast error.
  -- A driver's row may carry the Uber uuid Reidey gave the driver and never a
  -- name (ours is read through the link). An earner's row (`uber:<uuid>`,
  -- 20261202100000) carries the name it is stored under and covers one day.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT (
       jsonb_typeof(e) = 'object'
       AND CASE
             WHEN e->>'external_driver_id' ~ '^[0-9]{1,18}$' THEN
               e->'driver_name' IS NULL
               AND (e->'uber_driver_uuid' IS NULL
                    OR coalesce(jsonb_typeof(e->'uber_driver_uuid') = 'string'
                                AND e->>'uber_driver_uuid' ~ '^[a-z0-9-]{1,64}$', false))
             WHEN e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$' THEN
               e->'uber_driver_uuid' IS NULL
               AND coalesce(jsonb_typeof(e->'driver_name') = 'string'
                            AND length(btrim(e->>'driver_name')) BETWEEN 1 AND 100
                            AND e->>'period_start' = e->>'period_end'
                            AND e->>'date' = e->>'period_start', false)
             ELSE false
           END
       AND e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld', 'bargeld')
       AND jsonb_typeof(e->'amount') = 'string'
       AND (e->>'amount' ~ '^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$'
         OR (e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld')
             AND e->>'amount' ~ '^-(0\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\.[0-9]{1,2})?)$'))
       AND e->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'week' ~ '^[1-5]$'
       AND length(coalesce(e->>'description', '')) BETWEEN 1 AND 200
       AND (e->'trip_count' IS NULL OR jsonb_typeof(e->'trip_count') = 'null'
            OR e->>'trip_count' ~ '^[0-9]{1,9}$')
     )
  ) THEN
    RAISE EXCEPTION 'a row is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- One name per earner and at most one uuid per driver; no uuid on two
  -- drivers; and no Uber account both as a driver and as an earner.
  -- Otherwise which rows belong to whom is unknown, and nothing is written.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     GROUP BY e->>'external_driver_id'
    HAVING count(DISTINCT regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g')) > 1
        OR count(DISTINCT e->>'uber_driver_uuid') > 1
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE e->>'uber_driver_uuid' IS NOT NULL
     GROUP BY e->>'uber_driver_uuid' HAVING count(DISTINCT e->>'external_driver_id') > 1
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) a
      JOIN jsonb_array_elements(p_rows) b ON b->>'external_driver_id' = 'uber:' || (a->>'uber_driver_uuid')
  ) THEN
    RAISE EXCEPTION 'drivers and earners disagree' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- One import per company at a time, so the overlap check below cannot be
  -- passed by two calls together. The unique index is the backstop.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_company::text, 0));

  -- Resolved from the CONFIRMED link; one unlinked driver stops the whole call.
  -- An earner's `uber:` key needs no link and never takes one.
  SELECT string_agg(k.key, ',' ORDER BY k.key) INTO v_unlinked
    FROM (SELECT DISTINCT e->>'external_driver_id' AS key FROM jsonb_array_elements(p_rows) e
           WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$') k
   WHERE NOT EXISTS (
     SELECT 1
       FROM public.partner_driver_links l
       JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
      WHERE l.company_id = v_company AND l.partner = c_partner
        AND l.external_driver_id = k.key AND l.status = 'linked'
   );
  IF v_unlinked IS NOT NULL THEN
    RAISE EXCEPTION 'some drivers have no confirmed link'
      USING ERRCODE = '22023', HINT = 'driver_not_linked', DETAIL = v_unlinked;
  END IF;

  BEGIN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE (e->>'period_start')::date > (e->>'period_end')::date
          OR (e->>'period_end')::date - (e->>'period_start')::date > 6
          OR (e->>'date')::date NOT BETWEEN (e->>'period_start')::date AND (e->>'period_end')::date
    ) THEN
      RAISE EXCEPTION 'a period is not inside one week' USING ERRCODE = '22023', HINT = 'invalid_period';
    END IF;

    -- An earner's day that holds Uber rows of a driver this payload says
    -- nothing about for that day: that driver may be the earner Reidey no
    -- longer places, and both would be counted. The browser leaves such an
    -- earner out before it sends; this is the backstop, and it refuses the
    -- whole call.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
        JOIN public.income i
          ON i.company_id = v_company AND i.source = c_source
         AND i.source_driver_key ~ '^[0-9]{1,18}$'
         AND i.source_period_start <= (e->>'date')::date
         AND i.source_period_end   >= (e->>'date')::date
       WHERE e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$'
         AND NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(p_rows) x
            WHERE x->>'external_driver_id' = i.source_driver_key
              AND (x->>'period_start')::date <= (e->>'date')::date
              AND (x->>'period_end')::date   >= (e->>'date')::date)
    ) THEN
      RAISE EXCEPTION 'a driver''s rows cover the day of an earner'
        USING ERRCODE = '22023', HINT = 'unmatched_day_has_driver_rows';
    END IF;

    -- Replace mode: the previous Uber rows for the (driver, week start) pairs
    -- this payload is about go first.
    --
    -- DELIBERATELY NOT KEYED ON `type`, although the unique index is. One pull
    -- writes one row per driver per type per week, so a week's rows are one
    -- artefact; a correction that drops a type -- tips fall to zero, so the new
    -- payload carries no `trinkgeld` row -- would otherwise leave the old tip
    -- standing beside corrected figures, and then the overlap check below would
    -- refuse the whole call and the operator would have no way through. That is
    -- the exact wall this mode exists to remove (owner, 14.10.2026: pulled
    -- twice, 400 EUR then a corrected 500 EUR, "the new one only").
    --
    -- The company is the function's own, the source is its own constant, and a
    -- driver key counts only through the confirmed link below; an earner's key
    -- is its own `uber:` key. Nothing here can match a row whose source is
    -- absent.
    IF p_replace THEN
      DELETE FROM public.income i
       USING (SELECT DISTINCT e->>'external_driver_id' AS driver_key,
                              (e->>'period_start')::date AS period_start
                FROM jsonb_array_elements(p_rows) e
                JOIN public.partner_driver_links l
                  ON l.company_id = v_company AND l.partner = c_partner
                 AND l.external_driver_id = e->>'external_driver_id' AND l.status = 'linked'
                JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
               WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$'
              UNION
              SELECT DISTINCT e->>'external_driver_id', (e->>'period_start')::date
                FROM jsonb_array_elements(p_rows) e
               WHERE e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$') k
       WHERE i.company_id = v_company
         AND i.source = c_source
         AND i.source_driver_key = k.driver_key
         AND i.source_period_start = k.period_start;
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
    END IF;

    -- The take-along: a driver's rows carrying an Uber uuid take with them the
    -- single-day rows booked earlier without a driver under that uuid, inside
    -- the driver's period. Its own rows say the same earnings now. Always, not
    -- only in replace mode: the earner's rows are not this driver's.
    DELETE FROM public.income i
     USING (SELECT DISTINCT 'uber:' || (e->>'uber_driver_uuid') AS earner_key,
                            (e->>'period_start')::date AS period_start,
                            (e->>'period_end')::date AS period_end
              FROM jsonb_array_elements(p_rows) e
             WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$'
               AND e->>'uber_driver_uuid' IS NOT NULL) k
     WHERE i.company_id = v_company
       AND i.source = c_source
       AND i.source_driver_key = k.earner_key
       AND i.source_period_start = i.source_period_end
       AND i.source_period_start BETWEEN k.period_start AND k.period_end;
    GET DIAGNOSTICS v_taken = ROW_COUNT;

    -- A period that overlaps one already imported for the driver is the same
    -- days counted twice, whatever its start day says.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
        JOIN public.income i
          ON i.company_id = v_company AND i.source = c_source
         AND i.source_driver_key = e->>'external_driver_id'
         AND i.source_period_start <= (e->>'period_end')::date
         AND i.source_period_end   >= (e->>'period_start')::date
    ) THEN
      RAISE EXCEPTION 'this period was already imported' USING ERRCODE = '23505', HINT = 'already_imported';
    END IF;

    INSERT INTO public.income
           (description, amount, type, driver_name, date, week, trip_count, company_id,
            source, source_period_start, source_period_end, source_driver_key)
    SELECT e->>'description', (e->>'amount')::numeric(12,2), e->>'type',
           d.name,   -- OUR row's name, character for character
           (e->>'date')::date, (e->>'week')::integer,
           CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END,
           v_company, c_source,
           (e->>'period_start')::date, (e->>'period_end')::date, e->>'external_driver_id'
      FROM jsonb_array_elements(p_rows) e
      JOIN public.partner_driver_links l
        ON l.company_id = v_company AND l.partner = c_partner
       AND l.external_driver_id = e->>'external_driver_id' AND l.status = 'linked'
      JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
     WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$';
    GET DIAGNOSTICS v_inserted = ROW_COUNT;

    -- An earner's rows: Reidey's name, no driver, no link.
    INSERT INTO public.income
           (description, amount, type, driver_name, date, week, trip_count, company_id,
            source, source_period_start, source_period_end, source_driver_key)
    SELECT e->>'description', (e->>'amount')::numeric(12,2), e->>'type',
           regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g'),
           (e->>'date')::date, (e->>'week')::integer,
           CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END,
           v_company, c_source,
           (e->>'period_start')::date, (e->>'period_end')::date, e->>'external_driver_id'
      FROM jsonb_array_elements(p_rows) e
     WHERE e->>'external_driver_id' ~ '^uber:[a-z0-9-]{1,64}$';
    GET DIAGNOSTICS v_booked = ROW_COUNT;
    v_inserted := v_inserted + v_booked;
  EXCEPTION
    WHEN unique_violation THEN
      RAISE EXCEPTION 'this period was already imported' USING ERRCODE = '23505', HINT = 'already_imported';
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'a date is not a date' USING ERRCODE = '22023', HINT = 'invalid_request';
  END;

  IF v_inserted <> jsonb_array_length(p_rows) THEN
    -- The join dropped a row: a link that vanished mid-call. Nothing stays.
    RAISE EXCEPTION 'some drivers have no confirmed link'
      USING ERRCODE = '22023', HINT = 'driver_not_linked';
  END IF;

  SELECT count(DISTINCT e->>'external_driver_id') INTO v_drivers FROM jsonb_array_elements(p_rows) e;
  IF p_replace OR v_taken > 0 THEN
    RETURN jsonb_build_object('ok', true, 'inserted', v_inserted, 'drivers', v_drivers,
                              'deleted', v_deleted + v_taken);
  END IF;
  RETURN jsonb_build_object('ok', true, 'inserted', v_inserted, 'drivers', v_drivers);
END;
$$;

COMMENT ON FUNCTION public.income_import_uber(jsonb, boolean) IS
  'Writes the income rows of an Uber earnings import in one transaction. Takes '
  'only the partner''s driver id and resolves OUR driver''s name through the '
  'confirmed partner_driver_links row; one unlinked driver refuses the whole '
  'call. Books an earner Reidey could not place under uber:<uuid> with Reidey''s '
  'name and no driver, one day per row; a driver row carrying that uuid takes '
  'those rows of its period with it, and an earner''s day holding rows of a '
  'driver the payload does not cover is refused (unmatched_day_has_driver_rows; '
  '20261202100000). Refuses a period already imported (23505, already_imported). '
  'With p_replace it first deletes this company''s source = uber rows for exactly '
  'the (driver, week start) keys of the payload (never a hand-typed row); '
  'deleted is in the answer whenever rows went. Asks get_active_company_id() and '
  'current_role_permits(income, true) itself, and refuses a platform session. '
  'Refusals are HINT codes.';

-- --- 6. Ownership and privileges ----------------------------------------------

ALTER FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) OWNER TO CURRENT_USER;
REVOKE ALL ON FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.income_uber_day_sync(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.income_uber_day_sync(uuid, jsonb, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.income_import_uber(jsonb, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.income_import_uber(jsonb, boolean) TO authenticated;

-- --- 7. Self-check: the shape, never stored data -----------------------------

DO $check$
DECLARE
  v_sig    text;
  v_frag   text;
  v_src    text;
  v_folded text;
  v_sample text;
  v_key    constant text := '^uber:[a-z0-9-]{1,64}$';
  v_neg    constant text := '^-(0\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\.[0-9]{1,2})?)$';
BEGIN
  -- 1. The three functions keep their attributes and their callers.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_pull_note_unmatched(uuid,jsonb)',
    'public.income_uber_day_sync(uuid,jsonb,jsonb)'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef
                      AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'uber unmatched income self-check 1: % must be a service-role-only definer with a pinned path', v_sig;
    END IF;
  END LOOP;
  v_sig := 'public.income_import_uber(jsonb,boolean)';
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef
                    AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
     OR has_function_privilege('anon', v_sig, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', v_sig, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                 WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
    RAISE EXCEPTION 'uber unmatched income self-check 1b: % must be a definer with a pinned path for authenticated only', v_sig;
  END IF;

  -- 2. The earner key: exactly the form both writers and the edge build, and
  --    no lookalike.
  FOREACH v_sample IN ARRAY ARRAY['uber:a', 'uber:0f8e-1c2d-aa', 'uber:' || repeat('a', 64)] LOOP
    IF v_sample !~ v_key THEN
      RAISE EXCEPTION 'uber unmatched income self-check 2: % must be accepted', v_sample;
    END IF;
  END LOOP;
  FOREACH v_sample IN ARRAY ARRAY['uber:', 'Uber:abc', 'UBER:abc', 'uber:ABC', 'uber:abc ', ' uber:abc',
                                   'uber:a/b', 'uber:a_b', 'uber:a.b', 'uber::a', 'uber:' || repeat('a', 65),
                                   'uber:abc' || chr(10), 'xuber:abc', '4711'] LOOP
    IF v_sample ~ v_key THEN
      RAISE EXCEPTION 'uber unmatched income self-check 2: % must be refused', replace(v_sample, chr(10), '\n');
    END IF;
  END LOOP;

  -- 3. The exclusions are 20261130110000's, character for character, except
  --    held_back's reason; the guard still searches unmatched and skipped.
  SELECT string_agg(b.tbl || '.' || b.col, ', ') INTO v_frag
    FROM _un_exclusions_before b
   WHERE NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                      WHERE e.tbl::text = b.tbl AND e.col::text = b.col AND e.reason = b.reason);
  IF v_frag IS DISTINCT FROM 'uber_pull_runs.held_back' THEN
    RAISE EXCEPTION 'uber unmatched income self-check 3: the exclusions changed %, not exactly held_back''s reason', coalesce(v_frag, 'nothing');
  END IF;
  IF (SELECT count(*) FROM app_private.driver_reference_json_exclusions()) <> (SELECT count(*) FROM _un_exclusions_before)
     OR EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                 WHERE NOT EXISTS (SELECT 1 FROM _un_exclusions_before b
                                    WHERE b.tbl = e.tbl::text AND b.col = e.col::text)) THEN
    RAISE EXCEPTION 'uber unmatched income self-check 3b: the exclusions gained or lost a column';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                  WHERE e.tbl = 'uber_pull_runs' AND e.col = 'held_back'
                    AND e.reason LIKE '%drivers or earners%' AND e.reason LIKE '%never an id%') THEN
    RAISE EXCEPTION 'uber unmatched income self-check 3c: held_back''s reason was not reworded';
  END IF;
  SELECT string_agg(s.col::text || '|' || s.kind, ',' ORDER BY s.col) INTO v_frag
    FROM app_private.driver_reference_columns() s WHERE s.tbl = 'uber_pull_runs';
  IF v_frag IS DISTINCT FROM 'skipped|json,unmatched|json' THEN
    RAISE EXCEPTION 'uber unmatched income self-check 3d: the guard reads uber_pull_runs as %', coalesce(v_frag, 'nothing');
  END IF;
  DROP TABLE _un_exclusions_before;

  -- 4. The two CHECKs, probed on a copy of the table's constraints, so no
  --    company row is needed and no probe can pass for want of one.
  CREATE TEMP TABLE _un_probe (LIKE public.uber_pull_runs INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  FOREACH v_frag IN ARRAY ARRAY[
    '[]',
    '[{"name": "A", "trips": null}]',
    '[{"name": "A", "trips": 3}, {"name": "B  c", "trips": 0, "booked": true}]'
  ] LOOP
    BEGIN
      INSERT INTO _un_probe (company_id, day_key, pass, unmatched)
      VALUES (gen_random_uuid(), current_date - 1, 'first', v_frag::jsonb);
    EXCEPTION WHEN check_violation THEN
      RAISE EXCEPTION 'uber unmatched income self-check 4: unmatched refused the writer''s own shape %', v_frag;
    END;
  END LOOP;
  FOREACH v_frag IN ARRAY ARRAY[
    '{}',
    '["A"]',
    '[{"name": "A", "trips": 1}, null]',
    '[{"name": "A"}]',
    '[{"trips": 1}]',
    '[{"name": 7, "trips": 1}]',
    '[{"name": "A", "trips": "1"}]',
    '[{"name": "A", "trips": 1, "booked": false}]',
    '[{"name": "A", "trips": 1, "booked": "true"}]',
    '[{"name": "A", "trips": 1, "booked": 1}]',
    '[{"name": "A", "trips": 1, "booked": null}]',
    '[{"name": "A", "trips": 1, "driver_id": "2f000000-0000-4000-8000-0000000000c1"}]',
    '[{"name": "A", "trips": 1, "uber_driver_uuid": "0f8e"}]'
  ] LOOP
    BEGIN
      INSERT INTO _un_probe (company_id, day_key, pass, unmatched)
      VALUES (gen_random_uuid(), current_date - 1, 'first', v_frag::jsonb);
      RAISE EXCEPTION 'uber unmatched income self-check 4b: unmatched stored %', v_frag;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  BEGIN
    INSERT INTO _un_probe (company_id, day_key, pass, held_back)
    VALUES (gen_random_uuid(), current_date - 1, 'first',
            '[{"name": "A", "reason": "week_imported"}, {"name": "B", "reason": "manual_rows"},
              {"name": "C", "reason": "driver_rows_unreported"}]'::jsonb);
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber unmatched income self-check 4c: held_back refused one of its three reasons';
  END;
  FOREACH v_frag IN ARRAY ARRAY[
    '[{"name": "A", "reason": "not_linked"}]',
    '[{"name": "A", "reason": "driver_rows_unreported", "key": "uber:a"}]'
  ] LOOP
    BEGIN
      INSERT INTO _un_probe (company_id, day_key, pass, held_back)
      VALUES (gen_random_uuid(), current_date - 1, 'first', v_frag::jsonb);
      RAISE EXCEPTION 'uber unmatched income self-check 4d: held_back stored %', v_frag;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  DROP TABLE _un_probe;

  -- 5. The recording function stores the mark and refuses anything else.
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.uber_pull_note_unmatched(uuid,jsonb)'::regprocedure;
  FOREACH v_frag IN ARRAY ARRAY[
    'AND (e->''booked'' IS NULL OR e->''booked'' = ''true''::jsonb)',
    '|| CASE WHEN e->''booked'' = ''true''::jsonb THEN ''{"booked": true}''::jsonb ELSE ''{}''::jsonb END',
    'regexp_replace(btrim(e->>''name''), ''[[:cntrl:]]'', '' '', ''g'')',
    'WHERE id = p_run_id AND settled_at IS NULL;',
    'AND length(btrim(e->>''name'')) BETWEEN 1 AND 100'
  ] LOOP
    IF position(v_frag IN v_src) = 0 THEN
      RAISE EXCEPTION 'uber unmatched income self-check 5: uber_pull_note_unmatched lost %', v_frag;
    END IF;
  END LOOP;

  -- 6. The nightly writer: every rule of 20261130110000 it carries over, and
  --    the new ones. Compared with whitespace folded.
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.income_uber_day_sync(uuid,jsonb,jsonb)'::regprocedure;
  v_folded := regexp_replace(v_src, '\s+', ' ', 'g');
  FOREACH v_frag IN ARRAY ARRAY[
    'SELECT * INTO v_run FROM public.uber_pull_runs r WHERE r.id = p_run_id FOR UPDATE;',
    'IF NOT FOUND OR v_run.settled_at IS NOT NULL THEN',
    'HINT = ''run_not_open''',
    'IF v_run.pass <> ''daily'' THEN',
    'AND c.approval_status = ''approved'' AND c.status = ''active'' AND c.subscription_status = ''active'' AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())',
    'HINT = ''company_blocked''',
    'OR jsonb_array_length(p_reported) = 0 OR jsonb_array_length(p_reported) > 2000 THEN',
    'WHEN jsonb_typeof(k) = ''string'' THEN coalesce((k #>> ''{}'') ~ ''^[0-9]{1,18}$'', false)',
    'AND e->>''type'' IN (''umsatz'', ''aktionen'', ''trinkgeld'', ''bargeld'')',
    'GROUP BY e->>''external_driver_id'', e->>''type'' HAVING count(*) > 1',
    'HINT = ''wrong_day''',
    'PERFORM pg_advisory_xact_lock(hashtextextended(''income_import_uber:'' || v_company::text, 0));',
    'WHERE e->>''external_driver_id'' ~ ''^[0-9]{1,18}$'' AND NOT EXISTS ( SELECT 1 FROM public.partner_driver_links l',
    'HINT = ''driver_not_linked''',
    'AND i.source_period_start <> i.source_period_end AND i.source_period_start <= v_day AND i.source_period_end >= v_day) THEN ''week_imported''',
    'AND lower(btrim(i.driver_name)) = lower(btrim(k.name)) AND i.date BETWEEN v_monday AND v_monday + 6) THEN ''manual_rows''',
    'THEN ''driver_rows_unreported''',
    'AND i.source_period_start = v_day AND i.source_period_end = v_day AND i.source_driver_key = ANY (v_changed);',
    'AND i.source_period_start = v_day AND i.source_period_end = v_day AND i.source_driver_key = ANY (v_along);',
    'FILTER (WHERE j.held IS NULL AND NOT j.earner AND j.uuid IS NOT NULL)',
    'd.name, -- OUR row''s name, character for character',
    'WHERE e->>''external_driver_id'' = ANY (v_changed) AND e->>''external_driver_id'' ~ ''^[0-9]{1,18}$'';',
    'WHERE e->>''external_driver_id'' = ANY (v_changed) AND e->>''external_driver_id'' ~ ''^uber:[a-z0-9-]{1,64}$'';',
    'WHEN unique_violation THEN RAISE EXCEPTION ''this day was already imported'' USING ERRCODE = ''23505'', HINT = ''already_imported'';',
    'IF v_inserted <> v_expected THEN',
    'WHERE NOT (coalesce(n->''booked'' = ''true''::jsonb, false)',
    'WHEN v_unbooked + jsonb_array_length(v_run.skipped) + jsonb_array_length(v_run.unlinked) > 0 THEN ''imported_with_gap''',
    'WHEN v_inserted + v_deleted > 0 THEN ''imported''',
    'ELSE ''unchanged''',
    'driver_count = cardinality(v_keys), held_back = v_held',
    'IF v_state NOT IN (''22023'', ''23505'', ''42501'') OR coalesce(v_hint, '''') = '''' THEN',
    'RETURN jsonb_build_object(''ok'', false, ''reason'', v_hint);'
  ] LOOP
    IF position(v_frag IN v_folded) = 0 THEN
      RAISE EXCEPTION 'uber unmatched income self-check 6: income_uber_day_sync lost %', v_frag;
    END IF;
  END LOOP;
  IF (length(v_src) - length(replace(v_src, v_neg, ''))) / length(v_neg) <> 1 THEN
    RAISE EXCEPTION 'uber unmatched income self-check 6b: income_uber_day_sync lost or duplicated the amount clause';
  END IF;
  IF position('auth.uid()' IN v_src) > 0
     OR v_src ~* 'INSERT\s+INTO\s+public\.(drivers|partner_driver_links)'
     OR v_src ~* 'UPDATE\s+public\.(drivers|partner_driver_links)'
     OR v_src ~* 'DELETE\s+FROM\s+public\.(drivers|partner_driver_links)'
     OR (length(v_src) - length(replace(v_src, 'DELETE FROM public.income', ''))) / length('DELETE FROM public.income') <> 2 THEN
    RAISE EXCEPTION 'uber unmatched income self-check 6c: income_uber_day_sync reads the session, writes a driver or a link, or deletes more than two ways';
  END IF;

  -- 7. The button's writer: every rule of 20261014100000 and 20261016170000
  --    it carries over, and the new ones.
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.income_import_uber(jsonb,boolean)'::regprocedure;
  v_folded := regexp_replace(v_src, '\s+', ' ', 'g');
  FOREACH v_frag IN ARRAY ARRAY[
    'IF v_company IS NULL OR auth.uid() IS NULL THEN',
    'HINT = ''platform_session_not_allowed''',
    'IF NOT public.current_role_permits(''income'', true) THEN',
    'IF p_replace IS NULL THEN',
    'OR jsonb_array_length(p_rows) = 0 OR jsonb_array_length(p_rows) > 2000 THEN',
    'AND e->>''type'' IN (''umsatz'', ''aktionen'', ''trinkgeld'', ''bargeld'')',
    'PERFORM pg_advisory_xact_lock(hashtextextended(''income_import_uber:'' || v_company::text, 0));',
    'HINT = ''driver_not_linked'', DETAIL = v_unlinked;',
    'HINT = ''invalid_period''',
    'HINT = ''unmatched_day_has_driver_rows''',
    'AND i.source_period_start <= (e->>''period_end'')::date AND i.source_period_end >= (e->>''period_start'')::date',
    'HINT = ''already_imported''',
    'AND i.source_driver_key = k.earner_key AND i.source_period_start = i.source_period_end AND i.source_period_start BETWEEN k.period_start AND k.period_end;',
    'd.name, -- OUR row''s name, character for character',
    'WHERE e->>''external_driver_id'' ~ ''^uber:[a-z0-9-]{1,64}$'';',
    'WHEN invalid_datetime_format OR datetime_field_overflow THEN',
    'IF v_inserted <> jsonb_array_length(p_rows) THEN',
    'AND e->>''period_start'' = e->>''period_end'' AND e->>''date'' = e->>''period_start'''
  ] LOOP
    IF position(v_frag IN v_folded) = 0 THEN
      RAISE EXCEPTION 'uber unmatched income self-check 7: income_import_uber lost %', v_frag;
    END IF;
  END LOOP;
  IF (length(v_src) - length(replace(v_src, v_neg, ''))) / length(v_neg) <> 1 THEN
    RAISE EXCEPTION 'uber unmatched income self-check 7b: income_import_uber lost or duplicated the amount clause';
  END IF;
  IF v_src ~* 'INSERT\s+INTO\s+public\.(drivers|partner_driver_links)'
     OR v_src ~* 'UPDATE\s+public\.(drivers|partner_driver_links)'
     OR v_src ~* 'DELETE\s+FROM\s+public\.(drivers|partner_driver_links)'
     OR v_folded !~ 'DELETE FROM public\.income i USING \(SELECT DISTINCT e->>''external_driver_id'' AS driver_key' THEN
    RAISE EXCEPTION 'uber unmatched income self-check 7c: income_import_uber writes a driver or a link, or lost its replace';
  END IF;

  RAISE NOTICE 'uber unmatched income self-check: passed';
END
$check$;
