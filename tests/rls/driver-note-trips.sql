-- ═══════════════════════════════════════════════════════════════════════════
--  Protected trips (20261206140000): a driver note that links Fahrtenbuch trips
-- ═══════════════════════════════════════════════════════════════════════════
--
--  A trip with a live link in driver_note_trips is protected. The database then
--  refuses a change of the trip's driver on every path, and the deletion of the
--  trip, of the note and of the import around it. This file is the evidence.
--
--    §1  the insert trigger: every refusal with its hint, the good path, a
--        caller naming another company refused first, an unknown trip or note
--        answering like another company's, a duplicate live link.
--    §2  the update guard: a link is only ever removed, once, and the SET NULL
--        of a deleted account still passes it.
--    §3  the seven principals read and write the table as the policies say.
--    §4  the trips wall: another driver is refused for the owner too, the same
--        driver and an unrelated column pass, a removed link protects nothing.
--    §5  the delete walls: trip, note, import, and a company hard delete that
--        still goes through with live links.
--    §6  the three RPCs: another driver refused, the same driver passes and
--        takes the lineage, replacing a run keeps working for the same driver.
--    §7  the helper's EXECUTE reaches the owners of the three RPCs.
--    §8  mutation controls: each refusal above is switched off in a
--        subtransaction that is rolled back, and its probe must then pass the
--        statement, or the probe measured nothing.
--
--  Runs inside BEGIN ... ROLLBACK. Ids come from md5('nt:' || name).

\set ON_ERROR_STOP on

BEGIN;

-- ─── helpers ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _nt_id(p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
$$ SELECT md5('nt:' || p)::uuid $$;

CREATE OR REPLACE FUNCTION _nt_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service' THEN
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _nt_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

/* Runs p_sql as p_who in a subtransaction that is NOT rolled back: `rows N`, the
   scalar, or `ERR <sqlstate> <hint-or-none>`. */
CREATE OR REPLACE FUNCTION _nt_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text; v_rows bigint; v_hint text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _nt_as(p_who); END IF;
  IF p_sql ~* '^\s*(select|with)' THEN
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, 'null');
  ELSE
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_out := 'rows ' || v_rows;
  END IF;
  PERFORM _nt_reset();
  RETURN v_out;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  PERFORM _nt_reset();
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

