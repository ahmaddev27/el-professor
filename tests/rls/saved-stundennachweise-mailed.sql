/*
  Who may record that a saved Stundennachweis was mailed (migration
  20261206120000).

  Runs after assertions.sql against the same throwaway database, as the owner.
  Every check raises on failure; a silent run is a pass. One transaction, rolled
  back at the end, so the files after it see only the migrations and the seeds.

    1. shape     the guard is SECURITY INVOKER, executable by no API role, and
                 the trigger is enabled ALWAYS
    2. browser   an administrator, who may write the row, cannot set, change or
                 clear either column, on INSERT or UPDATE; the same writes that
                 leave the columns alone still pass (a change, not a mention)
   2b. anon      the anon key writes neither column, by INSERT or by PATCH
    3. function  the service role sets both columns; the pair rule and the
                 count rule refuse half a record and a count of 0
    4. control   with the guard's role test removed, the administrator's write
                 goes through, so section 2 is not passing on something else

  DISCARD PLANS runs before every principal, as matrix.sql's guard does, so a
  plan the owner warmed cannot answer for the principal.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _sm_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'saved-stundennachweise-mailed: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'saved-stundennachweise-mailed: ok - %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _sm_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
END $$;

/* Runs one statement as one principal; returns `rows N`, or `ERR <sqlstate> <hint> <message>`.
   The work is undone, so one probe never sees another's. */
CREATE OR REPLACE FUNCTION _sm_try(p_role text, p_user uuid, p_sql text) RETURNS text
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
    RAISE EXCEPTION USING ERRCODE = 'ZZ008', MESSAGE = 'rows ' || v_rows;
  EXCEPTION
    WHEN SQLSTATE 'ZZ008' THEN
      v_out := SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT, v_hint = PG_EXCEPTION_HINT;
      v_out := 'ERR ' || v_state || ' ' || coalesce(v_hint, '-') || ' ' || v_msg;
  END;
  PERFORM _sm_reset();
  RETURN v_out;
END $$;

-- ─── fixtures: one saved sheet of company A, never mailed, one already mailed ──

INSERT INTO saved_stundennachweise (id, company_id, driver_id, driver_name, month, year, pdf_storage_path)
VALUES ('51200000-0000-4000-8000-0000000000a1', 'c0000000-0000-4000-8000-00000000000a',
        'd0000000-0000-4000-8000-00000000000a', 'Driver A', 11, 2026,
        'c0000000-0000-4000-8000-00000000000a/2026/11/d0000000-0000-4000-8000-00000000000a.pdf');
INSERT INTO saved_stundennachweise (id, company_id, driver_id, driver_name, month, year, mailed_at, mailed_recipient_count)
VALUES ('51200000-0000-4000-8000-0000000000a2', 'c0000000-0000-4000-8000-00000000000a',
        'd0000000-0000-4000-8000-00000000000a', 'Driver A', 10, 2026, '2026-11-02T08:00:00Z', 2);

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE v_fn regprocedure := to_regprocedure('public.saved_stundennachweise_mailed_by_function()');
BEGIN
  PERFORM _sm_ok('shape: the guard exists and is SECURITY INVOKER (current_user must be the caller)',
    v_fn IS NOT NULL AND NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_fn));
  PERFORM _sm_ok('shape: no API role may execute it',
    NOT has_function_privilege('anon', v_fn, 'EXECUTE')
    AND NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
    AND NOT has_function_privilege('service_role', v_fn, 'EXECUTE'));
  PERFORM _sm_ok('shape: the trigger is enabled ALWAYS',
    (SELECT tgenabled FROM pg_trigger WHERE tgrelid = 'public.saved_stundennachweise'::regclass
        AND tgname = 'saved_stundennachweise_mailed_by_function') = 'A');
END $$;

