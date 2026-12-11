/*
  # A new simulated import is refused again (owner, 10.12.2026)

  ## Why this exists

  20261201130000 added a BEFORE INSERT OR UPDATE OF is_simulated trigger on
  fahrtenbuch_imports that refuses the API roles a simulated import, so a
  generated ("SIMULIERT") workbook could not be hand-imported as a real
  Fahrtenbuch. 20261210120000 then DROPPED that trigger, alongside a change
  that stripped the in-content SIMULIERT markers from the generated workbook.
  The net effect was that a generated month could be passed off as a genuine
  Uber Fahrtenbuch and imported: both of the two independent forgery guards
  were off at once.

  This migration restores the database half of that protection by re-creating
  the trigger and its function, byte for byte, as 20261201130000 wrote them.
  The browser half (the in-content SIMULIERT markers and the import-time
  findSimulationMarker refusal) is restored in the same release.

  ## It is a restore, and it is idempotent

  CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS then CREATE TRIGGER, and a
  REVOKE: re-runnable. On a live database 20261201130000 and 20261210120000 are
  already in app_meta.schema_migrations, so only this file runs and it re-adds
  the trigger that 20261210120000 dropped. On a fresh database (the RLS kit,
  which replays every migration file in name order) this is the last of the
  three simulated-import migrations, so the trigger ends present.

  ## What it does

  A BEFORE INSERT OR UPDATE OF is_simulated row trigger on fahrtenbuch_imports
  refuses, for anon, authenticated and service_role, an INSERT that carries
  `is_simulated = true` and an UPDATE that turns it from false to true. SQLSTATE
  42501, HINT `simulated_import_refused`. A row-level security refusal is also
  42501, so the HINT is what tells the two apart, and the kit and the
  self-check match on it.

  Trips are not guarded on purpose: fahrtenbuch_trips_keep_simulated copies the
  import's value onto every trip on INSERT whatever the client sent, so with no
  new simulated import there is no new simulated trip, and a trip inserted into
  an old simulated import stays simulated. No client writes the column on trips.

  ## What it does not do

  It deletes and changes no data. Every simulated import and ride already in a
  database stays exactly as it is, marked SIMULIERT, readable, and exported with
  its marker. It is a trigger and not a CHECK constraint for that reason: a
  CHECK would be validated against existing rows or would leave the table with
  a NOT VALID constraint nobody can trust. An UPDATE that leaves a simulated row
  simulated passes, so renaming or deleting an old simulated import still works.

  The one flip that is also refused by an older rule, fahrtenbuch_imports_keep_simulated
  (20261020110000, HINT simulated_marker_fixed), reaches that rule second:
  triggers of one table fire in name order and this one is named to sort first,
  so the answer to a flip is this migration's.

  ## Who can still write the column

  Anyone who is not an API role: a migration, supabase_admin, a SECURITY DEFINER
  function that runs as its owner. current_user tells them apart, the way
  refuse_direct_subscription_write (20260920120000) does, so the function is
  SECURITY INVOKER: as a definer, current_user would always be its owner and it
  would refuse nobody. It names nothing in app_private, because authenticated
  holds no USAGE there.

  ## Compatibility — this does NOT bump deploy/SCHEMA_EPOCH

  Nothing is dropped, renamed or reinterpreted, and no column changes meaning.
  A rollback across it re-activates a release whose database simply lacks this
  trigger (the pre-restore state): a hand-written simulated import would be
  accepted again, which is exactly the state this migration ends.
*/

CREATE OR REPLACE FUNCTION public.fahrtenbuch_imports_refuse_simulated_import()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- The roles PostgREST serves a request as. A SECURITY DEFINER function runs
  -- as its owner, which is never one of them.
  c_api_roles CONSTANT text[] := ARRAY['anon', 'authenticated', 'service_role'];
BEGIN
  IF NOT (current_user::text = ANY (c_api_roles)) THEN
    RETURN NEW;
  END IF;

  IF NEW.is_simulated IS NOT DISTINCT FROM true
     AND (TG_OP = 'INSERT' OR OLD.is_simulated IS DISTINCT FROM true) THEN
    RAISE EXCEPTION 'fahrtenbuch_imports: a simulated import can no longer be created'
      USING ERRCODE = '42501',
            HINT = 'simulated_import_refused';
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fahrtenbuch_imports_refuse_simulated_import() IS
  'Refuses a new simulated import (INSERT with is_simulated = true, or an UPDATE '
  'that sets it from false to true) by anon, authenticated or service_role '
  '(20261210130000). Not SECURITY DEFINER, on purpose: current_user is what tells '
  'a request from a SECURITY DEFINER writer.';

