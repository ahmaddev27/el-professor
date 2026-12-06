-- # Fahrten zur Notiz: protected trips (geschützte Fahrten)
--
-- ## What this is
--
-- A driver note (accident, police check, ...) may name one or more Fahrtenbuch
-- trips. A trip that carries a live reference is PROTECTED: its driver is never
-- changed again, by any path, and nothing around it can be deleted. The owner's
-- reason (06.12.2026): a driver showed the police the rides on his phone, and
-- the company's record of those rides must never differ from what was shown.
--
-- Storage is a link table, not a trip column, because fahrtenbuch_trips is
-- append-only: a column there would mean restating its 33-column immutability
-- trigger, that trigger's self-check and the matrix. A link also lets one trip
-- belong to several notes and one note to several trips.
--
-- A trip is protected while it has a LIVE link (`removed_at IS NULL`). A link is
-- removed softly (`removed_at`, `removed_by`, `removed_reason`) and a removed
-- link is final: protecting the trip again is a new row. A rejected note keeps
-- protecting until a person removes its links.
--
-- ## The table
--
-- public.driver_note_trips, columns as the contract fixes them. Partial UNIQUE
-- (note_id, trip_id) WHERE removed_at IS NULL, so one note names a trip once
-- while it is live and a removed row never blocks a new one. Two indexes for the
-- cascades (trip_id, note_id) and one partial index (company_id, trip_id) WHERE
-- removed_at IS NULL for the readers. The CHECKs are NULL-proof: a link carries
-- a reason exactly when it is removed, the reason is at most 500 characters and
-- is not blank.
--
-- ## Access
--
--   SELECT   company_id = (SELECT get_active_company_id())
--            OR (SELECT platform_reads_company_data())
--   INSERT   (company_id = (SELECT get_active_company_id())
--             AND (SELECT current_role_permits('notes', true))
--             AND created_by = (SELECT auth.uid()))
--            OR (SELECT platform_writes_company_data())
--   UPDATE   the same predicate as USING and as WITH CHECK, without the
--            created_by term (which is what refuses a move between companies)
--   DELETE   no policy, and DELETE and TRUNCATE are revoked from every API role
--
-- `created_by = auth.uid()` on INSERT is the "as whom" rule that
-- fahrtenbuch_imports.imported_by carries: the page says whether you may write,
-- never as whom. anon holds nothing on the table. Because its policies name
-- get_active_company_id() the table carries both tenant triggers,
-- refuse_read_only_context_write (a view context writes nothing) and
-- record_support_write (a support session's rows are audited), derived from the
-- policies and not from who writes today (tests/rls/platform-contexts.sql
-- section 14, tests/rls/support-write-audit.sql section 1).
--
-- `removed_reason` is the operator's own justification and is deliberately NOT
-- added to app_private.support_write_redaction_pattern(): a support session's
-- audit row copies it like any other short text column, and
-- tests/rls/support-write-redaction.sql stays as it is.
--
-- ## The walls (every one is a database trigger or a spliced RPC body)
--
--   app_private.trip_is_protected(uuid)  the one question every wall asks.
--     STABLE, SECURITY DEFINER, ungated on purpose: a company gate would make
--     the walls fail OPEN for the service role, for a migration and for a
--     company-less support account. No EXECUTE for any API role; no public copy,
--     the browser reads driver_note_trips itself through RLS. It answers false,
--     never NULL, for a NULL or unknown id.
--
--   link INSERT trigger  refuses, in this order: a row that arrives already
--     removed (link_removal_only), a trip or note of another company than the
--     row's (company_mismatch; a note with no company counts as another), a
--     cancelled trip (trip_canceled), a simulated trip (trip_simulated), a trip
--     whose assigned driver is no longer the imported one (trip_already_
--     reassigned, DETAIL the planning run that moved it). A trip of another
--     driver than the note's is allowed: the office knows better. The trip row
--     is read FOR SHARE, so an apply that reassigns the trip and this link
--     serialize and the loser re-reads. An unknown trip or note is left to the
--     foreign key, which refuses it with 23503.
--
--   link UPDATE guard  (link_removal_only) the one thing a link can do is be
--     removed once: id, company_id, note_id, trip_id and created_at never change;
--     created_by and removed_by may change only to NULL, because the auth.users
--     ON DELETE SET NULL actions arrive here as UPDATEs and must pass;
--     removed_at goes from NULL to a value once and then stays; the reason
--     changes only with the removal. On the removal the trigger overwrites
--     removed_at with now() and removed_by with auth.uid(), whatever the client
--     sent.
--
--   fahrtenbuch_trips  BEFORE UPDATE OF assigned_driver_id, assigned_driver_name:
--     a change of either value on a protected trip is refused (trip_protected).
--     Those two columns only: the lineage columns (assignment_planning_run_id,
--     assignment_applied_at/by, assignment_source, assignment_block_id,
--     confirmed_by/at, plausibility_status, updated_at) stay writable, or every
--     apply, every replace and replace's detach would be refused for a month
--     holding a protected trip whose driver never moved. The immutability
--     trigger is not restated. BEFORE DELETE of a protected trip is refused too.
--
--   driver_notes and fahrtenbuch_imports  BEFORE DELETE: a note with live links
--     (note_has_protected_trips) and an import holding protected trips
--     (import_has_protected_trips) cannot be deleted. Remove the links first.
--     Every one of these stands aside once the company row is gone, so a company
--     hard delete still cascades through.
--
--   reassign_fahrtenbuch_trip  refuses a cancelled trip (trip_canceled) and a
--     protected trip (trip_protected) after its own company, state and page
--     gates and the trip read.
--
--   apply_monthly_planning_run and replace_monthly_planning_run  refuse the
--     WHOLE call (protected_trip_in_change_set, DETAIL "first trip id; count")
--     when a change row would move a protected trip to another driver. Never a
--     silent skip: apply_summary_json.updated_trips is re-verified at
--     finalization. A protected trip with the same driver passes and takes the
--     run's lineage like every other trip.
--
-- The RPC bodies are changed from the catalogue, the way 20260921110010 and
-- 20260923130000 did it: pg_get_functiondef, an anchor that must match exactly
-- once or the migration fails changing nothing, one block spliced in, CREATE OR
-- REPLACE (which keeps owner, ACL and search_path). The self-check re-asserts
-- the new fragment and every load-bearing fragment of the old body.
--
-- ## The RPC owner
--
-- On the live databases the three RPCs may belong to the non-superuser
-- `postgres`, which reads app_private through pg_read_all_data and executes
-- none of its functions. A SECURITY DEFINER function runs as its owner, so the
-- helper is granted to every non-superuser owner of the three, and the
-- self-check fails the release unless each owner can execute it and use the
-- schema: better a refused release than a planning apply failing at call time.
--
-- ## Compatibility
--
-- Additive, so deploy/SCHEMA_EPOCH is NOT bumped. The previous release never
-- writes driver_note_trips, and its planning screens send protected trips like
-- any other; with no links nothing is refused, and a rollback leaves links that
-- the previous browser simply does not read while the database walls stay.
-- Tests: tests/rls/driver-note-trips.sql and the table's lines in matrix.sql,
-- tenant-state.sql, permission-coverage.sql, platform-contexts.sql and
-- support-write-audit.sql.

-- ─── 1. the table ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.driver_note_trips (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id     uuid        NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  note_id        uuid        NOT NULL REFERENCES public.driver_notes (id) ON DELETE CASCADE,
  trip_id        uuid        NOT NULL REFERENCES public.fahrtenbuch_trips (id) ON DELETE CASCADE,
  created_by     uuid        REFERENCES auth.users (id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  removed_at     timestamptz,
  removed_by     uuid        REFERENCES auth.users (id) ON DELETE SET NULL,
  removed_reason text,
  CONSTRAINT driver_note_trips_removal_shape
    CHECK ((removed_at IS NULL) IS NOT DISTINCT FROM (removed_reason IS NULL)),
  CONSTRAINT driver_note_trips_reason_length
    CHECK (removed_reason IS NULL OR char_length(removed_reason) <= 500),
  CONSTRAINT driver_note_trips_reason_not_blank
    CHECK (removed_reason IS NULL OR btrim(removed_reason) <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS driver_note_trips_live_unique
  ON public.driver_note_trips (note_id, trip_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS driver_note_trips_live_company_trip
  ON public.driver_note_trips (company_id, trip_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS driver_note_trips_trip_id ON public.driver_note_trips (trip_id);
CREATE INDEX IF NOT EXISTS driver_note_trips_note_id ON public.driver_note_trips (note_id);

COMMENT ON TABLE public.driver_note_trips IS
  'Links a driver note to the Fahrtenbuch trips it names. A trip with a live link (removed_at IS NULL) is protected: its driver never changes and nothing around it is deleted. A link is removed softly and a removed link is final. 20261206140000.';

-- ─── 2. the one question every wall asks ────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.trip_is_protected(p_trip_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.driver_note_trips l
     WHERE l.trip_id = p_trip_id AND l.removed_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION app_private.trip_is_protected(uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION app_private.trip_is_protected(uuid) IS
  'True while the trip has a live driver_note_trips link; false, never NULL, for a NULL or unknown id. Ungated on purpose (a company gate would fail open for the service role and for a company-less support account). 20261206140000.';

-- ─── 3. the link table's own triggers ───────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.driver_note_trips_check_insert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_trip public.fahrtenbuch_trips%ROWTYPE;
BEGIN
  IF NEW.removed_at IS NOT NULL OR NEW.removed_by IS NOT NULL OR NEW.removed_reason IS NOT NULL THEN
    RAISE EXCEPTION 'Ein Verweis auf eine Fahrt wird immer aktiv angelegt und erst später entfernt.'
      USING ERRCODE = 'P0001', HINT = 'link_removal_only';
  END IF;

  -- The caller's company first. This function runs before the INSERT policy's
  -- WITH CHECK, as its owner, so without this test a caller naming another
  -- company would learn that company's trip state from the hints below. A
  -- request with no end user's token (a migration, the service role) is not
  -- confined by RLS either, and is not asked.
  IF app_private.jwt_has_subject()
     AND NEW.company_id IS DISTINCT FROM public.get_active_company_id() THEN
    RAISE EXCEPTION 'Die Fahrt und die Notiz müssen zum selben Unternehmen gehören.'
      USING ERRCODE = '42501', HINT = 'company_mismatch';
  END IF;

  -- Only the row's own company is read, so a trip or note of another company
  -- gets exactly the answer a missing one gets. FOR SHARE: an apply that
  -- reassigns this trip and this link serialize, and the loser re-reads the row.
  SELECT * INTO v_trip FROM public.fahrtenbuch_trips t
   WHERE t.id = NEW.trip_id AND t.company_id = NEW.company_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Die Fahrt und die Notiz müssen zum selben Unternehmen gehören.'
      USING ERRCODE = 'P0001', HINT = 'company_mismatch';
  END IF;

  PERFORM 1 FROM public.driver_notes n WHERE n.id = NEW.note_id AND n.company_id = NEW.company_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Die Fahrt und die Notiz müssen zum selben Unternehmen gehören.'
      USING ERRCODE = 'P0001', HINT = 'company_mismatch';
  END IF;

  IF v_trip.is_canceled IS TRUE THEN
    RAISE EXCEPTION 'Eine stornierte Fahrt kann nicht geschützt werden.'
      USING ERRCODE = 'P0001', HINT = 'trip_canceled';
  END IF;

  IF v_trip.is_simulated IS TRUE THEN
    RAISE EXCEPTION 'Eine simulierte Fahrt kann nicht geschützt werden.'
      USING ERRCODE = 'P0001', HINT = 'trip_simulated';
  END IF;

  IF v_trip.assigned_driver_id IS DISTINCT FROM v_trip.original_driver_id THEN
    RAISE EXCEPTION 'Die Fahrt wurde bereits einem anderen Fahrer zugewiesen und kann nicht mehr geschützt werden.'
      USING ERRCODE = 'P0001', HINT = 'trip_already_reassigned',
            DETAIL = coalesce(v_trip.assignment_planning_run_id::text, '');
  END IF;

  IF v_trip.assigned_driver_id IS NULL AND v_trip.original_driver_id IS NULL
     AND v_trip.assigned_driver_name IS DISTINCT FROM v_trip.original_driver_name THEN
    RAISE EXCEPTION 'Die Fahrt wurde bereits einem anderen Fahrer zugewiesen und kann nicht mehr geschützt werden.'
      USING ERRCODE = 'P0001', HINT = 'trip_already_reassigned',
            DETAIL = coalesce(v_trip.assignment_planning_run_id::text, '');
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.driver_note_trips_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_removing boolean := OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.note_id IS DISTINCT FROM OLD.note_id
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Ein Verweis auf eine Fahrt kann nur entfernt, nicht geändert werden.'
      USING ERRCODE = 'P0001', HINT = 'link_removal_only';
  END IF;

  -- The auth.users ON DELETE SET NULL actions arrive here: to NULL only.
  IF NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL THEN
    RAISE EXCEPTION 'Ein Verweis auf eine Fahrt kann nur entfernt, nicht geändert werden.'
      USING ERRCODE = 'P0001', HINT = 'link_removal_only';
  END IF;

  IF v_removing THEN
    NEW.removed_at := now();
    NEW.removed_by := auth.uid();
    RETURN NEW;
  END IF;

  IF NEW.removed_at IS DISTINCT FROM OLD.removed_at
     OR NEW.removed_reason IS DISTINCT FROM OLD.removed_reason
     OR (NEW.removed_by IS DISTINCT FROM OLD.removed_by AND NEW.removed_by IS NOT NULL) THEN
    RAISE EXCEPTION 'Ein Verweis auf eine Fahrt kann nur einmal entfernt werden und bleibt danach unverändert.'
      USING ERRCODE = 'P0001', HINT = 'link_removal_only';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION app_private.driver_note_trips_check_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.driver_note_trips_guard_update() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS driver_note_trips_check_insert ON public.driver_note_trips;
CREATE TRIGGER driver_note_trips_check_insert
  BEFORE INSERT ON public.driver_note_trips
  FOR EACH ROW EXECUTE FUNCTION app_private.driver_note_trips_check_insert();
ALTER TABLE public.driver_note_trips ENABLE ALWAYS TRIGGER driver_note_trips_check_insert;

DROP TRIGGER IF EXISTS driver_note_trips_guard_update ON public.driver_note_trips;
CREATE TRIGGER driver_note_trips_guard_update
  BEFORE UPDATE ON public.driver_note_trips
  FOR EACH ROW EXECUTE FUNCTION app_private.driver_note_trips_guard_update();
ALTER TABLE public.driver_note_trips ENABLE ALWAYS TRIGGER driver_note_trips_guard_update;

-- ─── 4. access: policies, tenant triggers, privileges ───────────────────────

ALTER TABLE public.driver_note_trips ENABLE ROW LEVEL SECURITY;

DO $mig$
DECLARE
  v_tbl    constant text := 'driver_note_trips';
  p        record;
  v_tenant constant text := 'company_id = (SELECT public.get_active_company_id())';
  v_reads  constant text := '(SELECT public.platform_reads_company_data())';
  v_writes constant text := '(SELECT public.platform_writes_company_data())';
  v_gate   constant text := '(SELECT public.current_role_permits(''notes'', true))';
  v_where  text;
  v_ins    text;
BEGIN
  v_where := v_tenant || ' AND ' || v_gate;
  v_ins   := v_where || ' AND created_by = (SELECT auth.uid())';

  FOR p IN
    SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, v_tbl);
  END LOOP;

  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s OR %s)',
    v_tbl || '_select', v_tbl, v_tenant, v_reads);
  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK ((%s) OR %s)',
    v_tbl || '_insert', v_tbl, v_ins, v_writes);
  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated '
    'USING ((%s) OR %s) WITH CHECK ((%s) OR %s)',
    v_tbl || '_update', v_tbl, v_where, v_writes, v_where, v_writes);

  EXECUTE format('DROP TRIGGER IF EXISTS refuse_read_only_context_write ON public.%I', v_tbl);
  EXECUTE format(
    'CREATE TRIGGER refuse_read_only_context_write '
    'BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
    'FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_read_only_context_write()', v_tbl);

  EXECUTE format('DROP TRIGGER IF EXISTS record_support_write ON public.%I', v_tbl);
  EXECUTE format(
    'CREATE TRIGGER record_support_write '
    'AFTER INSERT OR UPDATE OR DELETE ON public.%I '
    'FOR EACH ROW '
    'WHEN (current_setting(%L, true) <> %L) '
    'EXECUTE FUNCTION app_private.record_support_write()',
    v_tbl, 'app_private.support_write_context', '');
END $mig$;

REVOKE ALL ON TABLE public.driver_note_trips FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.driver_note_trips TO authenticated;

-- ─── 5. the walls around the record ─────────────────────────────────────────
--
--  Each of these is SECURITY DEFINER (it must see the link table whatever the
--  caller's row security, and it names app_private, which no API role may use),
--  ENABLE ALWAYS (session_replication_role = replica must not skip it) and
--  refuses for every role, the owner and the service role included. Each stands
--  aside once the company row is gone: the company's own delete cascades here
--  after its row has been deleted, and a company hard delete must still work.

CREATE OR REPLACE FUNCTION app_private.protected_trip_driver_wall()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- The cheap test first: this trigger fires on every apply, for every row.
  IF NEW.assigned_driver_id IS NOT DISTINCT FROM OLD.assigned_driver_id
     AND NEW.assigned_driver_name IS NOT DISTINCT FROM OLD.assigned_driver_name THEN
    RETURN NEW;
  END IF;

  IF NOT app_private.trip_is_protected(OLD.id) THEN
    RETURN NEW;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Die Fahrt ist durch eine Notiz geschützt: der Fahrer kann nicht geändert werden.'
    USING ERRCODE = 'P0001', HINT = 'trip_protected', DETAIL = OLD.id::text;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.protected_trip_delete_wall()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.company_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RETURN OLD;
  END IF;

  IF app_private.trip_is_protected(OLD.id) THEN
    RAISE EXCEPTION 'Die Fahrt ist durch eine Notiz geschützt und kann nicht gelöscht werden.'
      USING ERRCODE = '23503', HINT = 'trip_protected', DETAIL = OLD.id::text;
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.driver_notes_keep_protected_trips()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_links bigint;
BEGIN
  IF OLD.company_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RETURN OLD;
  END IF;

  SELECT count(*) INTO v_links
    FROM public.driver_note_trips l
   WHERE l.note_id = OLD.id AND l.removed_at IS NULL;

  IF v_links > 0 THEN
    RAISE EXCEPTION 'Die Notiz hat noch geschützte Fahrten und kann nicht gelöscht werden. Entfernen Sie zuerst die Verweise.'
      USING ERRCODE = '23503', HINT = 'note_has_protected_trips', DETAIL = v_links::text;
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION app_private.protected_import_delete_wall()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_trips bigint;
BEGIN
  IF OLD.company_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RETURN OLD;
  END IF;

  SELECT count(DISTINCT l.trip_id) INTO v_trips
    FROM public.driver_note_trips l
    JOIN public.fahrtenbuch_trips t ON t.id = l.trip_id
   WHERE l.company_id = OLD.company_id AND l.removed_at IS NULL AND t.import_id = OLD.id;

  IF v_trips > 0 THEN
    RAISE EXCEPTION 'Der Import enthält noch geschützte Fahrten und kann nicht gelöscht werden. Entfernen Sie zuerst die Verweise.'
      USING ERRCODE = '23503', HINT = 'import_has_protected_trips', DETAIL = v_trips::text;
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION app_private.protected_trip_driver_wall() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.protected_trip_delete_wall() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.driver_notes_keep_protected_trips() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.protected_import_delete_wall() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS protect_fahrtenbuch_note_trip_driver ON public.fahrtenbuch_trips;
CREATE TRIGGER protect_fahrtenbuch_note_trip_driver
  BEFORE UPDATE OF assigned_driver_id, assigned_driver_name ON public.fahrtenbuch_trips
  FOR EACH ROW EXECUTE FUNCTION app_private.protected_trip_driver_wall();
ALTER TABLE public.fahrtenbuch_trips ENABLE ALWAYS TRIGGER protect_fahrtenbuch_note_trip_driver;

DROP TRIGGER IF EXISTS fahrtenbuch_trips_keep_protected_delete ON public.fahrtenbuch_trips;
CREATE TRIGGER fahrtenbuch_trips_keep_protected_delete
  BEFORE DELETE ON public.fahrtenbuch_trips
  FOR EACH ROW EXECUTE FUNCTION app_private.protected_trip_delete_wall();
ALTER TABLE public.fahrtenbuch_trips ENABLE ALWAYS TRIGGER fahrtenbuch_trips_keep_protected_delete;

DROP TRIGGER IF EXISTS driver_notes_keep_protected_trips ON public.driver_notes;
CREATE TRIGGER driver_notes_keep_protected_trips
  BEFORE DELETE ON public.driver_notes
  FOR EACH ROW EXECUTE FUNCTION app_private.driver_notes_keep_protected_trips();
ALTER TABLE public.driver_notes ENABLE ALWAYS TRIGGER driver_notes_keep_protected_trips;

DROP TRIGGER IF EXISTS fahrtenbuch_imports_keep_protected_trips ON public.fahrtenbuch_imports;
CREATE TRIGGER fahrtenbuch_imports_keep_protected_trips
  BEFORE DELETE ON public.fahrtenbuch_imports
  FOR EACH ROW EXECUTE FUNCTION app_private.protected_import_delete_wall();
ALTER TABLE public.fahrtenbuch_imports ENABLE ALWAYS TRIGGER fahrtenbuch_imports_keep_protected_trips;

-- ─── 6. the three RPCs, spliced from the catalogue ──────────────────────────
--
-- Each anchor must match exactly once or the migration fails and changes
-- nothing. The bodies in production carry no indentation and were rewritten by
-- 20260917130000, 20260923130000 and 20260928110000, so every anchor is
-- whitespace tolerant and derived from the text as it stands now.

DO $mig$
DECLARE
  -- reassign: after the cross-company check on the trip it read.
  c_anchor_reassign CONSTANT text :=
    '(IF\s+v_trip\.company_id\s*<>\s*v_caller_company\s+THEN\s*'
    || 'RAISE\s+EXCEPTION\s+''reassign_fahrtenbuch_trip: cross-company access denied''\s*;\s*'
    || 'END\s+IF\s*;)';
  -- apply and replace: in front of the change-row loop.
  c_anchor_loop CONSTANT text :=
    '(FOR\s+v_row\s+IN\s+SELECT\s+\*\s+FROM\s+jsonb_array_elements\(\s*p_payload->''change_rows''\s*\)\s*LOOP)';

  c_block_reassign CONSTANT text := $blk$

-- 20261206140000: a cancelled trip is never reassigned, and a trip a note
-- protects keeps its driver. The trigger on fahrtenbuch_trips refuses it as
-- well; this is the reason the screen can show.
IF v_trip.is_canceled IS TRUE THEN
RAISE EXCEPTION 'reassign_fahrtenbuch_trip: Eine stornierte Fahrt kann nicht neu zugewiesen werden.'
USING ERRCODE = 'P0001', HINT = 'trip_canceled', DETAIL = p_trip_id::text;
END IF;
IF app_private.trip_is_protected(p_trip_id) THEN
RAISE EXCEPTION 'reassign_fahrtenbuch_trip: Die Fahrt ist durch eine Notiz geschützt: der Fahrer kann nicht geändert werden.'
USING ERRCODE = 'P0001', HINT = 'trip_protected', DETAIL = p_trip_id::text;
END IF;$blk$;

  c_block_planning CONSTANT text := $blk$
-- 20261206140000: a change row that would move a protected trip to another
-- driver refuses the WHOLE call. Never a silent skip: updated_trips is
-- re-verified at finalization. The same driver, id and name as stored,
-- passes and takes the lineage.
DECLARE
v_protected_count integer;
v_protected_first uuid;
BEGIN
SELECT count(*), (array_agg(ft.id ORDER BY ft.id))[1]
INTO v_protected_count, v_protected_first
FROM jsonb_array_elements(COALESCE(p_payload->'change_rows', '[]'::jsonb)) AS cr(r)
JOIN fahrtenbuch_trips ft
ON ft.id = (cr.r->>'trip_id')::uuid
AND ft.company_id = v_company
AND ft.is_canceled = false
WHERE COALESCE((cr.r->>'is_canceled')::bool, false) = false
AND app_private.trip_is_protected(ft.id)
-- the wall's own predicate on the two values the loop writes, so no run
-- reaches the trips trigger's generic trip_protected
AND (NULLIF(cr.r->>'driver_id','')::uuid IS DISTINCT FROM ft.assigned_driver_id
OR (cr.r->>'driver_name') IS DISTINCT FROM ft.assigned_driver_name);
IF v_protected_count > 0 THEN
RAISE EXCEPTION 'Die Planung würde % geschützte Fahrt(en) einem anderen Fahrer zuweisen.', v_protected_count
USING ERRCODE = 'P0001', HINT = 'protected_trip_in_change_set',
DETAIL = v_protected_first::text || '; ' || v_protected_count::text;
END IF;
END;

$blk$;

  v_sig    text;
  v_def    text;
  v_new    text;
  v_anch   text;
  v_blk    text;
  v_hits   integer;
  v_owner  name;
  v_secdef boolean;
  v_config text[];
  v_acl    aclitem[];
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text)',
    'public.apply_monthly_planning_run(jsonb)',
    'public.replace_monthly_planning_run(jsonb, uuid)'
  ]
  LOOP
    IF to_regprocedure(v_sig) IS NULL THEN
      RAISE EXCEPTION 'protected trips: % does not exist', v_sig;
    END IF;
    SELECT pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig, p.proacl
      INTO v_owner, v_secdef, v_config, v_acl
      FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig);
    v_def := pg_get_functiondef(to_regprocedure(v_sig));

    IF v_def ~ 'trip_is_protected' THEN
      RAISE EXCEPTION 'protected trips: % already asks trip_is_protected — read its body before running this again', v_sig;
    END IF;

    v_anch := CASE WHEN v_sig LIKE 'public.reassign%' THEN c_anchor_reassign ELSE c_anchor_loop END;
    SELECT count(*) INTO v_hits FROM regexp_matches(v_def, v_anch, 'g');
    IF v_hits <> 1 THEN
      RAISE EXCEPTION 'protected trips: % has its anchor % times in the shape this migration expects, not exactly once — read its body before changing this',
        v_sig, v_hits;
    END IF;

    IF v_sig LIKE 'public.reassign%' THEN
      v_new := regexp_replace(v_def, v_anch, '\1' || c_block_reassign);
    ELSE
      v_new := regexp_replace(v_def, v_anch, c_block_planning || '\1');
    END IF;
    IF v_new = v_def THEN
      RAISE EXCEPTION 'protected trips: the splice changed nothing in %', v_sig;
    END IF;

    EXECUTE v_new;

    -- CREATE OR REPLACE keeps the owner and the grants, and pg_get_functiondef
    -- writes out the flags it read, so none of them may move. Compared with
    -- what the live body had a moment ago, never with a value written here:
    -- a live function whose settings differ from the chain fails the release
    -- instead of being hidden (the 20260928110000 pattern).
    IF NOT EXISTS (
      SELECT 1 FROM pg_proc p
       WHERE p.oid = to_regprocedure(v_sig)
         AND pg_get_userbyid(p.proowner) = v_owner
         AND p.prosecdef IS NOT DISTINCT FROM v_secdef
         AND p.proconfig IS NOT DISTINCT FROM v_config
         AND p.proacl IS NOT DISTINCT FROM v_acl
    ) THEN
      RAISE EXCEPTION 'protected trips: % changed owner, SECURITY DEFINER, its settings or its grants in the splice', v_sig;
    END IF;
  END LOOP;
END $mig$;

COMMENT ON FUNCTION public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text) IS
  'Reassigns one trip and records it in fahrtenbuch_assignment_audit. The caller must hold can_edit on the Dokumente page (20260923130000). A cancelled trip and a trip a note protects are refused (20261206140000).';