/* Same, but rolled back, so a probe can be repeated against the same rows. */
CREATE OR REPLACE FUNCTION _nt_try(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    v_out := _nt_call(p_who, p_sql);
    RAISE EXCEPTION USING ERRCODE = 'ZZ012', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ012' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

/* A mutation: the hint's RAISE statement removed from one function's body (a
   statement ends at the first semicolon that is not inside a quoted semicolon
   and space), the probe run, everything undone. p_repl replaces the statement:
   NULL lets the function go on, and a trigger whose refusal is its last
   statement needs a RETURN. A second function can be cut in the same step, for
   the walls that stand behind each other. */
CREATE OR REPLACE FUNCTION _nt_cut(p_def text, p_hint text, p_repl text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(p_def, 'RAISE EXCEPTION [^;]*HINT = ''' || p_hint || '''[^;]*(?:''; ''[^;]*)?;', p_repl, 'g')
$$;

CREATE OR REPLACE FUNCTION _nt_mutant(p_fn regprocedure, p_hint text, p_probe text, p_who text DEFAULT 'owner',
  p_repl text DEFAULT 'NULL;', p_fn2 regprocedure DEFAULT NULL, p_hint2 text DEFAULT NULL, p_repl2 text DEFAULT 'NULL;')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_def text; v_new text; v_out text;
BEGIN
  v_def := pg_get_functiondef(p_fn);
  v_new := _nt_cut(v_def, p_hint, p_repl);
  IF v_new = v_def THEN RETURN 'MUTATION CHANGED NOTHING: ' || p_hint; END IF;
  BEGIN
    EXECUTE v_new;
    IF p_fn2 IS NOT NULL THEN
      v_def := pg_get_functiondef(p_fn2);
      v_new := _nt_cut(v_def, p_hint2, p_repl2);
      IF v_new = v_def THEN RETURN 'MUTATION CHANGED NOTHING: ' || p_hint2; END IF;
      EXECUTE v_new;
    END IF;
    v_out := _nt_call(p_who, p_probe);
    RAISE EXCEPTION USING ERRCODE = 'ZZ013', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ013' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

/* A mutation of a whole trigger: dropped, the probe run, everything undone. */
CREATE OR REPLACE FUNCTION _nt_nodrop(p_table text, p_trigger text, p_probe text, p_who text DEFAULT 'owner')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    EXECUTE format('DROP TRIGGER %I ON %s', p_trigger, p_table);
    v_out := _nt_call(p_who, p_probe);
    RAISE EXCEPTION USING ERRCODE = 'ZZ013', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ013' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

CREATE TEMP TABLE _nt_out (n serial PRIMARY KEY, label text NOT NULL, actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL);

CREATE OR REPLACE FUNCTION _nt_rec(p_label text, p_actual text, p_expected text, p_like boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual IS NOT DISTINCT FROM p_expected END;
  INSERT INTO _nt_out (label, actual, expected, matched) VALUES (p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN RAISE NOTICE 'ok  %', p_label;
  ELSE RAISE WARNING 'XX  %', p_label; RAISE WARNING '      expected: %', p_expected; RAISE WARNING '      actual:   %', p_actual;
  END IF;
END $$;

/* A mutation control: the mutated probe must NOT be refused. */
CREATE OR REPLACE FUNCTION _nt_ctl(p_label text, p_actual text) RETURNS void
LANGUAGE sql AS $$ SELECT _nt_rec('control: ' || p_label, CASE WHEN p_actual LIKE 'ERR%' OR p_actual LIKE 'MUTATION%' THEN p_actual ELSE 'passes' END, 'passes') $$;

-- ─── principals and fixtures ─────────────────────────────────────────────────

INSERT INTO auth.users (id, email) VALUES (_nt_id('user:supervisor'), 'nt-supervisor@test.invalid');
INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
VALUES (_nt_id('user:supervisor'), 'nt-supervisor@test.invalid', 'NT Supervisor', 'supervisor',
        (SELECT id FROM roles WHERE name = 'supervisor' AND company_id IS NULL),
        'c0000000-0000-4000-8000-00000000000a', 'active');

INSERT INTO drivers (id, company_id, name) VALUES
  (_nt_id('driver:a2'), 'c0000000-0000-4000-8000-00000000000a', 'NT Driver A2');

INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256) VALUES
  (_nt_id('import:a'),  'c0000000-0000-4000-8000-00000000000a', 5, 2026, 'nt-a.xlsx',  'a0000000-0000-4000-8000-000000000001', md5('nt-a')||md5('nt-a')),
  (_nt_id('import:a2'), 'c0000000-0000-4000-8000-00000000000a', 6, 2026, 'nt-a2.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-a2')||md5('nt-a2')),
  (_nt_id('import:a3'), 'c0000000-0000-4000-8000-00000000000a', 7, 2026, 'nt-a3.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-a3')||md5('nt-a3')),
  (_nt_id('import:b'),  'c0000000-0000-4000-8000-00000000000b', 5, 2026, 'nt-b.xlsx',  'b0000000-0000-4000-8000-000000000001', md5('nt-b')||md5('nt-b'));
-- the trip's marker is derived from its import by trigger, so a simulated trip needs a simulated import
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256, is_simulated)
VALUES (_nt_id('import:sim'), 'c0000000-0000-4000-8000-00000000000a', 9, 2026, 'nt-sim.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-sim')||md5('nt-sim'), true);

/* One trip: original driver A (id and name), assigned the same unless told. */
CREATE OR REPLACE FUNCTION _nt_trip(p_tag text, p_import text, p_company uuid,
  p_canceled boolean DEFAULT false, p_simulated boolean DEFAULT false,
  p_assigned uuid DEFAULT 'd0000000-0000-4000-8000-00000000000a', p_orig uuid DEFAULT 'd0000000-0000-4000-8000-00000000000a', p_date date DEFAULT DATE '2026-05-04')
RETURNS uuid LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 original_driver_id, original_driver_name, assigned_driver_name,
                                 is_canceled, is_simulated)
  VALUES (_nt_id('trip:' || p_tag), p_company, _nt_id('import:' || p_import), p_date, '08:00', '09:00',
          p_orig, 'NT Orig', 'NT Orig', p_canceled, p_simulated);
  UPDATE fahrtenbuch_trips SET assigned_driver_id = p_assigned WHERE id = _nt_id('trip:' || p_tag);
  RETURN _nt_id('trip:' || p_tag);
END $$;

CREATE OR REPLACE FUNCTION _nt_note(p_tag text, p_company uuid DEFAULT 'c0000000-0000-4000-8000-00000000000a',
  p_driver uuid DEFAULT 'd0000000-0000-4000-8000-00000000000a') RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id)
  VALUES (_nt_id('note:' || p_tag), 'a0000000-0000-4000-8000-000000000001', p_driver, 'NT ' || p_tag, p_company);
  RETURN _nt_id('note:' || p_tag);
END $$;

CREATE OR REPLACE FUNCTION _nt_link(p_tag text, p_note text, p_trip text) RETURNS text
LANGUAGE sql AS $$
  SELECT _nt_call('owner', format($q$INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by)
    VALUES (%L, 'c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$,
    _nt_id('link:' || p_tag), _nt_id('note:' || p_note), _nt_id('trip:' || p_trip)))
$$;

SELECT _nt_note('n1'); SELECT _nt_note('n2'); SELECT _nt_note('nb', 'c0000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-00000000000b');
SELECT _nt_trip('ok',   'a',  'c0000000-0000-4000-8000-00000000000a');
SELECT _nt_trip('can',  'a',  'c0000000-0000-4000-8000-00000000000a', true);
SELECT _nt_trip('sim',  'sim', 'c0000000-0000-4000-8000-00000000000a', false, true, p_date => DATE '2026-09-14');
SELECT _nt_trip('re',   'a',  'c0000000-0000-4000-8000-00000000000a', false, false, _nt_id('driver:a2'));
SELECT _nt_trip('b',    'b',  'c0000000-0000-4000-8000-00000000000b', false, false, 'd0000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-00000000000b');
SELECT _nt_trip('free', 'a',  'c0000000-0000-4000-8000-00000000000a');
SELECT _nt_trip('free2', 'a', 'c0000000-0000-4000-8000-00000000000a');

-- ─── §1 the insert trigger ───────────────────────────────────────────────────

DO $$
DECLARE
  v_ins constant text := $q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
    VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$;
BEGIN
  PERFORM _nt_rec('§1 a canceled trip is refused', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:can'))), 'ERR P0001 trip_canceled');
  PERFORM _nt_rec('§1 a simulated trip is refused', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:sim'))), 'ERR P0001 trip_simulated');
  PERFORM _nt_rec('§1 a trip already given to another driver is refused', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:re'))), 'ERR P0001 trip_already_reassigned');
  PERFORM _nt_rec('§1 a trip of another company is refused', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:b'))), 'ERR P0001 company_mismatch');
  PERFORM _nt_rec('§1 a note of another company is refused', _nt_try('owner', format(v_ins, _nt_id('note:nb'), _nt_id('trip:ok'))), 'ERR P0001 company_mismatch');
  PERFORM _nt_rec('§1 a row that arrives removed is refused',
    _nt_try('owner', format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by, removed_at, removed_reason)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001', now(), 'x')$q$,
      _nt_id('note:n1'), _nt_id('trip:ok'))), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§1 an unknown trip answers like another company''s', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:nowhere'))), 'ERR P0001 company_mismatch');
  PERFORM _nt_rec('§1 an unknown note answers like another company''s', _nt_try('owner', format(v_ins, _nt_id('note:nowhere'), _nt_id('trip:ok'))), 'ERR P0001 company_mismatch');
  PERFORM _nt_rec('§1 a member naming another company is refused before any of its rows is read',
    _nt_try('a0000000-0000-4000-8000-000000000001', format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES ('c0000000-0000-4000-8000-00000000000b', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$, _nt_id('note:nb'), _nt_id('trip:b'))),
    'ERR 42501 company_mismatch');
  PERFORM _nt_rec('§1 the good path: one live link', _nt_link('l1', 'n1', 'ok'), 'rows 1');
  PERFORM _nt_rec('§1 the same live link twice is refused by the partial unique index', _nt_try('owner', format(v_ins, _nt_id('note:n1'), _nt_id('trip:ok'))), 'ERR 23505 %', true);
  PERFORM _nt_rec('§1 another note may link the same trip', _nt_try('owner', format(v_ins, _nt_id('note:n2'), _nt_id('trip:ok'))), 'rows 1');
END $$;

-- ─── §2 the update guard ─────────────────────────────────────────────────────

DO $$
DECLARE
  v_u constant text := 'UPDATE driver_note_trips SET %s WHERE id = ' || quote_literal(_nt_id('link:l1'));
BEGIN
  PERFORM _nt_rec('§2 note_id is immutable', _nt_try('owner', format(v_u, format('note_id = %L', _nt_id('note:n2')))), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 trip_id is immutable', _nt_try('owner', format(v_u, format('trip_id = %L', _nt_id('trip:free')))), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 company_id is immutable', _nt_try('owner', format(v_u, 'company_id = ''c0000000-0000-4000-8000-00000000000b''')), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 created_at is immutable', _nt_try('owner', format(v_u, 'created_at = now() - interval ''1 day''')), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 created_by may not be handed to someone else', _nt_try('owner', format(v_u, 'created_by = ''a0000000-0000-4000-8000-000000000002''')), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 created_by may become NULL (the SET NULL of a deleted account)', _nt_try('owner', format(v_u, 'created_by = NULL')), 'rows 1');
  PERFORM _nt_rec('§2 a removal needs its reason (check constraint)', _nt_try('owner', format(v_u, 'removed_at = now()')), 'ERR 23514 %', true);
  PERFORM _nt_rec('§2 a removal by the administrator, who tries to forge the time',
    _nt_call('a0000000-0000-4000-8000-000000000001', format(v_u, 'removed_at = ''2000-01-01'', removed_reason = ''ok''')), 'rows 1');
  PERFORM _nt_rec('§2 the stamp is the transaction time, not the caller''s value',
    (SELECT (removed_at = now())::text FROM driver_note_trips WHERE id = _nt_id('link:l1')), 'true');
  PERFORM _nt_rec('§2 removed_by is the caller', (SELECT removed_by::text FROM driver_note_trips WHERE id = _nt_id('link:l1')), 'a0000000-0000-4000-8000-000000000001');
  PERFORM _nt_rec('§2 a second removal is refused', _nt_try('owner', format(v_u, 'removed_reason = ''again''')), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 a removed link is never made live again', _nt_try('owner', format(v_u, 'removed_at = NULL, removed_reason = NULL')), 'ERR P0001 link_removal_only');
  PERFORM _nt_rec('§2 the same pair can be linked anew after a removal', _nt_link('l1b', 'n1', 'ok'), 'rows 1');
END $$;

-- an account that created a link is deleted: created_by goes NULL through the guard
INSERT INTO auth.users (id, email) VALUES (_nt_id('user:gone'), 'nt-gone@test.invalid');
INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by)
VALUES (_nt_id('link:gone'), 'c0000000-0000-4000-8000-00000000000a', _nt_id('note:n2'), _nt_id('trip:free'), _nt_id('user:gone'));

