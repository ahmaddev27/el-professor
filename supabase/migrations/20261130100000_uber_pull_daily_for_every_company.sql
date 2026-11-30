/*
  The Uber pull runs for every company, every morning, and takes in Uber's
  corrections (owner, 30.11.2026)

  ## What changes, and why

  Until now the daily pull was a switch a company administrator had to turn on
  (20261015130000), at a time of day of his choosing, with an optional recheck of
  the one day before. The owner's decision of 30.11.2026, with every default of
  the plan approved:

    1. **No switch.** Every approved company with a live subscription and a
       live Reidey connection is pulled. A company with no connection is not a
       candidate, so it starts by itself the morning after it connects.
    2. **06:00 Europe/Berlin for every company.**
    3. **Each morning pulls yesterday AND the six days before it** (a window of
       seven completed operating days), so a figure Uber corrects later is taken
       in. A figure that changed is replaced; one that did not is left exactly
       as it is. A day that failed is pulled again the next morning.
    4. **Never weekly or monthly.** Days only; the screens already sum days into
       weeks and months.
    5. **The customer cannot turn it off.** One company is paused from our side
       only, as the database owner (HANDOFF.md has the statement).
    Q1. **A driver with hand-typed income in the business week of a day is held
        back for that day**, and so is a driver whose day already lies inside an
        Uber row covering several days (a week imported with the button before
        today). Both are recorded by name on the run and never written over:
        writing beside a hand-typed week would count that driver's week twice.

  ## Pieces

    1. `uber_pull_schedules.enabled` now means "not paused by the platform". Its
       default is true, every existing row is set true, and the client may no
       longer write the table at all: the three write policies go and
       `authenticated` keeps SELECT only. `run_time` and `replace_corrections`
       stay as columns (the previous release reads them) and mean nothing now.
    2. `uber_pull_runs` gains pass `daily`, `occurrence_day` (the morning a
       daily claim belongs to) and `held_back` (`[{name, reason}]`). The once
       rule becomes (company, day, pass, occurrence) with NULLS NOT DISTINCT
       under the SAME constraint name, so the previous release's claim, which
       names the constraint and writes no occurrence, works unchanged. A new
       outcome, `unchanged`: the day was pulled and every figure was already
       stored.
    3. `uber_pull_daily_candidates(limit, after)`: the companies to pull, with
       their daily claims of the last mornings.
    4. `uber_pull_claim_daily(company, day, occurrence)`: claims one day of one
       morning, once.
    5. `income_uber_day_sync(run, rows, reported)`: the writer of a daily claim.
       Per linked driver Reidey reported for the day: held back (week imported,
       or hand-typed rows in the week), else unchanged when the stored day rows
       equal the new ones, else the driver's day rows are deleted and the new
       ones inserted. A driver Reidey reports with nothing left (a day corrected
       to zero) loses that day's rows. A driver Reidey does NOT report is never
       touched: absence is not a correction.

  ## What is kept for the previous release

  `uber_pull_candidates`, `uber_pull_claim`, `uber_pull_settle` and
  `income_import_uber_system` are not touched; a rollback finds them as they
  were and they still write `first`/`recheck` claims. The one thing a rolled
  back release cannot do is save the old settings card: its write is refused
  (42501), which is the decision. No SCHEMA_EPOCH bump.

  ## The rules this writer must not lose

  - Only a single-day Uber row (period_start = period_end = the claim's day) is
    ever deleted. A row covering several days, a hand-typed row and another
    company's row are never deleted, and the self-check reads the DELETE.
  - The comparison is per driver: the set of (type, amount, trip count) of the
    stored day rows against the new ones. Equal sets are not rewritten, so
    nothing a person sees moves on a morning when Uber changed nothing.
  - The same advisory lock as the button's import and the old system writer,
    so a button import and a morning sync of one company never interleave.
  - The name written is OUR drivers row's, never Reidey's spelling.
  - A figure below zero is stored for umsatz, aktionen and trinkgeld only
    (20261016170000), never for bargeld.
  - A refusal is a returned value `{ok:false, reason}`, with every write of the
    call rolled back; anything else propagates.
*/