COMMENT ON FUNCTION public.apply_monthly_planning_run(jsonb) IS
  'Applies a monthly planning run in one transaction. The caller must hold can_edit on the Dokumente page (20260923130000). A change row that moves a protected trip to another driver refuses the whole call (20261206140000).';
COMMENT ON FUNCTION public.replace_monthly_planning_run(jsonb, uuid) IS
  'Replaces an applied planning run and archives the old one. The caller must hold can_edit on the Dokumente page (20260923130000). A change row that moves a protected trip to another driver refuses the whole call (20261206140000).';

-- ─── 7. the RPC owners may execute the helper ───────────────────────────────

DO $mig$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT ro.rolname
      FROM pg_proc p
      JOIN pg_roles ro ON ro.oid = p.proowner
     WHERE p.oid IN (
             to_regprocedure('public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text)'),
             to_regprocedure('public.apply_monthly_planning_run(jsonb)'),
             to_regprocedure('public.replace_monthly_planning_run(jsonb, uuid)'))
       AND NOT ro.rolsuper
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION app_private.trip_is_protected(uuid) TO %I', r.rolname);
    RAISE NOTICE 'protected trips: granted EXECUTE on trip_is_protected() to %', r.rolname;
  END LOOP;
END $mig$;

-- ─── 8. self-check ──────────────────────────────────────────────────────────

