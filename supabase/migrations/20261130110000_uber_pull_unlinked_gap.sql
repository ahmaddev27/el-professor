/*
  The daily Uber pull writes the linked drivers when one earner has no link,
  and creates a missing driver five at a time (owner, 30.11.2026)

  ## What changes, and why

  20261130100000 pulls every connected company each morning. Two rules it
  inherited from the system writer cost a whole company its day:

    1. **One earner with money and no confirmed link stopped the day for every
       driver** (`blocked_unlinked`). Now the linked drivers are written and the
       earner is recorded on the run by name with the reason it was not placed
       (`uber_pull_runs.unlinked`), BEFORE the rows, so the day reads
       `imported_with_gap` and is never imported with its gap forgotten. Seven
       mornings re-pull the day, so it fills itself once the earner is linked.
       The owner chose this (decision 1(b) of 30.11.2026).
    2. **A driver we do not have is created by the job** (owner, 30.11.2026:
       "لو سحبنا ارباح سائق مش موجود عنا بنضيفو من اوبر"). That was already
       the rule (20261126110000, 20261127120000), but three things kept it from
       holding:
         a. `uber_pull_place_unlinked` refuses a call with more than five earners
            as a whole (`too_many`), so six new hires meant nobody was created.
            The job now sends at most five per call; the next claims of the same
            morning (one per day of the window) take the rest. Nothing here
            changes the database's limit.
         b. The earnings carry only the name. When the roster import left a
            proposal row with an address and a phone, the created driver now
            takes them, cleaned exactly as `partner_drivers_import` cleans them.
         c. An earner the certain-match rule holds for a person (`name_missing`,
            `name_ambiguous`, `name_inactive`, `name_taken`) left no row a person
            could see. It now leaves a pending proposal with that
            `decision_reason`, which the Fahrer page's notice and confirm dialog
            already list. A row a person rejected or unlinked is never touched.

  What is NOT changed: the certain-match rule itself
  (`partner_driver_certain_match`), who may link, the one way a link is made
  (`partner_driver_link_apply`), the human earnings resolve (mode `inactive`
  leaves no pending row; it shares only the address and phone), and the sync's
  hold rules (`week_imported`, `manual_rows`).

  ## Pieces

    1. `uber_pull_runs.unlinked jsonb`: `[{name, reason}]`, names only, closed
       by a CHECK in the shape of `held_back`'s.
    2. `app_private.driver_reference_json_exclusions()` restated with one row:
       the column holds a name and never an id, so the driver delete guard need
       not search it (the reason `held_back` is excluded).
    3. `public.uber_pull_note_unlinked(run, unlinked)`, the twin of
       `uber_pull_note_unmatched`: service role only, an open claim only.
    4. `public.income_uber_day_sync` restated from 20261130100000 character for
       character with one term added to the gap outcome and one comment
       reworded. Restated, not spliced from the catalogue: a splice leaves no
       `CREATE OR REPLACE` text behind, and the next person to restate the
       function from the migrations would drop this change without knowing
       (20261026120000 records what that cost). `src/utils/uberUnlinkedGap.migration.test.ts`
       compares both bodies and fails on any other difference.
    5. `app_private.partner_place_earners` restated from 20261128120000 with the
       three changes of 2b and 2c and nothing else; the same test compares the
       bodies.
*/

-- --- 1. The unlinked earners of a run ---------------------------------------

ALTER TABLE public.uber_pull_runs
  ADD COLUMN IF NOT EXISTS unlinked jsonb NOT NULL DEFAULT '[]'::jsonb;

