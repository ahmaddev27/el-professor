/*
  Trips the fleet manager exported in Reidey, taken into the Fahrtenbuch
  (owner, 24.12.2026).

  The trips are written by the kept writer
  public.fahrtenbuch_uber_trips_apply, unchanged, one call per dispatch day,
  into the month's uber_pull import. This file adds the record of what was
  exported and what happened to it, and the one door the job writes through.

  New objects:
    public.partner_trip_exports          one row per company and Uber trip
    public.partner_trip_export_cursors   how far each company has been read
    app_private.partner_trip_export_snapshots   the trip as exported
    app_private.partner_trip_export_removed     a removed trip and its links
    public.partner_trip_exports_apply           service_role
    public.partner_trip_exports_fetch_failed    service_role
  and four app_private helpers with no grant.

  A withdrawal removes exactly one trip, and only one that no note protects and
  nothing was built from. Every other trip is kept and marked.

  Additive: deploy/SCHEMA_EPOCH stays, and the previous release never reads any
  of it. tests/rls/partner-trip-exports.sql is this file's kit.
*/

-- --- 1. The record ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.partner_trip_exports (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid        NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  uber_trip_uuid uuid        NOT NULL,
  seq            bigint      NOT NULL,
  state          text        NOT NULL,
  outcome        text,
  trip_day       date,
  trip_id        uuid        REFERENCES public.fahrtenbuch_trips(id) ON DELETE SET NULL,
  -- Whether the feed itself inserted that trip; a trip that was there before is
  -- never withdrawn.
  trip_inserted  boolean     NOT NULL DEFAULT false,
  exported_at    timestamptz,
  fetched_at     timestamptz NOT NULL DEFAULT now(),
  processed_at   timestamptz,
  CONSTRAINT partner_trip_exports_once UNIQUE (company_id, uber_trip_uuid),
  CONSTRAINT partner_trip_exports_seq_check CHECK (seq >= 0),
  CONSTRAINT partner_trip_exports_state_check CHECK (state IN ('exported', 'withdrawn')),
  CONSTRAINT partner_trip_exports_outcome_check CHECK (outcome IS NULL OR outcome IN (
    'written', 'day_uploaded', 'refused_simulated_week', 'not_storable', 'failed',
    'never_written', 'removed', 'kept_linked', 'kept_in_use'))
);

CREATE INDEX IF NOT EXISTS partner_trip_exports_company_day_idx
  ON public.partner_trip_exports (company_id, trip_day);
CREATE INDEX IF NOT EXISTS partner_trip_exports_trip_idx
  ON public.partner_trip_exports (trip_id) WHERE trip_id IS NOT NULL;

COMMENT ON TABLE public.partner_trip_exports IS
  'One row per trip the fleet manager exported in Reidey: its state there and what became of it here. No name and no address. Written by partner_trip_exports_apply only (20261225100000).';

CREATE TABLE IF NOT EXISTS public.partner_trip_export_cursors (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  uuid        NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  ledger_uuid uuid,
  last_seq    bigint      NOT NULL DEFAULT 0,
  last_ok_at  timestamptz,
  last_error  text,
  CONSTRAINT partner_trip_export_cursors_once UNIQUE (company_id),
  CONSTRAINT partner_trip_export_cursors_seq_check CHECK (last_seq >= 0),
  CONSTRAINT partner_trip_export_cursors_error_check CHECK (last_error IS NULL OR last_error IN (
    'not_connected', 'seal_unreadable', 'token_rejected', 'partner_forbidden', 'route_missing',
    'cursor_ahead', 'partner_refused', 'partner_unavailable', 'partner_malformed', 'apply_failed'))
);

COMMENT ON TABLE public.partner_trip_export_cursors IS
  'How far a company''s Reidey trip export feed has been applied, and the last fetch error as a fixed code (20261225100000).';

CREATE TABLE IF NOT EXISTS app_private.partner_trip_export_snapshots (
  company_id     uuid  NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  uber_trip_uuid uuid  NOT NULL,
  trip           jsonb NOT NULL,
  PRIMARY KEY (company_id, uber_trip_uuid)
);