-- ─── 2. the browser ─────────────────────────────────────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v   text;
BEGIN
  PERFORM _sm_ok('browser: the administrator may write the row at all (control)',
    _sm_try('authenticated', adm,
      $q$UPDATE saved_stundennachweise SET driver_name = 'Driver A2' WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$) = 'rows 1');

  v := _sm_try('authenticated', adm,
    $q$UPDATE saved_stundennachweise SET mailed_at = now(), mailed_recipient_count = 1 WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$);
  PERFORM _sm_ok('browser: setting the record is refused with the guard''s HINT (got: ' || v || ')',
    v LIKE 'ERR 42501 stundennachweis_mailed_by_function %');

  v := _sm_try('authenticated', adm,
    $q$UPDATE saved_stundennachweise SET mailed_at = NULL, mailed_recipient_count = NULL WHERE id = '51200000-0000-4000-8000-0000000000a2'$q$);
  PERFORM _sm_ok('browser: clearing a record is refused (got: ' || v || ')',
    v LIKE 'ERR 42501 stundennachweis_mailed_by_function %');

  v := _sm_try('authenticated', adm,
    $q$UPDATE saved_stundennachweise SET mailed_recipient_count = 5 WHERE id = '51200000-0000-4000-8000-0000000000a2'$q$);
  PERFORM _sm_ok('browser: changing the count alone is refused (got: ' || v || ')',
    v LIKE 'ERR 42501 stundennachweis_mailed_by_function %');

  v := _sm_try('authenticated', adm,
    $q$INSERT INTO saved_stundennachweise (company_id, driver_id, driver_name, month, year, mailed_at, mailed_recipient_count)
       VALUES ('c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'Driver A', 9, 2026, now(), 1)$q$);
  PERFORM _sm_ok('browser: an INSERT carrying a record is refused (got: ' || v || ')',
    v LIKE 'ERR 42501 stundennachweis_mailed_by_function %');

  PERFORM _sm_ok('browser: the save''s INSERT, which names neither column, passes',
    _sm_try('authenticated', adm,
      $q$INSERT INTO saved_stundennachweise (company_id, driver_id, driver_name, month, year)
         VALUES ('c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'Driver A', 9, 2026)$q$) = 'rows 1');

  PERFORM _sm_ok('browser: the save''s upsert over a mailed row, naming neither column, passes',
    _sm_try('authenticated', adm,
      $q$INSERT INTO saved_stundennachweise (company_id, driver_id, driver_name, month, year, rows_json)
         VALUES ('c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'Driver A', 10, 2026, '[{"day":1}]')
         ON CONFLICT (company_id, driver_id, month, year) DO UPDATE SET rows_json = EXCLUDED.rows_json
         RETURNING mailed_recipient_count$q$) = 'rows 1');

  PERFORM _sm_ok('browser: an UPDATE that carries the current value is a mention, not a change, and passes',
    _sm_try('authenticated', adm,
      $q$UPDATE saved_stundennachweise SET mailed_recipient_count = 2, mailed_at = '2026-11-02T08:00:00Z'
          WHERE id = '51200000-0000-4000-8000-0000000000a2'$q$) = 'rows 1');
END $$;

-- ─── 2b. the anon key ───────────────────────────────────────────────────────
-- Review of PR #456 (06.12.2026). The anon key ships in the bundle, so it is
-- probed as its own principal. Any 42501 is a refusal here: a missing grant, the
-- guard (its BEFORE ROW trigger runs before the policies' WITH CHECK) or RLS may
-- be the wall, and which one answers depends on the stack's privileges, which
-- the fixture does not carry. A PATCH can also be refused by RLS hiding the row
-- (`rows 0`), which changes nothing. What must never come back is a row written.

DO $$
DECLARE v text;
BEGIN
  v := _sm_try('anon', NULL,
    $q$INSERT INTO saved_stundennachweise (company_id, driver_id, driver_name, month, year, mailed_at, mailed_recipient_count)
       VALUES ('c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'Driver A', 8, 2026, now(), 1)$q$);
  PERFORM _sm_ok('anon: an INSERT carrying a record is refused (got: ' || v || ')',
    v LIKE 'ERR 42501 %');

  v := _sm_try('anon', NULL,
    $q$UPDATE saved_stundennachweise SET mailed_at = now(), mailed_recipient_count = 1 WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$);
  PERFORM _sm_ok('anon: a PATCH setting the record writes nothing (got: ' || v || ')',
    v LIKE 'ERR 42501 %' OR v = 'rows 0');

  v := _sm_try('anon', NULL,
    $q$UPDATE saved_stundennachweise SET mailed_at = NULL, mailed_recipient_count = NULL WHERE id = '51200000-0000-4000-8000-0000000000a2'$q$);
  PERFORM _sm_ok('anon: a PATCH clearing a record writes nothing (got: ' || v || ')',
    v LIKE 'ERR 42501 %' OR v = 'rows 0');

  PERFORM _sm_ok('anon: the mailed fixture still carries its record',
    (SELECT mailed_recipient_count FROM saved_stundennachweise WHERE id = '51200000-0000-4000-8000-0000000000a2') = 2);
END $$;

-- ─── 3. the function ────────────────────────────────────────────────────────

DO $$
DECLARE v text;
BEGIN
  PERFORM _sm_ok('function: the service role records a send',
    _sm_try('service_role', NULL,
      $q$UPDATE saved_stundennachweise SET mailed_at = now(), mailed_recipient_count = 3
          WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$) = 'rows 1');

  v := _sm_try('service_role', NULL,
    $q$UPDATE saved_stundennachweise SET mailed_at = now() WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$);
  PERFORM _sm_ok('function: half a record (a time and no count) is refused by the pair rule (got: ' || v || ')',
    v LIKE 'ERR 23514 %saved_stundennachweise_mailed_pair%');

  v := _sm_try('service_role', NULL,
    $q$UPDATE saved_stundennachweise SET mailed_at = now(), mailed_recipient_count = 0 WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$);
  PERFORM _sm_ok('function: a count of 0 is refused (got: ' || v || ')',
    v LIKE 'ERR 23514 %saved_stundennachweise_mailed_count_positive%');
END $$;

-- ─── 4. the mutation control ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.saved_stundennachweise_mailed_by_function()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN RETURN NEW; END;
$$;

DO $$
DECLARE adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  PERFORM _sm_ok('control: without the guard the administrator''s write goes through, so section 2 measured the guard',
    _sm_try('authenticated', adm,
      $q$UPDATE saved_stundennachweise SET mailed_at = now(), mailed_recipient_count = 1 WHERE id = '51200000-0000-4000-8000-0000000000a1'$q$) = 'rows 1');
END $$;

ROLLBACK;