DO $$
BEGIN
  PERFORM _nt_rec('§2 deleting the creator''s account sets created_by NULL and passes the guard',
    _nt_call('owner', format('DELETE FROM auth.users WHERE id = %L', _nt_id('user:gone'))), 'rows 1');
  PERFORM _nt_rec('§2 …and the link survives with no creator',
    (SELECT (count(*) FILTER (WHERE created_by IS NULL))::text FROM driver_note_trips WHERE id = _nt_id('link:gone')), '1');
END $$;

-- ─── §3 the seven principals ─────────────────────────────────────────────────

DO $$
DECLARE
  v_sel constant text := 'SELECT count(*)::text FROM driver_note_trips';
BEGIN
  PERFORM _nt_rec('§3 anon has no grant on the table', _nt_try('anon', v_sel), 'ERR 42501 %', true);
  PERFORM _nt_rec('§3 a viewer reads company A''s links', (_nt_try('a0000000-0000-4000-8000-000000000003', v_sel)::int > 0)::text, 'true');
  PERFORM _nt_rec('§3 an editor reads them', (_nt_try('a0000000-0000-4000-8000-000000000002', v_sel)::int > 0)::text, 'true');
  PERFORM _nt_rec('§3 a supervisor reads them', (_nt_try(_nt_id('user:supervisor')::text, v_sel)::int > 0)::text, 'true');
  PERFORM _nt_rec('§3 the other company reads none of them', _nt_try('b0000000-0000-4000-8000-000000000001', v_sel), '0');
  PERFORM _nt_rec('§3 a platform owner outside a context reads none', _nt_try('50000000-0000-4000-8000-000000000001', v_sel), '0');
  PERFORM _nt_rec('§3 the viewer may not link', _nt_try('a0000000-0000-4000-8000-000000000003',
    format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000003')$q$, _nt_id('note:n1'), _nt_id('trip:free'))), 'ERR 42501 %', true);
  PERFORM _nt_rec('§3 the editor links as himself', _nt_try('a0000000-0000-4000-8000-000000000002',
    format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000002')$q$, _nt_id('note:n1'), _nt_id('trip:free'))), 'rows 1');
  PERFORM _nt_rec('§3 the editor may not link as someone else', _nt_try('a0000000-0000-4000-8000-000000000002',
    format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$, _nt_id('note:n1'), _nt_id('trip:free'))), 'ERR 42501 %', true);
  PERFORM _nt_rec('§3 nobody deletes a link, the administrator included', _nt_try('a0000000-0000-4000-8000-000000000001',
    format('DELETE FROM driver_note_trips WHERE id = %L', _nt_id('link:l1b'))), 'ERR 42501 %', true);
END $$;

-- ─── §4 the trips wall ───────────────────────────────────────────────────────
-- trip:ok is protected by link l1b (note n1) and by a second live link.

DO $$
DECLARE
  v_set constant text := 'UPDATE fahrtenbuch_trips SET %s WHERE id = %L';
BEGIN
  PERFORM _nt_rec('§4 another driver is refused, for the owner too',
    _nt_try('owner', format(v_set, format('assigned_driver_id = %L', _nt_id('driver:a2')), _nt_id('trip:ok'))), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§4 another driver NAME is refused',
    _nt_try('owner', format(v_set, 'assigned_driver_name = ''Somebody Else''', _nt_id('trip:ok'))), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§4 clearing the driver is refused',
    _nt_try('owner', format(v_set, 'assigned_driver_id = NULL', _nt_id('trip:ok'))), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§4 the same driver passes (the wall is not a freeze)',
    _nt_try('owner', format(v_set, 'assigned_driver_id = assigned_driver_id', _nt_id('trip:ok'))), 'rows 1');
  PERFORM _nt_rec('§4 an unrelated mutable column passes',
    _nt_try('owner', format(v_set, 'assignment_note = ''x''', _nt_id('trip:ok'))), 'rows 1');
  PERFORM _nt_rec('§4 an unprotected trip is reassigned freely',
    _nt_try('owner', format(v_set, format('assigned_driver_id = %L', _nt_id('driver:a2')), _nt_id('trip:free2'))), 'rows 1');
END $$;

-- a removed link protects nothing: trip:rm is protected, then its link removed
INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time, original_driver_id, original_driver_name, assigned_driver_name, is_canceled, is_simulated)
VALUES (_nt_id('trip:rm'), 'c0000000-0000-4000-8000-00000000000a', _nt_id('import:a2'), DATE '2026-06-04', '08:00', '09:00',
        'd0000000-0000-4000-8000-00000000000a', 'NT Orig', 'NT Orig', false, false);
UPDATE fahrtenbuch_trips SET assigned_driver_id = 'd0000000-0000-4000-8000-00000000000a' WHERE id = _nt_id('trip:rm');
SELECT _nt_link('lrm', 'n1', 'rm');

DO $$
BEGIN
  PERFORM _nt_rec('§4 healthy: the protected trip refuses', _nt_try('owner', format('UPDATE fahrtenbuch_trips SET assigned_driver_id = %L WHERE id = %L', _nt_id('driver:a2'), _nt_id('trip:rm'))), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§4 remove the link', _nt_call('owner', format($q$UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'nt' WHERE id = %L$q$, _nt_id('link:lrm'))), 'rows 1');
  PERFORM _nt_rec('§4 a removed link no longer protects the driver', _nt_try('owner', format('UPDATE fahrtenbuch_trips SET assigned_driver_id = %L WHERE id = %L', _nt_id('driver:a2'), _nt_id('trip:rm'))), 'rows 1');
  PERFORM _nt_rec('§4 …nor the trip''s deletion', _nt_try('owner', format('DELETE FROM fahrtenbuch_trips WHERE id = %L', _nt_id('trip:rm'))), 'rows 1');
END $$;

-- ─── §5 the delete walls ─────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _nt_rec('§5 a protected trip is not deleted', _nt_try('owner', format('DELETE FROM fahrtenbuch_trips WHERE id = %L', _nt_id('trip:ok'))), 'ERR 23503 trip_protected');
  PERFORM _nt_rec('§5 a note with live links is not deleted', _nt_try('owner', format('DELETE FROM driver_notes WHERE id = %L', _nt_id('note:n1'))), 'ERR 23503 note_has_protected_trips');
  PERFORM _nt_rec('§5 the administrator is refused the same', _nt_try('a0000000-0000-4000-8000-000000000001', format('DELETE FROM driver_notes WHERE id = %L', _nt_id('note:n1'))), 'ERR 23503 note_has_protected_trips');
  PERFORM _nt_rec('§5 an import holding a protected trip is not deleted', _nt_try('owner', format('DELETE FROM fahrtenbuch_imports WHERE id = %L', _nt_id('import:a'))), 'ERR 23503 import_has_protected_trips');
  PERFORM _nt_rec('§5 a note with no live link is deleted', _nt_try('owner', format('DELETE FROM driver_notes WHERE id = %L', _nt_id('note:nb'))), 'rows 1');
  PERFORM _nt_rec('§5 an import with no protected trip is deleted', _nt_try('owner', format('DELETE FROM fahrtenbuch_imports WHERE id = %L', _nt_id('import:a3'))), 'rows 1');
END $$;

-- a company hard delete still goes through with live links
INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
VALUES (_nt_id('company:z'), 'NT Z', 'nt-z', 'approved', 'active', 'basic', 'active');
INSERT INTO drivers (id, company_id, name) VALUES (_nt_id('z:driver'), _nt_id('company:z'), 'NT Z Driver');
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256)
VALUES (_nt_id('z:import'), _nt_id('company:z'), 1, 2026, 'z.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-z')||md5('nt-z'));
INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time, original_driver_id, original_driver_name, assigned_driver_name, is_canceled, is_simulated)
VALUES (_nt_id('z:trip'), _nt_id('company:z'), _nt_id('z:import'), DATE '2026-01-05', '08:00', '09:00', _nt_id('z:driver'), 'Z', 'Z', false, false);
UPDATE fahrtenbuch_trips SET assigned_driver_id = _nt_id('z:driver') WHERE id = _nt_id('z:trip');
INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id)
VALUES (_nt_id('z:note'), 'a0000000-0000-4000-8000-000000000001', _nt_id('z:driver'), 'z', _nt_id('company:z'));
INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by)
VALUES (_nt_id('z:link'), _nt_id('company:z'), _nt_id('z:note'), _nt_id('z:trip'), 'a0000000-0000-4000-8000-000000000001');