-- `unlinked` names an earner and never holds an id, which is why the driver
-- delete guard does not search it (section 2). The shape is closed here rather
-- than left to the one function that writes it: an array of at most 200
-- objects, each with exactly a string `name` and a `reason` on the list. A CHECK
-- whose expression is NULL lets the row through, so the tests run in a CASE in
-- which every branch is a plain true or false (held_back's pattern).
ALTER TABLE public.uber_pull_runs DROP CONSTRAINT IF EXISTS uber_pull_runs_unlinked_check;
ALTER TABLE public.uber_pull_runs
  ADD CONSTRAINT uber_pull_runs_unlinked_check CHECK (
    CASE
      WHEN jsonb_typeof(unlinked) <> 'array' THEN false
      WHEN jsonb_array_length(unlinked) > 200 THEN false
      WHEN jsonb_path_exists(unlinked, 'strict $[*] ? (@.type() != "object")') THEN false
      WHEN jsonb_path_exists(unlinked, 'lax $[*].keyvalue() ? (@.key != "name" && @.key != "reason")') THEN false
      WHEN jsonb_path_exists(unlinked, 'lax $[*] ? (!exists(@.name) || !exists(@.reason))') THEN false
      WHEN jsonb_path_exists(unlinked, 'lax $[*] ? (@.name.type() != "string" || @.reason.type() != "string")') THEN false
      WHEN jsonb_path_exists(unlinked, 'lax $[*] ? (@.reason != "too_many" && @.reason != "name_taken" && @.reason != "name_ambiguous" && @.reason != "name_inactive" && @.reason != "name_missing" && @.reason != "rejected" && @.reason != "unlinked" && @.reason != "limit_reached" && @.reason != "company_blocked" && @.reason != "run_not_open" && @.reason != "not_linked")') THEN false
      ELSE true
    END);

COMMENT ON COLUMN public.uber_pull_runs.unlinked IS
  'Earners with money on the day and no confirmed link after the job tried to place them: [{name, reason}], Reidey''s spelling of the name, reason as uber_pull_place_unlinked gave it (or too_many for the ones left to the next claim, not_linked when none was given). Their rows were not written; the linked drivers'' were. Never an id, which uber_pull_runs_unlinked_check enforces and the driver delete guard relies on. 20261130110000.';

-- --- 2. `unlinked` is a record of names, not a driver reference --------------

/*
  The driver delete guard (20261127130000) searches every json column in
  `public` for a driver's id unless this function names it. `unlinked` holds an
  earner's name and a reason, never an id (its CHECK makes that a property of
  the table), so the search could find nothing in it. Restated with every row
  of 20261130100000 character for character and one row added; self-check 2
  compares the two sets.
*/
-- Not ON COMMIT DROP: the RLS kit applies a migration statement by statement,
-- each in its own transaction. The self-check drops it.
DO $$
BEGIN
  CREATE TEMP TABLE _uu_exclusions_before AS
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

-- --- 3. Record the unlinked earners on an open claim ------------------------

CREATE OR REPLACE FUNCTION public.uber_pull_note_unlinked(p_run_id uuid, p_unlinked jsonb)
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
  IF p_run_id IS NULL OR p_unlinked IS NULL OR jsonb_typeof(p_unlinked) <> 'array'
     OR jsonb_array_length(p_unlinked) > 200 THEN
    RAISE EXCEPTION 'uber_pull_note_unlinked: a run and an array of at most 200 are required'
      USING ERRCODE = '22023';
  END IF;

  -- coalesce: a missing key makes the test NULL, and NOT NULL would let the
  -- entry through to the table's CHECK as an error instead of this refusal.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_unlinked) e
     WHERE NOT coalesce(
       jsonb_typeof(e) = 'object'
       AND jsonb_typeof(e->'name') = 'string'
       AND length(btrim(e->>'name')) BETWEEN 1 AND 100
       AND jsonb_typeof(e->'reason') = 'string'
       AND e->>'reason' IN ('too_many', 'name_taken', 'name_ambiguous', 'name_inactive', 'name_missing', 'rejected', 'unlinked', 'limit_reached', 'company_blocked', 'run_not_open', 'not_linked'),
       false)
  ) THEN
    RAISE EXCEPTION 'uber_pull_note_unlinked: an entry is malformed' USING ERRCODE = '22023';
  END IF;

  -- Rebuilt from the two known keys, so nothing else a caller sends is stored.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'name', regexp_replace(btrim(e->>'name'), '[[:cntrl:]]', ' ', 'g'),
           'reason', e->>'reason')
         ORDER BY ord), '[]'::jsonb)
    INTO v_clean
    FROM jsonb_array_elements(p_unlinked) WITH ORDINALITY AS t(e, ord);

  UPDATE public.uber_pull_runs
     SET unlinked = v_clean
   WHERE id = p_run_id AND settled_at IS NULL;

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END $fn$;