DO $selfcheck$
DECLARE
  c_tbl   constant text := 'driver_note_trips';
  v_wrong text;
  v_n     int;
  v_sig   text;
  v_def   text;
  v_frag  text;
  v_owner oid;
  v_loop  int;
  v_new   int;
  v_tmp   text;
BEGIN
  -- 1. Row level security is on, and there is no DELETE policy.
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = format('public.%I', c_tbl)::regclass) THEN
    RAISE EXCEPTION 'protected trips self-check 1: % has row level security off', c_tbl;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c_tbl AND p.cmd IN ('DELETE', 'ALL')) THEN
    RAISE EXCEPTION 'protected trips self-check 1: % carries a DELETE or ALL policy', c_tbl;
  END IF;

  -- 2. Exactly SELECT, INSERT and UPDATE, in the business shape, each asking get_active_company_id().
  SELECT count(*) INTO v_n FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c_tbl;
  IF v_n <> 3 THEN
    RAISE EXCEPTION 'protected trips self-check 2: % must carry exactly three policies, has %', c_tbl, v_n;
  END IF;
  SELECT string_agg(p.policyname::text, ', ') INTO v_wrong
    FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.tablename = c_tbl
     AND NOT (
           p.policyname = c_tbl || '_' || lower(p.cmd)
       AND p.roles = ARRAY['authenticated']::name[]
       AND (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '')) ~ 'get_active_company_id'
       AND (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '')) !~ 'user_profiles|is_user_super_admin'
       AND (p.cmd = 'SELECT'
            OR (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, '')) ~ 'current_role_permits\(''notes''::text, true\)'));
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'protected trips self-check 2: policy outside the business shape: %', v_wrong;
  END IF;

  -- 3. The INSERT policy carries the "as whom" term; the UPDATE policy has one predicate as USING and WITH CHECK.
  IF NOT EXISTS (SELECT 1 FROM pg_policies p
                  WHERE p.schemaname = 'public' AND p.tablename = c_tbl AND p.cmd = 'INSERT'
                    AND p.with_check ~ 'created_by = \( SELECT auth\.uid\(\) AS uid\)') THEN
    RAISE EXCEPTION 'protected trips self-check 3: the INSERT policy lost created_by = auth.uid()';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies p
                  WHERE p.schemaname = 'public' AND p.tablename = c_tbl AND p.cmd = 'UPDATE'
                    AND p.qual IS NOT NULL AND p.qual = p.with_check) THEN
    RAISE EXCEPTION 'protected trips self-check 3: the UPDATE policy''s WITH CHECK differs from its USING';
  END IF;

  -- 4. Both tenant triggers, and the two link triggers, enabled ALWAYS where they are walls.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgrelid = format('public.%I', c_tbl)::regclass
                    AND g.tgname = 'refuse_read_only_context_write'
                    AND NOT g.tgisinternal AND g.tgtype = 30 AND g.tgenabled = 'O'
                    AND g.tgfoid = 'app_private.refuse_read_only_context_write()'::regprocedure) THEN
    RAISE EXCEPTION 'protected trips self-check 4: % does not carry the view-context refusal trigger', c_tbl;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgrelid = format('public.%I', c_tbl)::regclass
                    AND g.tgname = 'record_support_write'
                    AND NOT g.tgisinternal AND g.tgtype = 29 AND g.tgenabled = 'O'
                    AND g.tgqual IS NOT NULL
                    AND pg_get_triggerdef(g.oid) ~ 'app_private\.support_write_context'
                    AND g.tgfoid = 'app_private.record_support_write()'::regprocedure) THEN
    RAISE EXCEPTION 'protected trips self-check 4: % does not carry the gated support-write audit trigger', c_tbl;
  END IF;

  -- 5. Every wall trigger exists, is a row trigger of the right timing and event, and is ENABLE ALWAYS.
  FOR v_wrong IN
    SELECT x.t FROM (VALUES
      ('driver_note_trips',   'driver_note_trips_check_insert',                  7,  'app_private.driver_note_trips_check_insert()'),
      ('driver_note_trips',   'driver_note_trips_guard_update',                  19, 'app_private.driver_note_trips_guard_update()'),
      ('fahrtenbuch_trips',   'protect_fahrtenbuch_note_trip_driver',            19, 'app_private.protected_trip_driver_wall()'),
      ('fahrtenbuch_trips',   'fahrtenbuch_trips_keep_protected_delete',         11, 'app_private.protected_trip_delete_wall()'),
      ('driver_notes',        'driver_notes_keep_protected_trips',               11, 'app_private.driver_notes_keep_protected_trips()'),
      ('fahrtenbuch_imports', 'fahrtenbuch_imports_keep_protected_trips',        11, 'app_private.protected_import_delete_wall()')
    ) AS x(tbl, t, ttype, fn)
    WHERE NOT EXISTS (SELECT 1 FROM pg_trigger g
                       WHERE g.tgrelid = format('public.%I', x.tbl)::regclass
                         AND g.tgname = x.t AND NOT g.tgisinternal
                         AND g.tgtype = x.ttype AND g.tgenabled = 'A'
                         AND g.tgfoid = x.fn::regprocedure)
  LOOP
    RAISE EXCEPTION 'protected trips self-check 5: trigger % is missing, mis-typed or not ENABLE ALWAYS', v_wrong;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgname = 'protect_fahrtenbuch_note_trip_driver'
                    AND pg_get_triggerdef(g.oid) ~ 'UPDATE OF assigned_driver_id, assigned_driver_name ON') THEN
    RAISE EXCEPTION 'protected trips self-check 5: the driver wall is not limited to the two driver columns';
  END IF;

  -- 6. Every new function is SECURITY DEFINER in app_private, fixed search_path, no EXECUTE for an API role.
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.trip_is_protected(uuid)',
    'app_private.driver_note_trips_check_insert()',
    'app_private.driver_note_trips_guard_update()',
    'app_private.protected_trip_driver_wall()',
    'app_private.protected_trip_delete_wall()',
    'app_private.driver_notes_keep_protected_trips()',
    'app_private.protected_import_delete_wall()'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p
                    WHERE p.oid = v_sig::regprocedure AND p.prosecdef
                      AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c(setting) WHERE c.setting LIKE 'search_path=%')) THEN
      RAISE EXCEPTION 'protected trips self-check 6: % is not SECURITY DEFINER with a fixed search_path', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE')
       OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'protected trips self-check 6: % is executable by a role the API authenticates as', v_sig;
    END IF;
  END LOOP;
  IF (SELECT p.provolatile FROM pg_proc p WHERE p.oid = 'app_private.trip_is_protected(uuid)'::regprocedure) <> 's' THEN
    RAISE EXCEPTION 'protected trips self-check 6: trip_is_protected must be STABLE';
  END IF;

  -- 7. Privileges: authenticated reads, inserts and updates through the policies; nothing else; anon nothing at all.
  IF has_table_privilege('anon', format('public.%I', c_tbl), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('service_role', format('public.%I', c_tbl), 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', format('public.%I', c_tbl), 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR NOT has_table_privilege('authenticated', format('public.%I', c_tbl), 'SELECT')
     OR NOT has_table_privilege('authenticated', format('public.%I', c_tbl), 'INSERT')
     OR NOT has_table_privilege('authenticated', format('public.%I', c_tbl), 'UPDATE') THEN
    RAISE EXCEPTION 'protected trips self-check 7: privileges on % are not anon none, authenticated SELECT/INSERT/UPDATE only, service_role none', c_tbl;
  END IF;

  -- 8. The CHECKs refuse what they must, asked of the real constraints on a temp copy
  --    (the link triggers would refuse the same rows first, and the foreign keys come last).
  CREATE TEMP TABLE _dnt_check (LIKE public.driver_note_trips INCLUDING CONSTRAINTS INCLUDING DEFAULTS) ON COMMIT DROP;
  FOREACH v_tmp IN ARRAY ARRAY[
    'now(), NULL',
    'NULL, ''x''',
    'now(), repeat(''x'', 501)',
    'now(), ''   '''
  ] LOOP
    BEGIN
      EXECUTE 'INSERT INTO _dnt_check (company_id, note_id, trip_id, removed_at, removed_reason) '
              'SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), ' || v_tmp;
      RAISE EXCEPTION 'protected trips self-check 8: a row with (%) was stored', v_tmp;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  INSERT INTO _dnt_check (company_id, note_id, trip_id, removed_at, removed_reason)
    SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), now(), repeat('x', 500);
  INSERT INTO _dnt_check (company_id, note_id, trip_id)
    SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid();

  -- 9. The partial unique index is the live-link rule.
  IF NOT EXISTS (SELECT 1 FROM pg_indexes i
                  WHERE i.schemaname = 'public' AND i.tablename = c_tbl
                    AND i.indexname = 'driver_note_trips_live_unique'
                    AND i.indexdef ~ 'UNIQUE' AND i.indexdef ~ '\(note_id, trip_id\)'
                    AND i.indexdef ~ 'WHERE \(removed_at IS NULL\)') THEN
    RAISE EXCEPTION 'protected trips self-check 9: the live-link unique index is gone or changed';
  END IF;

  -- 10. The three RPC bodies: the new fragment exactly once, every old load-bearing fragment still there,
  --     still SECURITY DEFINER with a fixed search_path (unchanged by the splice: section 6).
  FOR v_sig, v_frag IN
    SELECT * FROM (VALUES
      ('public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text)',
       'auth\.uid\(\)|get_active_company_id\(\)|caller has no company|current_role_permits\(''documents'', true\)|not_authorized'
       '|SELECT \* INTO v_trip|trip % not found|cross-company access denied|invalid plausibility_status|does not belong to company'
       '|UPDATE fahrtenbuch_trips|assigned_driver_id\s+= p_new_driver_id|assigned_driver_name\s+= p_new_driver_name'
       '|plausibility_status\s+= p_plausibility_status|confirmed_by\s+= v_caller_id|INSERT INTO fahrtenbuch_assignment_audit'
       '|RETURNING id INTO v_audit_id|''success'',\s+true'),
      ('public.apply_monthly_planning_run(jsonb)',
       'auth\.uid\(\)|get_active_company_id\(\)|caller has no company|current_role_permits\(''documents'', true\)|not_authorized'
       '|import_id required|already_applied|INSERT INTO company_planning_runs|jsonb_array_elements\(p_payload->''change_rows''\)'
       '|assignment_planning_run_id = v_run_id|AND is_canceled = false|v_updated_count := v_updated_count \+ 1'
       '|INSERT INTO monthly_planning_manual_exceptions|verify_rows_with_run|apply_summary_json|skipped_canceled|updated_trips'),
      ('public.replace_monthly_planning_run(jsonb, uuid)',
       'auth\.uid\(\)|get_active_company_id\(\)|caller has no company|current_role_permits\(''documents'', true\)|not_authorized'
       '|import_id required|old run not found|old run belongs to another company|old run period mismatch'
       '|SET status = ''replaced''|SET assignment_planning_run_id = NULL|detached_trips_from_old_run|INSERT INTO company_planning_runs'
       '|jsonb_array_elements\(p_payload->''change_rows''\)|assignment_planning_run_id = v_run_id|AND is_canceled = false'
       '|INSERT INTO monthly_planning_manual_exceptions|apply_summary_json|skipped_canceled|updated_trips')
    ) AS x(sig, frags)
  LOOP
    v_def := pg_get_functiondef(v_sig::regprocedure);
    IF regexp_count(v_def, 'app_private\.trip_is_protected\(') <> 1 THEN
      RAISE EXCEPTION 'protected trips self-check 10: % must call trip_is_protected exactly once', v_sig;
    END IF;
    FOR v_tmp IN SELECT unnest(regexp_split_to_array(v_frag, '\|(?=[a-zA-Z_''@\\])')) LOOP
      IF v_def !~ v_tmp THEN
        RAISE EXCEPTION 'protected trips self-check 10: % lost the load-bearing fragment %', v_sig, v_tmp;
      END IF;
    END LOOP;
    -- Owner, SECURITY DEFINER, settings and grants are compared with their
    -- values before the splice, in section 6. What is asked here is what the
    -- earlier migrations made true and this one relies on.
    IF NOT EXISTS (SELECT 1 FROM pg_proc p
                    WHERE p.oid = v_sig::regprocedure AND p.prosecdef
                      AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c(setting) WHERE c.setting LIKE 'search_path=%')) THEN
      RAISE EXCEPTION 'protected trips self-check 10: % is not SECURITY DEFINER with a fixed search_path', v_sig;
    END IF;
  END LOOP;

  -- 10b. The planning splice sits in front of the loop and behind the company, state and page gates.
  FOREACH v_sig IN ARRAY ARRAY['public.apply_monthly_planning_run(jsonb)', 'public.replace_monthly_planning_run(jsonb, uuid)'] LOOP
    v_def := pg_get_functiondef(v_sig::regprocedure);
    IF position('trip_is_protected' in v_def) <= position('current_role_permits' in v_def)
       OR position('trip_is_protected' in v_def) >= position('FOR v_row IN SELECT' in v_def) THEN
      RAISE EXCEPTION 'protected trips self-check 10b: the splice in % is not between the page gate and the change-row loop', v_sig;
    END IF;
  END LOOP;
  v_def := pg_get_functiondef('public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text)'::regprocedure);
  IF position('trip_is_protected' in v_def) <= position('cross-company access denied' in v_def)
     OR position('trip_is_protected' in v_def) >= position('UPDATE fahrtenbuch_trips' in v_def) THEN
    RAISE EXCEPTION 'protected trips self-check 10b: the splice in reassign_fahrtenbuch_trip is not between the company check and the UPDATE';
  END IF;

  -- 11. The owners of the three RPCs can execute the helper and use its schema.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text)',
    'public.apply_monthly_planning_run(jsonb)',
    'public.replace_monthly_planning_run(jsonb, uuid)'
  ] LOOP
    SELECT p.proowner INTO v_owner FROM pg_proc p WHERE p.oid = v_sig::regprocedure;
    IF NOT has_function_privilege(v_owner, 'app_private.trip_is_protected(uuid)', 'EXECUTE')
       OR NOT has_schema_privilege(v_owner, 'app_private', 'USAGE') THEN
      RAISE EXCEPTION 'protected trips self-check 11: the owner (%) of % cannot execute app_private.trip_is_protected or use the schema; a planning apply would fail at call time',
        (SELECT rolname FROM pg_roles WHERE oid = v_owner), v_sig;
    END IF;
  END LOOP;

  -- 12. No SECURITY INVOKER function in this migration names app_private (PR 117's rule).
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_wrong
    FROM pg_proc p
   WHERE p.oid IN (SELECT g.tgfoid FROM pg_trigger g
                    WHERE g.tgname IN ('driver_note_trips_check_insert', 'driver_note_trips_guard_update',
                                       'protect_fahrtenbuch_note_trip_driver', 'fahrtenbuch_trips_keep_protected_delete',
                                       'driver_notes_keep_protected_trips', 'fahrtenbuch_imports_keep_protected_trips'))
     AND NOT p.prosecdef;
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'protected trips self-check 12: trigger function(s) not SECURITY DEFINER: %', v_wrong;
  END IF;

  -- 13. The helper answers false, never NULL, for a NULL or unknown id.
  IF app_private.trip_is_protected(NULL) IS DISTINCT FROM false
     OR app_private.trip_is_protected(gen_random_uuid()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'protected trips self-check 13: trip_is_protected must answer false for a NULL or unknown id';
  END IF;

  RAISE NOTICE 'protected trips self-check: passed';
END $selfcheck$;