DO $$
DECLARE v_co constant text := format('DELETE FROM companies WHERE id = %L', _nt_id('company:z'));
BEGIN
  PERFORM _nt_rec('§5 a company with live links is deleted by its hard delete', _nt_call('owner', v_co), 'rows 1');
  PERFORM _nt_rec('§5 …links, notes and trips are gone',
    (SELECT (count(*))::text FROM driver_note_trips WHERE company_id = _nt_id('company:z')), '0');
  PERFORM _nt_rec('§5 …and the trips', (SELECT count(*)::text FROM fahrtenbuch_trips WHERE company_id = _nt_id('company:z')), '0');
END $$;

-- ─── §6 the three RPCs ───────────────────────────────────────────────────────

INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256)
VALUES (_nt_id('import:p'), 'c0000000-0000-4000-8000-00000000000a', 8, 2026, 'nt-p.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-p')||md5('nt-p'));
SELECT _nt_trip('p1', 'p', 'c0000000-0000-4000-8000-00000000000a');
SELECT _nt_trip('p2', 'p', 'c0000000-0000-4000-8000-00000000000a');
SELECT _nt_link('lp1', 'n2', 'p1');

/* p_month: §6 applies month 8 for good, so a probe that must reach apply's
   change-row loop after it names month 9; month 8 would end at the
   already_applied answer and measure nothing. */