COMMENT ON FUNCTION public.uber_pull_note_unlinked(uuid, jsonb) IS
  'Records the earners with money and no confirmed link on an OPEN claim, before the linked drivers'' rows are written, so the day settles imported_with_gap. Answers false for a settled or unknown claim. service_role only. 20261130110000.';

-- --- 4. The sync: a recorded unlinked earner makes the day a gap ------------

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

    -- A row for a driver with no confirmed link is refused. Since 20261130110000
    -- the job sends no such row: it records the earner on the run first
    -- (uber_pull_note_unlinked) and writes the linked drivers, so this refusal
    -- is reached only when a link is taken apart between the job's read and
    -- this write.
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
      WHEN jsonb_array_length(v_run.unmatched) + jsonb_array_length(v_run.skipped)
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

-- --- 5. The placement: the proposal's address and phone; a pending row for a held earner ---

CREATE OR REPLACE FUNCTION app_private.partner_place_earners(
  p_company    uuid,
  p_partner    text,
  p_earners    jsonb,
  p_new_status text,
  p_caller     uuid
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_partner text := lower(btrim(coalesce(p_partner, '')));
  v_earner  record;
  v_link    public.partner_driver_links;
  v_key     text;
  v_name    text;
  v_driver  uuid;
  v_dname   text;
  v_reason  text;
  v_action  text;
  v_method  text;
  v_link_id uuid;
  v_email   text;
  v_already integer := 0;
  v_created jsonb := '[]'::jsonb;
  v_linked  jsonb := '[]'::jsonb;
  v_skipped jsonb := '[]'::jsonb;
BEGIN
  IF p_company IS NULL OR p_new_status IS NULL OR p_new_status NOT IN ('active', 'inactive') THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  IF v_partner = '' OR p_earners IS NULL OR jsonb_typeof(p_earners) <> 'array'
     OR jsonb_array_length(p_earners) > 200 THEN
    RAISE EXCEPTION 'invalid argument' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_earners) e
     WHERE NOT (jsonb_typeof(e) = 'object'
                AND e->>'external_driver_id' ~ '^[0-9]{1,18}$'
                AND jsonb_typeof(e->'name') = 'string')
  ) THEN
    RAISE EXCEPTION 'an earner is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- The same lock as the fleet import: a double click is one resolve.
  PERFORM pg_advisory_xact_lock(hashtextextended('partner_fleet_import:' || p_company::text, 0));

  FOR v_earner IN
    SELECT DISTINCT ON (e->>'external_driver_id')
           e->>'external_driver_id' AS external_id, e->>'name' AS name
      FROM jsonb_array_elements(p_earners) e
     ORDER BY e->>'external_driver_id'
  LOOP
    v_name := btrim(v_earner.name);
    v_key := lower(v_name);
    v_driver := NULL;
    v_reason := NULL;
    v_action := NULL;
    v_method := NULL;

    SELECT * INTO v_link FROM public.partner_driver_links l
     WHERE l.company_id = p_company AND l.partner = v_partner
       AND l.external_driver_id = v_earner.external_id;

    IF FOUND AND v_link.status = 'linked' THEN
      v_already := v_already + 1;
      CONTINUE;
    END IF;

    IF FOUND AND v_link.status = 'rejected' THEN
      v_reason := 'rejected';
    ELSIF FOUND AND v_link.unlinked_at IS NOT NULL THEN
      -- 20261128120000: a person took this link apart. In either mode only a
      -- person links it again (partner_driver_link_confirm).
      v_reason := 'unlinked';
    ELSIF p_new_status = 'active' THEN
      -- With nobody watching (the nightly call) only a certain match is made:
      -- see the header. The rule is not written a second time here.
      SELECT m.o_action, m.o_driver_id, m.o_reason INTO v_action, v_driver, v_reason
        FROM app_private.partner_driver_certain_match(p_company, v_partner, v_name) m;
    ELSIF v_key = '' OR v_key = 'unbekannter fahrer' THEN
      v_reason := 'name_missing';
    ELSE
      -- The human earnings resolve, unchanged: a name finds a driver with no
      -- link, of any status, because an administrator reads the answer and the
      -- earners include people who left long ago.
      SELECT d.id INTO v_driver FROM public.drivers d
       WHERE d.company_id = p_company AND lower(btrim(d.name)) = v_key
         AND NOT EXISTS (SELECT 1 FROM public.partner_driver_links x
                          WHERE x.company_id = p_company AND x.partner = v_partner
                            AND x.driver_id = d.id)
       ORDER BY d.created_at, d.id LIMIT 1;

      IF v_driver IS NOT NULL THEN
        v_action := 'match';
      ELSIF EXISTS (SELECT 1 FROM public.drivers d
                     WHERE d.company_id = p_company AND lower(btrim(d.name)) = v_key) THEN
        v_reason := 'name_taken';
      ELSE
        v_action := 'create';
      END IF;
    END IF;

    IF v_action = 'match' THEN
      SELECT d.name INTO v_dname FROM public.drivers d WHERE d.id = v_driver;
      v_method := 'automatic_match';
      v_linked := v_linked || jsonb_build_object(
        'external_driver_id', v_earner.external_id, 'name', v_dname);
    ELSIF v_action = 'create' THEN
      -- 20261130110000: what the earnings do not carry, the partner's proposal
      -- row may (the roster import writes the address and the phone there), so
      -- the profile starts with everything we were sent. The same cleaning as
      -- partner_drivers_import; a value that does not clean is left out. When
      -- no row was found the SELECT INTO above left every field NULL.
      v_email := nullif(lower(btrim(coalesce(v_link.proposed_email, ''))), '');
      IF v_email IS NOT NULL AND v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' THEN
        v_email := NULL;
      END IF;
      BEGIN
        INSERT INTO public.drivers (name, company_id, status, email, phone)
        VALUES (v_name, p_company, p_new_status,
                v_email, app_private.partner_normalise_phone(v_link.proposed_phone))
        RETURNING id, name INTO v_driver, v_dname;
        v_method := 'automatic_create';
        v_created := v_created || jsonb_build_object(
          'external_driver_id', v_earner.external_id, 'name', v_dname);
      EXCEPTION WHEN SQLSTATE 'P0001' THEN
        IF SQLERRM LIKE 'Fahrerlimit%' THEN
          v_reason := 'limit_reached';
          v_driver := NULL;
        ELSE
          RAISE;
        END IF;
      END;
    END IF;

    IF v_reason IS NULL THEN
      -- A proposal row first (or the pending one that exists), then the one
      -- way a link is made.
      INSERT INTO public.partner_driver_links AS l
             (company_id, partner, external_driver_id, proposed_name, status)
      VALUES (p_company, v_partner, v_earner.external_id, v_name, 'pending')
      ON CONFLICT (company_id, partner, external_driver_id) DO UPDATE
         SET updated_at = now()
       WHERE l.status = 'pending'
      RETURNING l.id INTO v_link_id;

      PERFORM app_private.partner_driver_link_apply(v_link_id, v_driver, p_caller, v_method);
    ELSE
      -- 20261130110000: an earner the nightly rule holds for a person must be
      -- somewhere a person looks. The Fahrer page lists pending proposals, so
      -- one is written (or the waiting one told why), never a row a person
      -- rejected or unlinked, whose reasons are not on this list.
      IF p_new_status = 'active'
         AND v_reason IN ('name_missing', 'name_ambiguous', 'name_inactive', 'name_taken') THEN
        INSERT INTO public.partner_driver_links AS l
               (company_id, partner, external_driver_id, proposed_name, status, decision_reason)
        VALUES (p_company, v_partner, v_earner.external_id, nullif(v_name, ''), 'pending', v_reason)
        ON CONFLICT (company_id, partner, external_driver_id) DO UPDATE
           SET decision_reason = EXCLUDED.decision_reason, updated_at = now()
         WHERE l.status = 'pending' AND l.unlinked_at IS NULL
           AND l.decision_reason IS DISTINCT FROM EXCLUDED.decision_reason;
      END IF;
      v_skipped := v_skipped || jsonb_build_object(
        'external_driver_id', v_earner.external_id, 'name', v_name, 'reason', v_reason);
    END IF;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'created', v_created, 'linked', v_linked,
                            'already', v_already, 'skipped', v_skipped);