CREATE TABLE IF NOT EXISTS app_private.partner_trip_export_removed (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid        NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  uber_trip_uuid uuid        NOT NULL,
  removed_at     timestamptz NOT NULL DEFAULT now(),
  trip           jsonb       NOT NULL,
  note_links     jsonb       NOT NULL
);

REVOKE ALL ON app_private.partner_trip_export_snapshots FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON app_private.partner_trip_export_removed FROM PUBLIC, anon, authenticated, service_role;

-- --- 2. The tenant shape: SELECT only -----------------------------------------

DO $mig$
DECLARE
  v_table text;
  p       record;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['partner_trip_exports', 'partner_trip_export_cursors'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = v_table LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, v_table);
    END LOOP;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING ('
      'company_id = (SELECT public.get_active_company_id()) '
      'OR (SELECT public.platform_reads_company_data()))', v_table || '_select', v_table);

    -- Both context triggers, as on every table of this shape: the day a write
    -- policy is added, a view context is refused and a support session recorded.
    EXECUTE format('DROP TRIGGER IF EXISTS refuse_read_only_context_write ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER refuse_read_only_context_write BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
      'FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_read_only_context_write()', v_table);
    EXECUTE format('DROP TRIGGER IF EXISTS record_support_write ON public.%I', v_table);
    EXECUTE format(
      'CREATE TRIGGER record_support_write AFTER INSERT OR UPDATE OR DELETE ON public.%I '
      'FOR EACH ROW WHEN (current_setting(''app_private.support_write_context'', true) <> '''') '
      'EXECUTE FUNCTION app_private.record_support_write()', v_table);

    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role', v_table);
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', v_table);
  END LOOP;
END
$mig$;

-- The job reads its own cursor before it asks Reidey.
GRANT SELECT ON public.partner_trip_export_cursors TO service_role;

-- --- 3. Helpers ---------------------------------------------------------------

-- The envelope of a page: increasing sequence numbers above the cursor, one
-- entry per trip, a known state. The trip itself is judged per row, so one bad
-- trip never holds the cursor.
CREATE OR REPLACE FUNCTION app_private.partner_trip_export_entries_ok(p_after bigint, p_entries jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_uuid CONSTANT text := '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$';
  v_entry jsonb;
  v_last  bigint := p_after;
  v_seen  text[] := ARRAY[]::text[];
  v_uuid  text;
BEGIN
  IF jsonb_typeof(p_entries) IS DISTINCT FROM 'array' OR jsonb_array_length(p_entries) > 500 THEN
    RETURN false;
  END IF;
  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_entries) WITH ORDINALITY AS x(e, n) ORDER BY n LOOP
    v_uuid := v_entry ->> 'uber_trip_uuid';
    IF jsonb_typeof(v_entry -> 'seq') IS DISTINCT FROM 'number'
       OR (v_entry ->> 'seq') !~ '^[0-9]{1,15}$'
       OR (v_entry ->> 'seq')::bigint <= v_last
       OR coalesce(v_uuid !~ c_uuid, true)
       OR lower(v_uuid) = ANY (v_seen)
       OR coalesce((v_entry ->> 'state') NOT IN ('exported', 'withdrawn'), true) THEN
      RETURN false;
    END IF;
    IF v_entry ->> 'state' = 'exported' AND (
         coalesce((v_entry ->> 'exported_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$', true)
         OR coalesce(jsonb_typeof(v_entry -> 'trip') NOT IN ('object', 'null'), true)
         OR (jsonb_typeof(v_entry -> 'trip') = 'object'
             AND lower(v_entry #>> '{trip,uber_trip_uuid}') IS DISTINCT FROM lower(v_uuid))) THEN
      RETURN false;
    END IF;
    v_last := (v_entry ->> 'seq')::bigint;
    v_seen := v_seen || lower(v_uuid);
  END LOOP;
  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$fn$;

-- One entry of the feed into the record. An export starts over (no outcome); a
-- withdrawal keeps the outcome, which says whether a trip was ever written.
CREATE OR REPLACE FUNCTION app_private.partner_trip_export_record(p_company_id uuid, p_entry jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_uuid     uuid    := (p_entry ->> 'uber_trip_uuid')::uuid;
  v_exported boolean := (p_entry ->> 'state') = 'exported';
  v_trip     jsonb   := p_entry -> 'trip';
  v_at       timestamptz;
BEGIN
  -- A date that does not exist passes the shape check. It must not fail the page:
  -- without a snapshot the entry ends not_storable.
  BEGIN
    v_at := (p_entry ->> 'exported_at')::timestamptz;
  EXCEPTION WHEN data_exception THEN
    v_trip := NULL;
  END;

  INSERT INTO public.partner_trip_exports AS r
    (company_id, uber_trip_uuid, seq, state, trip_day, exported_at)
  VALUES
    (p_company_id, v_uuid, (p_entry ->> 'seq')::bigint, p_entry ->> 'state',
     app_private.uber_trip_day(v_trip ->> 'dispatched_at', v_trip ->> 'ordered_at'),
     v_at)
  ON CONFLICT ON CONSTRAINT partner_trip_exports_once DO UPDATE
     SET seq = excluded.seq, state = excluded.state,
         outcome = CASE WHEN excluded.state = 'exported' THEN NULL ELSE r.outcome END,
         trip_day = coalesce(excluded.trip_day, r.trip_day),
         exported_at = coalesce(excluded.exported_at, r.exported_at),
         fetched_at = now(), processed_at = NULL
   WHERE r.seq < excluded.seq;

  IF NOT FOUND OR NOT v_exported THEN RETURN; END IF;
  DELETE FROM app_private.partner_trip_export_snapshots s
   WHERE s.company_id = p_company_id AND s.uber_trip_uuid = v_uuid;
  IF jsonb_typeof(v_trip) = 'object' THEN
    INSERT INTO app_private.partner_trip_export_snapshots (company_id, uber_trip_uuid, trip)
    VALUES (p_company_id, v_uuid, v_trip);
  END IF;
END
$fn$;

-- One dispatch day through the writer. A raise marks this day's rows failed and
-- leaves every other day written. day_uploaded is final until a new export.
CREATE OR REPLACE FUNCTION app_private.partner_trip_export_write_day(p_company_id uuid, p_day date)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_ids     uuid[];
  v_trips   jsonb;
  v_answer  jsonb;
  v_outcome text := 'failed';
  v_before  uuid[];
BEGIN
  SELECT array_agg(r.id), jsonb_agg(s.trip ORDER BY r.seq)
    INTO v_ids, v_trips
    FROM public.partner_trip_exports r
    JOIN app_private.partner_trip_export_snapshots s
      ON s.company_id = r.company_id AND s.uber_trip_uuid = r.uber_trip_uuid
   WHERE r.company_id = p_company_id AND r.trip_day = p_day AND r.state = 'exported'
     AND (r.outcome IS NULL OR r.outcome = 'failed');
  IF v_ids IS NULL THEN RETURN; END IF;

  -- The writer skips a trip that is already there and does not say which.
  SELECT coalesce(array_agg(t.uber_trip_uuid), '{}') INTO v_before
    FROM public.fahrtenbuch_trips t
    JOIN public.partner_trip_exports r
      ON r.company_id = t.company_id AND r.uber_trip_uuid = t.uber_trip_uuid
   WHERE r.id = ANY (v_ids);

  BEGIN
    v_answer := public.fahrtenbuch_uber_trips_apply(p_company_id, p_day, p_day, ARRAY[p_day], v_trips);
    v_outcome := CASE v_answer #>> '{days,0,outcome}'
                   WHEN 'day_uploaded' THEN 'day_uploaded'
                   WHEN 'refused' THEN 'refused_simulated_week'
                   ELSE 'failed'
                 END;
  EXCEPTION WHEN OTHERS THEN
    v_outcome := 'failed';
  END;

  UPDATE public.partner_trip_exports r
     SET trip_id = t.id,
         trip_inserted = CASE
           WHEN t.id IS NULL THEN false
           WHEN t.uber_trip_uuid = ANY (v_before)
             THEN r.trip_inserted AND r.trip_id IS NOT DISTINCT FROM t.id
           ELSE true
         END,
         outcome = CASE WHEN t.id IS NOT NULL THEN 'written' ELSE v_outcome END,
         processed_at = clock_timestamp()
    FROM public.partner_trip_exports same
    LEFT JOIN public.fahrtenbuch_trips t
      ON t.company_id = same.company_id AND t.uber_trip_uuid = same.uber_trip_uuid
   WHERE same.id = r.id AND r.id = ANY (v_ids);
END
$fn$;

-- Whether anything was built from a trip: a plan, a reassignment, or a saved
-- reconciliation of its month. Deleting one of those would change a document.
CREATE OR REPLACE FUNCTION app_private.partner_trip_export_in_use(p_trip public.fahrtenbuch_trips)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN p_trip.assignment_planning_run_id IS NOT NULL
    OR p_trip.assigned_driver_id IS DISTINCT FROM p_trip.original_driver_id
    OR (p_trip.original_driver_id IS NULL
        AND p_trip.assigned_driver_name IS DISTINCT FROM p_trip.original_driver_name)
    OR EXISTS (SELECT 1 FROM public.fahrtenbuch_assignment_audit a WHERE a.trip_id = p_trip.id)
    OR EXISTS (SELECT 1 FROM public.monthly_plan_block_trips m
                WHERE m.company_id = p_trip.company_id AND m.trip_id = p_trip.id)
    OR EXISTS (SELECT 1 FROM public.company_planning_runs c WHERE c.import_id = p_trip.import_id)
    OR EXISTS (SELECT 1 FROM public.historical_reconciliations h WHERE h.import_id = p_trip.import_id)
    OR EXISTS (SELECT 1 FROM public.historical_wh_saved_plans w WHERE w.import_id = p_trip.import_id);
END
$fn$;

-- One withdrawn trip. The row lock comes first and the link check is a new
-- statement, so a note linked at the same moment cannot be cascaded away.
CREATE OR REPLACE FUNCTION app_private.partner_trip_export_withdraw(
  p_company_id uuid, p_uuid uuid, p_inserted boolean, p_trip_id uuid
)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_trip public.fahrtenbuch_trips;
BEGIN
  -- Only a trip the feed itself inserted is ever removed.
  IF p_inserted IS NOT TRUE THEN RETURN 'never_written'; END IF;
  IF p_trip_id IS NULL THEN RETURN 'removed'; END IF;

  SELECT * INTO v_trip FROM public.fahrtenbuch_trips t
   WHERE t.company_id = p_company_id AND t.uber_trip_uuid = p_uuid
     FOR UPDATE;
  IF NOT FOUND THEN RETURN 'removed'; END IF;

  IF EXISTS (SELECT 1 FROM public.driver_note_trips l
              WHERE l.trip_id = v_trip.id AND l.removed_at IS NULL) THEN
    RETURN 'kept_linked';
  END IF;
  IF app_private.partner_trip_export_in_use(v_trip) THEN
    RETURN 'kept_in_use';
  END IF;

  -- The delete cascades to the old, removed note links; keep them first.
  INSERT INTO app_private.partner_trip_export_removed (company_id, uber_trip_uuid, trip, note_links)
  SELECT p_company_id, p_uuid, to_jsonb(v_trip),
         coalesce((SELECT jsonb_agg(to_jsonb(l)) FROM public.driver_note_trips l
                    WHERE l.trip_id = v_trip.id), '[]'::jsonb);
  DELETE FROM public.fahrtenbuch_trips
   WHERE company_id = p_company_id AND uber_trip_uuid = p_uuid;
  UPDATE public.fahrtenbuch_imports SET row_count = greatest(row_count - 1, 0)
   WHERE id = v_trip.import_id;
  RETURN 'removed';
END
$fn$;

-- --- 4. The job's two doors ---------------------------------------------------

CREATE OR REPLACE FUNCTION public.partner_trip_exports_apply(
  p_company_id uuid, p_ledger_uuid uuid, p_after bigint, p_entries jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_bad CONSTANT text := 'partner_trip_exports_apply: invalid arguments';
  v_cursor  public.partner_trip_export_cursors;
  v_started timestamptz := clock_timestamp();
  v_entry   jsonb;
  v_day     date;
  v_row     record;
  v_last    bigint;
  v_counts  jsonb;
  v_outcome text;
BEGIN
  IF p_company_id IS NULL OR p_ledger_uuid IS NULL OR p_after IS NULL OR p_after < 0
     OR NOT app_private.partner_trip_export_entries_ok(p_after, p_entries) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;

  -- The writer's own company gate: a lapsed company is stored nothing.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_blocked');
  END IF;

  INSERT INTO public.partner_trip_export_cursors (company_id) VALUES (p_company_id)
  ON CONFLICT ON CONSTRAINT partner_trip_export_cursors_once DO NOTHING;
  SELECT * INTO v_cursor FROM public.partner_trip_export_cursors c
   WHERE c.company_id = p_company_id FOR UPDATE;

  -- A new ledger counts from zero again.
  IF p_after IS DISTINCT FROM
     (CASE WHEN v_cursor.ledger_uuid IS NOT DISTINCT FROM p_ledger_uuid THEN v_cursor.last_seq ELSE 0 END) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cursor_moved');
  END IF;
  IF v_cursor.ledger_uuid IS DISTINCT FROM p_ledger_uuid THEN
    UPDATE public.partner_trip_exports SET seq = 0 WHERE company_id = p_company_id;
  END IF;

  v_last := p_after;
  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_entries) WITH ORDINALITY AS x(e, n) ORDER BY n LOOP
    PERFORM app_private.partner_trip_export_record(p_company_id, v_entry);
    v_last := (v_entry ->> 'seq')::bigint;
  END LOOP;

  -- The writer raises for the whole call on one trip it cannot take.
  UPDATE public.partner_trip_exports r
     SET outcome = 'not_storable', processed_at = clock_timestamp()
   WHERE r.company_id = p_company_id AND r.state = 'exported'
     AND (r.outcome IS NULL OR r.outcome = 'failed')
     AND (r.trip_day IS NULL OR NOT EXISTS (
           SELECT 1 FROM app_private.partner_trip_export_snapshots s
            WHERE s.company_id = r.company_id AND s.uber_trip_uuid = r.uber_trip_uuid
              AND app_private.uber_trip_valid(s.trip)));

  -- New rows, and the rows a previous run could not write.
  FOR v_day IN
    SELECT DISTINCT r.trip_day FROM public.partner_trip_exports r
     WHERE r.company_id = p_company_id AND r.state = 'exported'
       AND (r.outcome IS NULL OR r.outcome = 'failed')
     ORDER BY r.trip_day
  LOOP
    PERFORM app_private.partner_trip_export_write_day(p_company_id, v_day);
  END LOOP;

  FOR v_row IN
    SELECT r.id, r.uber_trip_uuid, r.trip_inserted, r.trip_id FROM public.partner_trip_exports r
     WHERE r.company_id = p_company_id AND r.state = 'withdrawn' AND r.processed_at IS NULL
     ORDER BY r.seq
  LOOP
    -- Called before the UPDATE, never inside it: deleting the trip sets this
    -- row's trip_id to NULL, which PostgreSQL refuses on a row being updated.
    v_outcome := app_private.partner_trip_export_withdraw(
      p_company_id, v_row.uber_trip_uuid, v_row.trip_inserted, v_row.trip_id);
    UPDATE public.partner_trip_exports
       SET outcome = v_outcome, processed_at = clock_timestamp()
     WHERE id = v_row.id;
  END LOOP;

  UPDATE public.partner_trip_export_cursors
     SET ledger_uuid = p_ledger_uuid, last_seq = v_last, last_ok_at = now(), last_error = NULL
   WHERE company_id = p_company_id;

  SELECT coalesce(jsonb_object_agg(o.outcome, o.n), '{}'::jsonb) INTO v_counts
    FROM (SELECT r.outcome, count(*) AS n FROM public.partner_trip_exports r
           WHERE r.company_id = p_company_id AND r.processed_at >= v_started
           GROUP BY r.outcome) o;
  RETURN jsonb_build_object('ok', true, 'last_seq', v_last, 'outcomes', v_counts);
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb) IS
  'Applies one page of a company''s Reidey trip export feed: records it, writes each dispatch day through fahrtenbuch_uber_trips_apply, handles withdrawals and moves the cursor, in one transaction. Service role only (20261225100000).';

CREATE OR REPLACE FUNCTION public.partner_trip_exports_fetch_failed(p_company_id uuid, p_error text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF p_company_id IS NULL OR p_error IS NULL THEN
    RAISE EXCEPTION 'partner_trip_exports_fetch_failed: invalid arguments' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.partner_trip_export_cursors (company_id, last_error)
  VALUES (p_company_id, p_error)
  ON CONFLICT ON CONSTRAINT partner_trip_export_cursors_once DO UPDATE SET last_error = excluded.last_error;
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_fetch_failed(uuid, text) IS
  'Records why a company''s export feed could not be read, as one of a fixed list of codes. The cursor does not move. Service role only (20261225100000).';

-- --- 5. Grants ----------------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.partner_trip_export_entries_ok(bigint, jsonb)',
    'app_private.partner_trip_export_record(uuid, jsonb)',
    'app_private.partner_trip_export_write_day(uuid, date)',
    'app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)',
    'app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)',
    'public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)',
    'public.partner_trip_exports_fetch_failed(uuid, text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

GRANT EXECUTE ON FUNCTION public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_trip_exports_fetch_failed(uuid, text) TO service_role;

-- --- 6. Self-check ------------------------------------------------------------

DO $check$
DECLARE
  v_wrong text;
BEGIN
  SELECT string_agg(v.sig, ', ') INTO v_wrong
    FROM (VALUES
      ('public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)'),
      ('public.partner_trip_exports_fetch_failed(uuid, text)')
    ) AS v(sig)
   WHERE has_function_privilege('anon', v.sig, 'EXECUTE')
      OR has_function_privilege('authenticated', v.sig, 'EXECUTE')
      OR NOT has_function_privilege('service_role', v.sig, 'EXECUTE');
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'trip exports self-check: EXECUTE must be service_role only on %', v_wrong;
  END IF;

  SELECT string_agg(t.name, ', ') INTO v_wrong
    FROM (VALUES ('partner_trip_exports'), ('partner_trip_export_cursors')) AS t(name)
   WHERE has_table_privilege('anon', 'public.' || t.name, 'SELECT,INSERT,UPDATE,DELETE')
      OR has_table_privilege('authenticated', 'public.' || t.name, 'INSERT,UPDATE,DELETE')
      OR has_table_privilege('service_role', 'public.' || t.name, 'INSERT,UPDATE,DELETE')
      OR NOT has_table_privilege('authenticated', 'public.' || t.name, 'SELECT')
      OR (SELECT count(*) FROM pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = t.name AND p.cmd = 'SELECT') IS DISTINCT FROM 1
      OR (SELECT count(*) FROM pg_policies p
           WHERE p.schemaname = 'public' AND p.tablename = t.name) IS DISTINCT FROM 1
      OR (SELECT count(*) FROM pg_trigger g
           WHERE g.tgrelid = ('public.' || t.name)::regclass
             AND g.tgname IN ('refuse_read_only_context_write', 'record_support_write')) IS DISTINCT FROM 2;
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'trip exports self-check: wrong shape on %', v_wrong;
  END IF;
END
$check$;