CREATE OR REPLACE FUNCTION _nt_payload(p_trip text, p_driver uuid, p_name text, p_month int DEFAULT 8) RETURNS text
LANGUAGE sql AS $$
  SELECT format($q$jsonb_build_object('import_id', %L, 'month', %s, 'year', 2026, 'source_file_name', 'nt-p.xlsx',
    'change_rows', jsonb_build_array(jsonb_build_object('trip_id', %L, 'driver_id', %L, 'driver_name', %L,
    'assignment_source', 'auto', 'block_id', 'b1')))$q$, _nt_id('import:p'), p_month, _nt_id('trip:' || p_trip), p_driver, p_name)
$$;

DO $$
DECLARE
  v_admin constant text := 'a0000000-0000-4000-8000-000000000001';
  v_drv   constant uuid := 'd0000000-0000-4000-8000-00000000000a';
  v_run   uuid;
  v_re    text;
BEGIN
  PERFORM _nt_rec('§6 reassign: another driver is refused', _nt_try(v_admin,
    format($q$SELECT reassign_fahrtenbuch_trip(%L, %L, 'x')::text$q$, _nt_id('trip:p1'), _nt_id('driver:a2'))), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§6 reassign: even the same driver is refused (a reassignment of a protected trip is never made)', _nt_try(v_admin,
    format($q$SELECT reassign_fahrtenbuch_trip(%L, %L, 'NT Orig')::text$q$, _nt_id('trip:p1'), v_drv)), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('§6 reassign: an unprotected trip goes to another driver', _nt_try(v_admin,
    format($q$SELECT 'ok' FROM (SELECT reassign_fahrtenbuch_trip(%L, %L, 'x')) qq$q$, _nt_id('trip:p2'), _nt_id('driver:a2'))), 'ok');
  PERFORM _nt_rec('§6 reassign: a canceled trip is refused', _nt_try(v_admin,
    format($q$SELECT reassign_fahrtenbuch_trip(%L, %L, 'x')::text$q$, _nt_id('trip:can'), _nt_id('driver:a2'))), 'ERR P0001 trip_canceled');

  PERFORM _nt_rec('§6 apply: another driver for a protected trip is refused', _nt_try(v_admin,
    format('SELECT apply_monthly_planning_run(%s)::text', _nt_payload('p1', _nt_id('driver:a2'), 'x'))), 'ERR P0001 protected_trip_in_change_set');
  PERFORM _nt_rec('§6 apply: a change set of unprotected trips only passes the wall', _nt_try(v_admin,
    format('SELECT left(apply_monthly_planning_run(%s)::text, 0)', _nt_payload('p2', _nt_id('driver:a2'), 'x'))), '', false);

  PERFORM _nt_rec('§6 apply: the same driver id under another spelling of the name is refused by the pre-check', _nt_try(v_admin,
    format('SELECT apply_monthly_planning_run(%s)::text', _nt_payload('p1', v_drv, 'nt orig'))), 'ERR P0001 protected_trip_in_change_set');
  -- The predicate the pre-check had before: the name counted only when both ids were NULL.
  PERFORM _nt_rec('§6 control: the earlier pre-check predicate let that row through',
    (SELECT (CASE WHEN v_drv IS NULL AND t.assigned_driver_id IS NULL
                  THEN 'nt orig' IS DISTINCT FROM t.assigned_driver_name
                  ELSE v_drv IS DISTINCT FROM t.assigned_driver_id END)::text
       FROM fahrtenbuch_trips t WHERE t.id = _nt_id('trip:p1')), 'false');

  PERFORM _nt_as(v_admin);
  EXECUTE format('SELECT (apply_monthly_planning_run(%s) ->> ''planning_run_id'')', _nt_payload('p1', v_drv, 'NT Orig')) INTO v_run;
  PERFORM _nt_reset();
  PERFORM _nt_rec('§6 apply: the same driver passes and answers a run', (v_run IS NOT NULL)::text, 'true');
  PERFORM _nt_rec('§6 apply: the trip took the lineage of the run',
    (SELECT (assignment_planning_run_id = v_run)::text FROM fahrtenbuch_trips WHERE id = _nt_id('trip:p1')), 'true');

  PERFORM _nt_rec('§6 replace: another driver for the protected trip is refused', _nt_try(v_admin,
    format('SELECT replace_monthly_planning_run(%s, %L)::text', _nt_payload('p1', _nt_id('driver:a2'), 'x'), v_run)), 'ERR P0001 protected_trip_in_change_set');
  PERFORM _nt_rec('§6 replace: the same driver id under another spelling of the name is refused by the pre-check', _nt_try(v_admin,
    format('SELECT replace_monthly_planning_run(%s, %L)::text', _nt_payload('p1', v_drv, 'nt orig'), v_run)), 'ERR P0001 protected_trip_in_change_set');
  PERFORM _nt_rec('§6 replace: the same driver passes, and its detach UPDATE of the old run still works', _nt_try(v_admin,
    format('SELECT left(replace_monthly_planning_run(%s, %L)::text, 0)', _nt_payload('p1', v_drv, 'NT Orig'), v_run)), '', false);