-- The name sorts before fahrtenbuch_imports_keep_simulated, so a flip is
-- answered by this trigger (see the header).
DROP TRIGGER IF EXISTS fahrtenbuch_imports_a_refuse_simulated_import ON public.fahrtenbuch_imports;
CREATE TRIGGER fahrtenbuch_imports_a_refuse_simulated_import
  BEFORE INSERT OR UPDATE OF is_simulated ON public.fahrtenbuch_imports
  FOR EACH ROW EXECUTE FUNCTION public.fahrtenbuch_imports_refuse_simulated_import();

-- Always: session_replication_role = replica must not skip it.
ALTER TABLE public.fahrtenbuch_imports
  ENABLE ALWAYS TRIGGER fahrtenbuch_imports_a_refuse_simulated_import;

-- A trigger fires whatever the caller's EXECUTE privilege; the REVOKE keeps the
-- function from being called any other way. Supabase's default privileges grant
-- anon EXECUTE on every new function, so PUBLIC alone is not enough.
REVOKE ALL ON FUNCTION public.fahrtenbuch_imports_refuse_simulated_import()
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── Self-check ─────────────────────────────────────────────────────────────

DO $check$
DECLARE
  c_fn      CONSTANT text := 'public.fahrtenbuch_imports_refuse_simulated_import()';
  c_trigger CONSTANT text := 'fahrtenbuch_imports_a_refuse_simulated_import';
  v_role    text;
  v_hint    text;
  v_state   text;
BEGIN
  IF to_regprocedure(c_fn) IS NULL THEN
    RAISE EXCEPTION '20261210130000 self-check: % is missing', c_fn;
  END IF;

  -- 1. invoker, not definer: inside a definer current_user is the owner and the
  --    trigger would refuse nobody. The search_path is pinned.
  IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(c_fn)) THEN
    RAISE EXCEPTION '20261210130000 self-check: % is SECURITY DEFINER and would refuse nobody', c_fn;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c(setting)
                  WHERE p.oid = to_regprocedure(c_fn) AND c.setting LIKE 'search_path=%') THEN
    RAISE EXCEPTION '20261210130000 self-check: % has no pinned search_path', c_fn;
  END IF;

  -- 2. no API role may call it
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(v_role, to_regprocedure(c_fn), 'EXECUTE') THEN
      RAISE EXCEPTION '20261210130000 self-check: % may call %', v_role, c_fn;
    END IF;
  END LOOP;

  -- 3. the trigger is on fahrtenbuch_imports, a row trigger BEFORE INSERT and
  --    UPDATE OF is_simulated, enabled ALWAYS
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
     WHERE t.tgrelid = 'public.fahrtenbuch_imports'::regclass
       AND t.tgname = c_trigger
       AND NOT t.tgisinternal
       AND t.tgfoid = to_regprocedure(c_fn)
       AND t.tgenabled = 'A'
       AND t.tgtype & 1 = 1      -- FOR EACH ROW
       AND t.tgtype & 2 = 2      -- BEFORE
       AND t.tgtype & 4 = 4      -- INSERT
       AND t.tgtype & 16 = 16    -- UPDATE
  ) THEN
    RAISE EXCEPTION '20261210130000 self-check: fahrtenbuch_imports has no BEFORE INSERT OR UPDATE row trigger % enabled ALWAYS', c_trigger;
  END IF;

  -- 4. it sorts before the older marker rule, so a flip is answered by it
  IF c_trigger >= 'fahrtenbuch_imports_keep_simulated' THEN
    RAISE EXCEPTION '20261210130000 self-check: % must sort before fahrtenbuch_imports_keep_simulated', c_trigger;
  END IF;

  -- 5. an API role's INSERT with is_simulated = true is refused with exactly
  --    this HINT. BEFORE ROW triggers fire before the WITH CHECK of a policy and
  --    before NOT NULL checks, so nothing but the table privilege stands in
  --    front of it. The sub-block is rolled back whatever happens.
  IF NOT has_table_privilege('authenticated', 'public.fahrtenbuch_imports', 'INSERT') THEN
    RAISE NOTICE '20261210130000 self-check 5 skipped: authenticated holds no INSERT on fahrtenbuch_imports in this database';
  ELSE
    BEGIN
      SET LOCAL ROLE authenticated;
      INSERT INTO public.fahrtenbuch_imports (company_id, month, year, file_name, imported_by, is_simulated)
      VALUES ('00000000-0000-4000-8000-000000000000', 1, 2000, 'self-check', '00000000-0000-4000-8000-000000000000', true);
      RAISE EXCEPTION '20261210130000 self-check: an authenticated INSERT with is_simulated = true was accepted';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
      v_state := SQLSTATE;
      IF v_state IS DISTINCT FROM '42501' OR v_hint IS DISTINCT FROM 'simulated_import_refused' THEN
        RAISE EXCEPTION '20261210130000 self-check: the probe was refused for another reason (% / %): %', v_state, v_hint, SQLERRM;
      END IF;
    END;
    RESET ROLE;
  END IF;
END
$check$;