-- --- 1. The schedule: no switch for the customer ----------------------------

ALTER TABLE public.uber_pull_schedules ALTER COLUMN enabled SET DEFAULT true;

UPDATE public.uber_pull_schedules SET enabled = true WHERE NOT enabled;

DROP POLICY IF EXISTS uber_pull_schedules_insert ON public.uber_pull_schedules;
DROP POLICY IF EXISTS uber_pull_schedules_update ON public.uber_pull_schedules;
DROP POLICY IF EXISTS uber_pull_schedules_delete ON public.uber_pull_schedules;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.uber_pull_schedules FROM anon, authenticated;

COMMENT ON TABLE public.uber_pull_schedules IS
  'A platform pause of the daily Uber pull, one row per company at most. Since 20261130100000 every connected, active company is pulled at 06:00 Europe/Berlin with no switch of its own; a row with enabled = false stops one company, and only the database owner writes it. run_time and replace_corrections are read by nothing since then.';
COMMENT ON COLUMN public.uber_pull_schedules.enabled IS
  'false pauses the daily pull for this company (platform only). No row, or true, means pulled.';

-- --- 2. The record of what was claimed ---------------------------------------

ALTER TABLE public.uber_pull_runs
  ADD COLUMN IF NOT EXISTS occurrence_day date NULL,
  ADD COLUMN IF NOT EXISTS held_back jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_pass_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_pass_check CHECK (pass IN ('first', 'recheck', 'daily'));

-- `pass` is NOT NULL and IS NOT NULL is never NULL, so neither side of the
-- equality can let a row through on NULL.
ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_occurrence_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_occurrence_check CHECK (
    (pass = 'daily') = (occurrence_day IS NOT NULL)
    AND (occurrence_day IS NULL OR (occurrence_day - day_key) BETWEEN 1 AND 7));

-- `held_back` names a driver and never holds an id, which is why the driver
-- delete guard does not search it (section 2b). That has to stay true, so the
-- shape is closed here rather than left to the one function that writes it:
-- an array of at most 500 objects, each with exactly a string `name` and a
-- `reason` of `week_imported` or `manual_rows`. A CHECK whose expression is
-- NULL lets the row through, so the tests run in a CASE, in an order where
-- each one only sees what the ones before it let pass, and every branch is a
-- plain true or false.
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
      WHEN jsonb_path_exists(held_back, 'lax $[*] ? (@.reason != "week_imported" && @.reason != "manual_rows")') THEN false
      ELSE true
    END);

ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_outcome_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_outcome_check CHECK (outcome IS NULL OR outcome IN (
    'imported', 'imported_with_gap', 'unchanged', 'nothing_to_import', 'blocked_unlinked', 'blocked_unmatched',
    'already_imported', 'not_connected', 'seal_unreadable', 'token_rejected',
    'partner_refused', 'partner_unavailable', 'partner_malformed',
    'company_blocked', 'refused', 'failed'));

-- The same name, so `ON CONFLICT ON CONSTRAINT uber_pull_runs_once` in the
-- previous release's claim still names it. A first or recheck claim carries no
-- occurrence, and NULLS NOT DISTINCT keeps (company, day, pass) unique for them
-- exactly as before.
ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_once;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_once UNIQUE NULLS NOT DISTINCT (company_id, day_key, pass, occurrence_day);

COMMENT ON COLUMN public.uber_pull_runs.occurrence_day IS
  'The Europe/Berlin morning (06:00) a daily claim belongs to; its day is one of the seven completed operating days before it. NULL for the first/recheck claims of 20261015130000.';
COMMENT ON COLUMN public.uber_pull_runs.held_back IS
  'Drivers the daily sync left untouched on purpose: [{name, reason}], reason week_imported (the day lies inside an Uber row covering several days) or manual_rows (hand-typed income in that business week). Our drivers row''s name; never an amount and never an id, which uber_pull_runs_held_back_check enforces and the driver delete guard relies on.';

