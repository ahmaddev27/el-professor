/*
  A new simulated import is refused (migrations 20261201130000 / 20261210130000).

  Runs after assertions.sql against the same throwaway database, as the owner.
  Every check raises on failure; a silent run is a pass. One transaction, rolled
  back at the end, so the files after it see only the migrations and the seeds.

    1. shape     the trigger function is SECURITY INVOKER, executable by no API
                 role, and the trigger is enabled ALWAYS
    2. refused   an administrator with the documents right, anon and service_role
                 cannot insert a simulated import, told apart from a row-level
                 security refusal by the HINT
    3. allowed   the same insert with is_simulated = false, and the owner's
                 simulated insert, pass
    4. old rows  an existing simulated import stays readable, and any other
                 column of it can still be changed
    5. flip      false to true is refused, true to true passes

  DISCARD PLANS runs before every principal, as matrix.sql's guard does, so a
  plan the owner warmed cannot answer for the principal.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _sx_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'simulated-import-refused: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'simulated-import-refused: ok - %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _sx_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
END $$;

/* Runs one statement as one principal; returns `rows N`, or `ERR <sqlstate> <hint> <message>`.
   p_role is the database role; p_user the account, NULL for none. The work is
   undone, so one probe never sees another's. */
CREATE OR REPLACE FUNCTION _sx_try(p_role text, p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_rows bigint; v_state text; v_msg text; v_hint text;
BEGIN
  DISCARD PLANS;
  BEGIN
    IF p_user IS NOT NULL THEN
      PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
      PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    END IF;
    PERFORM set_config('request.jwt.claim.role', p_role, true);
    EXECUTE format('SET LOCAL ROLE %I', p_role);
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RAISE EXCEPTION USING ERRCODE = 'ZZ007', MESSAGE = 'rows ' || v_rows;
  EXCEPTION
    WHEN SQLSTATE 'ZZ007' THEN
      v_out := SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT, v_hint = PG_EXCEPTION_HINT;
      v_out := 'ERR ' || v_state || ' ' || coalesce(v_hint, '-') || ' ' || v_msg;
  END;
  PERFORM _sx_reset();
  RETURN v_out;
END $$;

-- ─── fixtures: company A, one simulated and one real import, as the owner ──

INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, is_simulated)
VALUES ('51100000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-00000000000a', 3, 2026, 'SIMULIERT_old.xlsx',
        'a0000000-0000-4000-8000-000000000001', true),
       ('51100000-0000-4000-8000-0000000000a2', 'c0000000-0000-4000-8000-00000000000a', 4, 2026, 'real.xlsx',
        'a0000000-0000-4000-8000-000000000001', false);

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE v_fn regprocedure := to_regprocedure('public.fahrtenbuch_imports_refuse_simulated_import()');
BEGIN
  PERFORM _sx_ok('shape: the function exists and is SECURITY INVOKER (current_user must be the caller)',
    v_fn IS NOT NULL AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn));
  PERFORM _sx_ok('shape: no API role may execute it',
    NOT has_function_privilege('anon', v_fn, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
    AND NOT has_function_privilege('service_role', v_fn, 'EXECUTE'));
  PERFORM _sx_ok('shape: the trigger is enabled ALWAYS',
    (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.fahrtenbuch_imports'::regclass
        AND tgname = 'fahrtenbuch_imports_a_refuse_simulated_import') = 'A');
END $$;

-- ─── 2 and 3. refused and allowed ───────────────────────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  ed  constant uuid := 'a0000000-0000-4000-8000-000000000002';
  ins_sim  text := $q$INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, is_simulated)
                      VALUES ('c0000000-0000-4000-8000-00000000000a', 5, 2026, 'sx.xlsx', %L, true)$q$;
  v_ed text;
  ins_real text := $q$INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, is_simulated)
                      VALUES ('c0000000-0000-4000-8000-00000000000a', 5, 2026, 'sx.xlsx', %L, false)$q$;
BEGIN
  PERFORM _sx_ok('refused: an administrator, who may file an import, cannot file a simulated one',
    _sx_try('authenticated', adm, format(ins_sim, adm)) LIKE 'ERR 42501 simulated_import_refused %');
  PERFORM _sx_ok('refused: anon is refused by the trigger too, before any policy is asked',
    _sx_try('anon', NULL, format(ins_sim, adm)) LIKE 'ERR 42501 simulated_import_refused %');
  PERFORM _sx_ok('refused: service_role is refused',
    _sx_try('service_role', NULL, format(ins_sim, adm)) LIKE 'ERR 42501 simulated_import_refused %');
  PERFORM _sx_ok('refused: an editor, who holds no documents right, is refused too (by the trigger, which fires first)',
    _sx_try('authenticated', ed, format(ins_sim, ed)) LIKE 'ERR 42501 simulated_import_refused %');

  PERFORM _sx_ok('allowed: the same insert with is_simulated = false still works for the administrator',
    _sx_try('authenticated', adm, format(ins_real, adm)) = 'rows 1');
  -- The hint slot is not '-' on every image (the 17.6 image adds a prose hint),
  -- so the policy's refusal is told apart by its message and by the absence of our HINT.
  v_ed := _sx_try('authenticated', ed, format(ins_real, ed));
  PERFORM _sx_ok('allowed: the policy still refuses an editor''s real import, with a row-level security message, not our HINT (got: ' || v_ed || ')',
    v_ed LIKE 'ERR 42501 %row-level security%' AND v_ed NOT LIKE '%simulated_import_refused%');
  PERFORM _sx_ok('allowed: the owner (a migration, supabase_admin) can still insert a simulated import',
    _sx_try(current_user::text, NULL, format(ins_sim, adm)) = 'rows 1');
END $$;

-- ─── 4 and 5. old rows and the flip ─────────────────────────────────────────

DO $$
DECLARE adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  PERFORM _sx_ok('old rows: an existing simulated import is readable by the administrator',
    _sx_try('authenticated', adm,
      $q$SELECT 1 FROM fahrtenbuch_imports WHERE id = '51100000-0000-4000-8000-0000000000a1' HAVING count(*) = 1$q$ ) = 'rows 1');
  PERFORM _sx_ok('old rows: another column of a simulated import can still be changed',
    _sx_try('authenticated', adm,
      $q$UPDATE fahrtenbuch_imports SET file_name = 'SIMULIERT_renamed.xlsx' WHERE id = '51100000-0000-4000-8000-0000000000a1'$q$) = 'rows 1');
  PERFORM _sx_ok('old rows: an update that leaves it simulated passes',
    _sx_try('authenticated', adm,
      $q$UPDATE fahrtenbuch_imports SET is_simulated = true WHERE id = '51100000-0000-4000-8000-0000000000a1'$q$) = 'rows 1');
  PERFORM _sx_ok('flip: false to true is refused with our HINT, ahead of the older marker rule',
    _sx_try('authenticated', adm,
      $q$UPDATE fahrtenbuch_imports SET is_simulated = true WHERE id = '51100000-0000-4000-8000-0000000000a2'$q$)
      LIKE 'ERR 42501 simulated_import_refused %');
  PERFORM _sx_ok('flip: the older rule still refuses true to false, for the owner too',
    _sx_try(current_user::text, NULL,
      $q$UPDATE fahrtenbuch_imports SET is_simulated = false WHERE id = '51100000-0000-4000-8000-0000000000a1'$q$)
      LIKE 'ERR % simulated_marker_fixed %');
END $$;

ROLLBACK;