END $$;

-- ─── §7 the helper reaches the owners of the three RPCs ──────────────────────

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.proname, p.proowner, pg_get_userbyid(p.proowner) AS owner_name
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'public'
              AND p.proname IN ('reassign_fahrtenbuch_trip', 'apply_monthly_planning_run', 'replace_monthly_planning_run')
  LOOP
    PERFORM _nt_rec(format('§7 the owner (%s) of %s uses app_private and executes the helper', r.owner_name, r.proname),
      (has_schema_privilege(r.proowner, 'app_private', 'USAGE')
       AND has_function_privilege(r.proowner, 'app_private.trip_is_protected(uuid)', 'EXECUTE'))::text, 'true');
  END LOOP;
  PERFORM _nt_rec('§7 no API role executes the helper',
    (has_function_privilege('anon', 'app_private.trip_is_protected(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.trip_is_protected(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.trip_is_protected(uuid)', 'EXECUTE'))::text, 'false');
END $$;

-- ─── §8 mutation controls ────────────────────────────────────────────────────

DO $$
DECLARE
  v_ins constant text := $q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
    VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$;
  v_fn_ins constant regprocedure := 'app_private.driver_note_trips_check_insert()'::regprocedure;
  v_fn_upd constant regprocedure := 'app_private.driver_note_trips_guard_update()'::regprocedure;
  v_fn_trip constant regprocedure := 'app_private.protected_trip_driver_wall()'::regprocedure;
  v_u constant text := 'UPDATE driver_note_trips SET %s WHERE id = ' || quote_literal(_nt_id('link:l1b'));