-- --- 2b. `held_back` is a record of names, not a driver reference -----------

/*
  The driver delete guard (20261127130000) searches every json column in
  `public` for a driver's id unless `app_private.driver_reference_json_exclusions()`
  names it with a reason, so a column added later is covered until somebody says
  otherwise there. `held_back` is said otherwise here, for the reason
  `placed_drivers` was: it holds the name of our drivers row and the reason the
  driver was left untouched, never an id, so the search could never find
  anything in it and would only cost one pass over every run of the company on
  every delete (seven claims per company per morning). Its CHECK above makes
  "never an id" a property of the table rather than of the writer.

  A run is a log. A driver named in one is not thereby in use, as with
  `placed_drivers`; the income the sync wrote carries the driver's name in its
  own `driver_name` column, which the guard searches.

  The function is restated with every row of 20261127130000 character for
  character and one row added; self-check 7 compares the two sets. Grants are
  kept by CREATE OR REPLACE and stated again.
*/
-- Not ON COMMIT DROP: the RLS kit applies a migration statement by statement,
-- each in its own transaction, so such a table would be gone before the
-- self-check reads it. The self-check drops it.
DO $$
BEGIN
  CREATE TEMP TABLE _ud_exclusions_before AS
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
     'the names of the drivers a daily sync left untouched and why, never an id; a CHECK closes its shape (20261130100000)'),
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

-- --- 3. The candidates -------------------------------------------------------