END;
$$;

COMMENT ON FUNCTION app_private.partner_place_earners(uuid, text, jsonb, text, uuid) IS
  'Gives each earner with no confirmed link a named home. Mode active (the nightly pull) uses app_private.partner_driver_certain_match: links only a certain exact-name match, creates the driver when no namesake of any status exists, refuses the rest with name_missing, name_ambiguous, name_inactive or name_taken, and leaves each of those four a pending proposal row carrying that decision_reason for the Fahrer page (20261130110000). Mode inactive (the human partner_earners_resolve) links any same-named driver with no link, otherwise creates an inactive one. A created driver takes the address and phone of the partner''s pending proposal row when it has them (20261130110000). In both modes a rejected row is refused with rejected and a row a person unlinked with unlinked (20261128120000). Never renames a driver. Links are written through partner_driver_link_apply with p_caller as linked_by; reads no session. The caller has done the authorization. 20261127120000.';

ALTER FUNCTION app_private.partner_place_earners(uuid, text, jsonb, text, uuid) OWNER TO CURRENT_USER;
REVOKE ALL ON FUNCTION app_private.partner_place_earners(uuid, text, jsonb, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- --- 6. Grants ---------------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_pull_note_unlinked(uuid, jsonb)',
    'public.income_uber_day_sync(uuid, jsonb, jsonb)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;
END
$grants$;

-- --- 7. Self-check -------------------------------------------------------------

DO $check$
DECLARE
  v_sig  text;
  v_frag text;
  v_src  text;
BEGIN
  -- 1. The writer's and placement's functions: definers with a pinned path,
  --    service role only (the placement: nobody but its owner).
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_pull_note_unlinked(uuid,jsonb)',
    'public.income_uber_day_sync(uuid,jsonb,jsonb)'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef
                      AND 'search_path=pg_catalog, public' = ANY (p.proconfig))
       OR has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = to_regprocedure(v_sig) AND a.grantee = 0) THEN
      RAISE EXCEPTION 'uber unlinked gap self-check 1: % must be a service-role-only definer with a pinned path', v_sig;
    END IF;
  END LOOP;
  v_sig := 'app_private.partner_place_earners(uuid,text,jsonb,text,uuid)';
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig) AND p.prosecdef)
     OR has_function_privilege('anon', v_sig, 'EXECUTE')
     OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
     OR has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 1b: % must stay a definer nobody else may call', v_sig;
  END IF;

  -- 2. The exclusions are 20261130100000's, character for character, and one
  --    row more; the guard still searches the run's two json columns that can
  --    carry what Reidey sent.
  SELECT string_agg(b.tbl || '.' || b.col, ', ') INTO v_frag
    FROM _uu_exclusions_before b
   WHERE NOT EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions() e
                      WHERE e.tbl::text = b.tbl AND e.col::text = b.col AND e.reason = b.reason);
  IF v_frag IS NOT NULL OR NOT EXISTS (SELECT 1 FROM _uu_exclusions_before) THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 2: an exclusion was lost or reworded: %', coalesce(v_frag, 'no rows before');
  END IF;
  SELECT string_agg(e.tbl || '.' || e.col, ', ') INTO v_frag
    FROM app_private.driver_reference_json_exclusions() e
   WHERE NOT EXISTS (SELECT 1 FROM _uu_exclusions_before b
                      WHERE b.tbl = e.tbl::text AND b.col = e.col::text AND b.reason = e.reason);
  IF v_frag IS DISTINCT FROM 'uber_pull_runs.unlinked' THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 2b: the exclusions added %, not exactly uber_pull_runs.unlinked', coalesce(v_frag, 'nothing');
  END IF;
  SELECT string_agg(s.col::text || '|' || s.kind, ',' ORDER BY s.col) INTO v_frag
    FROM app_private.driver_reference_columns() s WHERE s.tbl = 'uber_pull_runs';
  IF v_frag IS DISTINCT FROM 'skipped|json,unmatched|json' THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 2c: the guard reads uber_pull_runs as %', coalesce(v_frag, 'nothing');
  END IF;
  DROP TABLE _uu_exclusions_before;

  -- 3. unlinked can hold no id: probed on a copy of the table's CHECKs, so no
  --    company row is needed and no probe can pass for want of one. Every
  --    reason the writer accepts is accepted by the table.
  CREATE TEMP TABLE _uu_unlinked_probe (LIKE public.uber_pull_runs INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  BEGIN
    INSERT INTO _uu_unlinked_probe (company_id, day_key, pass, unlinked)
    SELECT gen_random_uuid(), current_date - 1, 'first',
           jsonb_agg(jsonb_build_object('name', 'A  b', 'reason', r))
      FROM unnest(ARRAY['too_many', 'name_taken', 'name_ambiguous', 'name_inactive', 'name_missing', 'rejected', 'unlinked', 'limit_reached', 'company_blocked', 'run_not_open', 'not_linked']) r;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 3: the writer''s own shape is refused';
  END;
  FOREACH v_frag IN ARRAY ARRAY[
    '{}',
    '["2f000000-0000-4000-8000-0000000000c1"]',
    '[{"name": "A", "reason": "too_many", "driver_id": "2f000000-0000-4000-8000-0000000000c1"}]',
    '[{"name": "A", "reason": "too_many", "external_driver_id": "4711"}]',
    '[{"name": "A"}]',
    '[{"name": {"id": "2f000000-0000-4000-8000-0000000000c1"}, "reason": "too_many"}]',
    '[{"name": null, "reason": "too_many"}]',
    '[{"name": "A", "reason": "manual_rows"}]',
    '[{"name": "A", "reason": "too_many"}, null]'
  ] LOOP
    BEGIN
      INSERT INTO _uu_unlinked_probe (company_id, day_key, pass, unlinked)
      VALUES (gen_random_uuid(), current_date - 1, 'first', v_frag::jsonb);
      RAISE EXCEPTION 'uber unlinked gap self-check 3b: unlinked stored %', v_frag;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  DROP TABLE _uu_unlinked_probe;

  -- 4. The sync makes a recorded unlinked earner a gap, once.
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.income_uber_day_sync(uuid,jsonb,jsonb)'::regprocedure;
  IF (length(v_src) - length(replace(v_src, 'jsonb_array_length(v_run.unlinked)', ''))) / length('jsonb_array_length(v_run.unlinked)') <> 1
     OR position('''driver_not_linked''' IN v_src) = 0 THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 4: the sync lost the unlinked gap term or the race refusal';
  END IF;

  -- 5. The placement keeps its gates and gains the three changes.
  SELECT p.prosrc INTO v_src FROM pg_proc p
   WHERE p.oid = 'app_private.partner_place_earners(uuid,text,jsonb,text,uuid)'::regprocedure;
  FOREACH v_frag IN ARRAY ARRAY[
    'IF FOUND AND v_link.status = ''rejected'' THEN',
    'ELSIF FOUND AND v_link.unlinked_at IS NOT NULL THEN',
    'FROM app_private.partner_driver_certain_match(p_company, v_partner, v_name) m;',
    'PERFORM app_private.partner_driver_link_apply(v_link_id, v_driver, p_caller, v_method);',
    'v_reason := ''limit_reached'';',
    'v_link.proposed_email',
    'app_private.partner_normalise_phone(v_link.proposed_phone)',
    'AND v_reason IN (''name_missing'', ''name_ambiguous'', ''name_inactive'', ''name_taken'') THEN',
    'WHERE l.status = ''pending'' AND l.unlinked_at IS NULL'
  ] LOOP
    IF position(v_frag IN v_src) = 0 THEN
      RAISE EXCEPTION 'uber unlinked gap self-check 5: the placement lost %', v_frag;
    END IF;
  END LOOP;
  IF position('auth.uid()' IN v_src) > 0 THEN
    RAISE EXCEPTION 'uber unlinked gap self-check 5b: the placement reads the session';
  END IF;

  RAISE NOTICE 'uber unlinked gap self-check: passed';
END
$check$;