BEGIN
  PERFORM _nt_ctl('trip_canceled', _nt_mutant(v_fn_ins, 'trip_canceled', format(v_ins, _nt_id('note:n1'), _nt_id('trip:can'))));
  PERFORM _nt_ctl('trip_simulated', _nt_mutant(v_fn_ins, 'trip_simulated', format(v_ins, _nt_id('note:n1'), _nt_id('trip:sim'))));
  PERFORM _nt_ctl('trip_already_reassigned', _nt_mutant(v_fn_ins, 'trip_already_reassigned', format(v_ins, _nt_id('note:n1'), _nt_id('trip:re'))));
  PERFORM _nt_ctl('company_mismatch (trip)', _nt_mutant(v_fn_ins, 'company_mismatch', format(v_ins, _nt_id('note:n1'), _nt_id('trip:b'))));
  PERFORM _nt_ctl('link_removal_only on insert', _nt_mutant(v_fn_ins, 'link_removal_only',
    format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by, removed_at, removed_reason)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001', now(), 'x')$q$, _nt_id('note:n1'), _nt_id('trip:free'))));
  PERFORM _nt_ctl('link_removal_only on update (note_id)', _nt_mutant(v_fn_upd, 'link_removal_only', format(v_u, format('note_id = %L', _nt_id('note:n2')))));
  PERFORM _nt_ctl('link_removal_only on update (created_at)', _nt_mutant(v_fn_upd, 'link_removal_only', format(v_u, 'created_at = now() - interval ''1 day''')));
  PERFORM _nt_ctl('link_removal_only on update (second removal)', _nt_mutant(v_fn_upd, 'link_removal_only',
    format('UPDATE driver_note_trips SET removed_reason = ''again'' WHERE id = %L', _nt_id('link:lrm'))));
  PERFORM _nt_ctl('trip_protected on the trips update', _nt_mutant(v_fn_trip, 'trip_protected',
    format('UPDATE fahrtenbuch_trips SET assigned_driver_id = %L WHERE id = %L', _nt_id('driver:a2'), _nt_id('trip:ok')), 'owner', 'RETURN NEW;'));
  PERFORM _nt_ctl('trip_protected on the trips delete', _nt_mutant('app_private.protected_trip_delete_wall()'::regprocedure, 'trip_protected',
    format('DELETE FROM fahrtenbuch_trips WHERE id = %L', _nt_id('trip:ok'))));
  PERFORM _nt_ctl('note_has_protected_trips', _nt_mutant('app_private.driver_notes_keep_protected_trips()'::regprocedure, 'note_has_protected_trips',
    format('DELETE FROM driver_notes WHERE id = %L', _nt_id('note:n1'))));
  PERFORM _nt_ctl('import_has_protected_trips', _nt_mutant('app_private.protected_import_delete_wall()'::regprocedure, 'import_has_protected_trips',
    format('DELETE FROM fahrtenbuch_imports WHERE id = %L', _nt_id('import:a')), 'owner', 'NULL;',
    'app_private.protected_trip_delete_wall()'::regprocedure, 'trip_protected', 'NULL;'));
  PERFORM _nt_ctl('reassign wall (the trips trigger behind it cut as well)', _nt_mutant('public.reassign_fahrtenbuch_trip(uuid,uuid,text,text,text,text)'::regprocedure, 'trip_protected',
    format($q$SELECT 'ok' FROM (SELECT reassign_fahrtenbuch_trip(%L, %L, 'x')) qq$q$, _nt_id('trip:p1'), _nt_id('driver:a2')), 'a0000000-0000-4000-8000-000000000001', 'NULL;',
    v_fn_trip, 'trip_protected', 'RETURN NEW;'));
  PERFORM _nt_ctl('apply wall (the trips trigger behind it cut as well)', _nt_mutant('public.apply_monthly_planning_run(jsonb)'::regprocedure, 'protected_trip_in_change_set',
    format($q$SELECT CASE WHEN r ? 'planning_run_id' AND NOT (r ? 'already_applied' AND (r->>'already_applied')::boolean) THEN 'ok' ELSE r::text END
      FROM (SELECT apply_monthly_planning_run(%s) AS r) qq$q$, _nt_payload('p1', _nt_id('driver:a2'), 'x', 9)), 'a0000000-0000-4000-8000-000000000001', 'NULL;',
    v_fn_trip, 'trip_protected', 'RETURN NEW;'));
  PERFORM _nt_ctl('replace wall (the trips trigger behind it cut as well)', _nt_mutant('public.replace_monthly_planning_run(jsonb,uuid)'::regprocedure, 'protected_trip_in_change_set',
    format($q$SELECT 'ok' FROM (SELECT replace_monthly_planning_run(%s, %L)) qq$q$, _nt_payload('p1', _nt_id('driver:a2'), 'x'),
      (SELECT assignment_planning_run_id FROM fahrtenbuch_trips WHERE id = _nt_id('trip:p1'))),
    'a0000000-0000-4000-8000-000000000001', 'NULL;', v_fn_trip, 'trip_protected', 'RETURN NEW;'));
  PERFORM _nt_rec('control: the caller''s company test cut, the policy refuses with no hint',
    _nt_mutant(v_fn_ins, 'company_mismatch',
      format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
        VALUES ('c0000000-0000-4000-8000-00000000000b', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$, _nt_id('note:nb'), _nt_id('trip:b')),
      'a0000000-0000-4000-8000-000000000001'), 'ERR 42501 (no hint)');
  PERFORM _nt_rec('control: the apply pre-check cut, a renamed driver reaches the trips wall instead',
    _nt_mutant('public.apply_monthly_planning_run(jsonb)'::regprocedure, 'protected_trip_in_change_set',
      format('SELECT apply_monthly_planning_run(%s)::text', _nt_payload('p1', 'd0000000-0000-4000-8000-00000000000a', 'nt orig', 9)),
      'a0000000-0000-4000-8000-000000000001'), 'ERR P0001 trip_protected');
  PERFORM _nt_rec('control: the insert trigger dropped lets a canceled trip in',
    CASE WHEN _nt_nodrop('public.driver_note_trips', 'driver_note_trips_check_insert', format(v_ins, _nt_id('note:n1'), _nt_id('trip:can'))) = 'rows 1' THEN 'passes' ELSE 'refused' END, 'passes');
  PERFORM _nt_rec('control: the trips trigger dropped lets another driver in',
    CASE WHEN _nt_nodrop('public.fahrtenbuch_trips', 'protect_fahrtenbuch_note_trip_driver',
      format('UPDATE fahrtenbuch_trips SET assigned_driver_id = %L WHERE id = %L', _nt_id('driver:a2'), _nt_id('trip:ok'))) = 'rows 1' THEN 'passes' ELSE 'refused' END, 'passes');
END $$;

-- ─── the verdict, all at once ────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer; r record; v_msg text := '';
BEGIN
  SELECT count(*) INTO v_bad FROM _nt_out WHERE NOT matched;
  IF v_bad = 0 THEN
    RAISE NOTICE '── driver note trips: all % probes matched ──', (SELECT count(*) FROM _nt_out);
    RETURN;
  END IF;
  FOR r IN SELECT * FROM _nt_out WHERE NOT matched ORDER BY n LOOP
    v_msg := v_msg || format(E'\n  %s. %s\n     expected: %s\n     actual:   %s', r.n, r.label, r.expected, r.actual);
  END LOOP;
  RAISE EXCEPTION 'driver note trips: % of % probes did not match:%', v_bad, (SELECT count(*) FROM _nt_out), v_msg;
END $$;

ROLLBACK;