/*
  Every company the morning pull is for, one row each, paged by id. The
  boundary is `get_active_company_id()`'s since the trial was retired
  (20261015170000): approved, status active, a live subscription. Beside it: a
  live Reidey credential with a sealed token (without one there is nothing to
  pull with, and a claim would only record `not_connected` every morning), and
  no platform pause.

  `runs` is the company's daily claims of the last three mornings, so the job
  can tell which days of this morning are already held without a call per day.
*/
CREATE OR REPLACE FUNCTION public.uber_pull_daily_candidates(
  p_limit integer DEFAULT 100,
  p_after uuid    DEFAULT NULL
)
RETURNS TABLE (
  company_id uuid,
  runs       jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
#variable_conflict use_column
DECLARE
  v_limit integer;
BEGIN
  IF p_limit IS NOT NULL AND (p_limit < 1 OR p_limit > 500) THEN
    RAISE EXCEPTION 'uber_pull_daily_candidates: p_limit must be between 1 and 500'
      USING ERRCODE = '22023';
  END IF;
  v_limit := COALESCE(p_limit, 100);

  RETURN QUERY
  WITH page AS (
    SELECT c.id
      FROM public.companies c
     WHERE c.approval_status = 'approved'
       AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
       AND NOT EXISTS (
             SELECT 1 FROM public.uber_pull_schedules s
              WHERE s.company_id = c.id AND s.enabled IS NOT TRUE)
       AND EXISTS (
             SELECT 1 FROM app_private.partner_credentials pc
              WHERE pc.company_id = c.id AND pc.partner = 'reidey'
                AND pc.disabled_at IS NULL AND pc.sealed_token IS NOT NULL)
       AND (p_after IS NULL OR c.id > p_after)
     ORDER BY c.id
     LIMIT v_limit
  ),
  page_runs AS (
    SELECT r.company_id,
           jsonb_agg(jsonb_build_object(
             'day_key',        r.day_key,
             'occurrence_day', r.occurrence_day,
             'outcome',        r.outcome)) AS items
      FROM public.uber_pull_runs r
      JOIN page ON page.id = r.company_id
     WHERE r.pass = 'daily'
       AND r.occurrence_day >= ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date - 2
     GROUP BY r.company_id
  )
  SELECT page.id, COALESCE(page_runs.items, '[]'::jsonb)
    FROM page
    LEFT JOIN page_runs ON page_runs.company_id = page.id
   ORDER BY page.id;
END $fn$;

COMMENT ON FUNCTION public.uber_pull_daily_candidates(integer, uuid) IS
  'The companies the 06:00 Uber pull is for: approved, active, a live subscription, a live sealed Reidey credential and no platform pause; with their daily claims of the last three mornings. service_role only. 20261130100000.';

-- --- 4. The claim ------------------------------------------------------------

/*
  One completed operating day of one morning, once. The morning is the
  Europe/Berlin date of the latest 06:00 (wall time minus six hours), and the
  one before it is accepted too, so a job that read its clock just before 06:00
  and claims just after is not refused. The day must be one of the seven before
  the morning and must have completed (the running operating day is wall time
  minus four hours). NULL means held already, or a company that may not be
  pulled; the job records nothing for either.
*/
CREATE OR REPLACE FUNCTION public.uber_pull_claim_daily(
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
  v_id         uuid;
  v_berlin     timestamp;
  v_running    date;
  v_occurrence date;
BEGIN
  IF p_company_id IS NULL OR p_day IS NULL OR p_occurrence IS NULL THEN
    RAISE EXCEPTION 'uber_pull_claim_daily: company, day and morning are required' USING ERRCODE = '22023';
  END IF;

  v_berlin     := now() AT TIME ZONE 'Europe/Berlin';
  v_running    := (v_berlin - interval '4 hours')::date;
  v_occurrence := (v_berlin - interval '6 hours')::date;

  IF p_occurrence NOT IN (v_occurrence, v_occurrence - 1) THEN
    RAISE EXCEPTION 'uber_pull_claim_daily: the morning must be this one or the one before'
      USING ERRCODE = '22023';
  END IF;
  IF p_day >= v_running OR p_day > p_occurrence - 1 OR p_day < p_occurrence - 7 THEN
    RAISE EXCEPTION 'uber_pull_claim_daily: the day must be a completed operating day of the seven before the morning'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id
       AND c.approval_status = 'approved'
       AND c.status = 'active'
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.uber_pull_runs (company_id, day_key, pass, occurrence_day)
  VALUES (p_company_id, p_day, 'daily', p_occurrence)
  ON CONFLICT ON CONSTRAINT uber_pull_runs_once DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id;
END $fn$;

COMMENT ON FUNCTION public.uber_pull_claim_daily(uuid, date, date) IS
  'Claims one completed operating day (one of the seven before the morning) for one 06:00 morning, once; NULL when already held or the company may not be pulled. service_role only. 20261130100000.';

-- --- 5. The writer -----------------------------------------------------------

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
  v_keys      text[];
  v_changed   text[];
  v_held      jsonb;
  v_expected  integer;
  v_inserted  integer := 0;
  v_deleted   integer := 0;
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

    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_reported) k
       WHERE jsonb_typeof(k) <> 'string' OR NOT (k #>> '{}') ~ '^[0-9]{1,18}$'
    ) THEN
      RAISE EXCEPTION 'a reported driver is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
    END IF;

    -- The row shape of the system writer, the amount clause of 20261016170000
    -- included: a figure below zero for umsatz, aktionen and trinkgeld only.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE NOT (
         jsonb_typeof(e) = 'object'
         AND e->>'external_driver_id' ~ '^[0-9]{1,18}$'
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

    -- A driver's row must be one Reidey reported, and each type once per driver.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE NOT (p_reported @> jsonb_build_array(e->>'external_driver_id'))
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

    -- A driver with money and no confirmed link stops the whole day, as in the
    -- system writer: the job places such earners before it writes.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE NOT EXISTS (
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
    -- day, new rows or stored ones. A reported driver with neither has nothing
    -- to sync and is not listed. An unlinked reported driver with no rows is
    -- ignored: rows keyed to a link that was taken apart are not ours to move.
    WITH reported AS (
      SELECT DISTINCT k #>> '{}' AS key FROM jsonb_array_elements(p_reported) k
    ),
    linked AS (
      SELECT r.key, d.name
        FROM reported r
        JOIN public.partner_driver_links l
          ON l.company_id = v_company AND l.partner = c_partner
         AND l.external_driver_id = r.key AND l.status = 'linked'
        JOIN public.drivers d ON d.id = l.driver_id AND d.company_id = v_company
       WHERE p_rows @> jsonb_build_array(jsonb_build_object('external_driver_id', r.key))
          OR EXISTS (
               SELECT 1 FROM public.income i
                WHERE i.company_id = v_company AND i.source = c_source
                  AND i.source_driver_key = r.key
                  AND i.source_period_start = v_day AND i.source_period_end = v_day)
    ),
    judged AS (
      SELECT k.key, k.name,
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
             END AS held
        FROM linked k
    )
    SELECT coalesce(array_agg(j.key ORDER BY j.key) FILTER (WHERE j.held IS NULL), ARRAY[]::text[]),
           coalesce(jsonb_agg(jsonb_build_object('name', j.name, 'reason', j.held) ORDER BY j.name, j.key)
                      FILTER (WHERE j.held IS NOT NULL), '[]'::jsonb)
      INTO v_keys, v_held
      FROM judged j;

    -- A driver changed when the stored set of (type, amount, trip count) of
    -- the day differs from the new one in either direction. EXCEPT compares
    -- NULLs as equal, which is what a missing trip count needs.
    WITH incoming AS (
      SELECT e->>'external_driver_id' AS key, e->>'type' AS type,
             (e->>'amount')::numeric(12,2) AS amount,
             CASE WHEN jsonb_typeof(e->'trip_count') = 'number' THEN (e->>'trip_count')::integer END AS trip_count
        FROM jsonb_array_elements(p_rows) e
    ),
    stored AS (
      SELECT i.source_driver_key AS key, i.type, i.amount, i.trip_count
        FROM public.income i
       WHERE i.company_id = v_company AND i.source = c_source
         AND i.source_period_start = v_day AND i.source_period_end = v_day
         AND i.source_driver_key = ANY (v_keys)
    )
    SELECT coalesce(array_agg(k ORDER BY k), ARRAY[]::text[]) INTO v_changed
      FROM unnest(v_keys) AS k
     WHERE EXISTS (SELECT s.type, s.amount, s.trip_count FROM stored s WHERE s.key = k
                   EXCEPT
                   SELECT n.type, n.amount, n.trip_count FROM incoming n WHERE n.key = k)
        OR EXISTS (SELECT n.type, n.amount, n.trip_count FROM incoming n WHERE n.key = k
                   EXCEPT
                   SELECT s.type, s.amount, s.trip_count FROM stored s WHERE s.key = k);

    BEGIN
      -- Only the changed drivers' single-day Uber rows of this day, of this
      -- company. Never a row covering several days, never a hand-typed row.
      DELETE FROM public.income i
       WHERE i.company_id = v_company
         AND i.source = c_source
         AND i.source_period_start = v_day
         AND i.source_period_end = v_day
         AND i.source_driver_key = ANY (v_changed);
      GET DIAGNOSTICS v_deleted = ROW_COUNT;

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
       WHERE e->>'external_driver_id' = ANY (v_changed);
      GET DIAGNOSTICS v_inserted = ROW_COUNT;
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

    v_outcome := CASE
      WHEN jsonb_array_length(v_run.unmatched) + jsonb_array_length(v_run.skipped) > 0 THEN 'imported_with_gap'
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
  'The writer of a daily Uber claim (20261130100000): per linked driver Reidey reported for the day, held back (a multi-day Uber row covers the day, or hand-typed income in its business week), unchanged (the stored day rows equal the new ones), or replaced (its single-day Uber rows of the day deleted and the new ones inserted). Advisory lock of the button import; our drivers row''s name; a refusal is {ok:false, reason} with the call rolled back; success settles the claim in the same transaction. service_role only.';

-- --- 6. Grants ---------------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_pull_daily_candidates(integer, uuid)',
    'public.uber_pull_claim_daily(uuid, date, date)',
    'public.income_uber_day_sync(uuid, jsonb, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;
END
$grants$;

-- --- 7. Self-check: the shape, never stored data -----------------------------

DO $check$
DECLARE
  v_def text;
  v_src text;
  v_sig text;
  v_frag text;
BEGIN
  -- 1. The client writes no schedule, whatever role it holds.
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'public' AND tablename = 'uber_pull_schedules'
                AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 1: uber_pull_schedules still has a write policy';
  END IF;
  IF has_table_privilege('authenticated', 'public.uber_pull_schedules', 'INSERT')
     OR has_table_privilege('authenticated', 'public.uber_pull_schedules', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.uber_pull_schedules', 'DELETE')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'INSERT')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'UPDATE')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'DELETE') THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 1b: a client role may still write uber_pull_schedules';
  END IF;
  IF (SELECT column_default FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'uber_pull_schedules' AND column_name = 'enabled')
     IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 1c: a new schedule row must default to pulled';
  END IF;

  -- 2. The once rule keeps its name and gains the morning, NULLS NOT DISTINCT.
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.uber_pull_runs'::regclass AND c.conname = 'uber_pull_runs_once';
  IF v_def IS NULL OR strpos(v_def, 'NULLS NOT DISTINCT') = 0
     OR strpos(v_def, '(company_id, day_key, pass, occurrence_day)') = 0 THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 2: uber_pull_runs_once is %', coalesce(v_def, 'missing');
  END IF;

  -- 3. Every outcome the earlier migrations allowed, and `unchanged`.
  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.uber_pull_runs'::regclass AND c.conname = 'uber_pull_runs_outcome_check';
  FOREACH v_frag IN ARRAY ARRAY[
    'imported', 'imported_with_gap', 'unchanged', 'nothing_to_import', 'blocked_unlinked', 'blocked_unmatched',
    'already_imported', 'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
    'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed'
  ] LOOP
    IF v_def IS NULL OR strpos(v_def, '''' || v_frag || '''') = 0 THEN
      RAISE EXCEPTION 'uber pull for everyone self-check 3: outcome % is not allowed', v_frag;
    END IF;
  END LOOP;

  -- 4. A daily claim always has its morning, and nothing else has one: probed,
  --    not read, because a CHECK that is NULL lets the row through.
  BEGIN
    INSERT INTO public.uber_pull_runs (company_id, day_key, pass)
    SELECT c.id, current_date - 1, 'daily' FROM public.companies c LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'uber pull for everyone self-check 4: a daily claim without a morning was stored';
    END IF;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.uber_pull_runs (company_id, day_key, pass, occurrence_day)
    SELECT c.id, current_date - 1, 'first', current_date FROM public.companies c LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'uber pull for everyone self-check 4b: a first claim with a morning was stored';
    END IF;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 5. The writer deletes once, and only single-day Uber rows of the claim's
  --    day. Read with whitespace folded, so a re-indent is not a failure.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p
   WHERE p.oid = 'public.income_uber_day_sync(uuid, jsonb, jsonb)'::regprocedure;
  IF (length(v_src) - length(replace(v_src, 'DELETE FROM', ''))) / length('DELETE FROM') <> 1 THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 5: the writer must hold exactly one DELETE';
  END IF;
  FOREACH v_frag IN ARRAY ARRAY[
    'DELETE FROM public.income i WHERE i.company_id = v_company AND i.source = c_source AND i.source_period_start = v_day AND i.source_period_end = v_day AND i.source_driver_key = ANY (v_changed);',
    'hashtextextended(''income_import_uber:'' || v_company::text, 0)',
    'WHERE i.company_id = v_company AND i.source IS NULL',
    'AND i.source_period_start <> i.source_period_end',
    'IF v_run.pass <> ''daily'' THEN',
    'd.name, -- OUR row''s name',
    'OR (e->>''type'' IN (''umsatz'', ''aktionen'', ''trinkgeld'')'
  ] LOOP
    IF strpos(v_src, v_frag) = 0 THEN
      RAISE EXCEPTION 'uber pull for everyone self-check 5b: the writer lost %', v_frag;
    END IF;
  END LOOP;

  -- 6. The three functions are the job's alone: definer, pinned path, service role only.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_pull_daily_candidates(integer, uuid)',
    'public.uber_pull_claim_daily(uuid, date, date)',
    'public.income_uber_day_sync(uuid, jsonb, jsonb)'
  ] LOOP
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig))
       OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)
                        AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'uber pull for everyone self-check 6: % must be a service-role-only definer with a pinned path', v_sig;
    END IF;
  END LOOP;

  -- 7. The exclusions are 20261127130000's, character for character, and one
  --    row more; the guard's catalogue stops naming held_back and still names
  --    the run's two other json columns, which can carry what Reidey sent.
  SELECT string_agg(b.tbl || '.' || b.col, ', ') INTO v_frag
    FROM _ud_exclusions_before b
   WHERE NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                      WHERE e.tbl::text = b.tbl AND e.col::text = b.col AND e.reason = b.reason);
  IF v_frag IS NOT NULL OR NOT EXISTS (SELECT 1 FROM _ud_exclusions_before) THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 7: an exclusion was lost or reworded: %', coalesce(v_frag, 'no rows before');
  END IF;
  SELECT string_agg(e.tbl || '.' || e.col, ', ') INTO v_frag
    FROM app_private.driver_reference_json_exclusions() e
   WHERE NOT EXISTS (SELECT 1 FROM _ud_exclusions_before b
                      WHERE b.tbl = e.tbl::text AND b.col = e.col::text AND b.reason = e.reason);
  IF v_frag IS DISTINCT FROM 'uber_pull_runs.held_back' THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 7b: the exclusions added %, not exactly uber_pull_runs.held_back', coalesce(v_frag, 'nothing');
  END IF;
  SELECT string_agg(s.col::text || '|' || s.kind, ',' ORDER BY s.col) INTO v_frag
    FROM app_private.driver_reference_columns() s WHERE s.tbl = 'uber_pull_runs';
  IF v_frag IS DISTINCT FROM 'skipped|json,unmatched|json' THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 7c: the guard reads uber_pull_runs as %', coalesce(v_frag, 'nothing');
  END IF;
  DROP TABLE _ud_exclusions_before;

  -- 8. held_back can hold no id: probed on a copy of the table's CHECKs, so no
  --    company row is needed and no probe can pass for want of one.
  CREATE TEMP TABLE _ud_held_back_probe (LIKE public.uber_pull_runs INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  BEGIN
    INSERT INTO _ud_held_back_probe (company_id, day_key, pass, held_back)
    VALUES (gen_random_uuid(), current_date - 1, 'first',
            '[{"name": "A  b", "reason": "manual_rows"}, {"name": "C", "reason": "week_imported"}]');
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber pull for everyone self-check 8: the writer''s own shape is refused';
  END;
  FOREACH v_frag IN ARRAY ARRAY[
    '{}',
    '["2f000000-0000-4000-8000-0000000000c1"]',
    '[{"name": "A", "reason": "manual_rows", "driver_id": "2f000000-0000-4000-8000-0000000000c1"}]',
    '[{"name": "A"}]',
    '[{"name": {"id": "2f000000-0000-4000-8000-0000000000c1"}, "reason": "manual_rows"}]',
    '[{"name": null, "reason": "manual_rows"}]',
    '[{"name": "A", "reason": "other"}]',
    '[{"name": "A", "reason": "manual_rows"}, null]'
  ] LOOP
    BEGIN
      INSERT INTO _ud_held_back_probe (company_id, day_key, pass, held_back)
      VALUES (gen_random_uuid(), current_date - 1, 'first', v_frag::jsonb);
      RAISE EXCEPTION 'uber pull for everyone self-check 8b: held_back stored %', v_frag;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  DROP TABLE _ud_held_back_probe;

  RAISE NOTICE 'uber pull for everyone self-check: passed';
END
$check$;
