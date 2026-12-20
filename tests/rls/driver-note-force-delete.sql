-- ═══════════════════════════════════════════════════════════════════════════
--  Force-delete a protected driver note (20261220120000)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  public.driver_note_force_delete(note_id, reason) deletes a driver note that
--  still protects Fahrtenbuch trips, detaching every live driver_note_trips link
--  first. It is the owner's reversal of the 06.12.2026 "a note with protected
--  trips cannot be deleted" rule. The sibling file driver-note-trips.sql pins the
--  walls this RPC is allowed to get past; this file is the RPC itself.
--
--    §1  the good path: the note is gone, the live links are counted and
--        detached, the Fahrtenbuch trips are untouched and reassignable again,
--        and the archive keeps the note and every link (live and removed alike).
--    §2  refusals: no EXECUTE for anon/service_role, a role without notes-edit,
--        an account with no active company, a NULL id, a bad reason, an unknown
--        or another company's note answering not_found.
--    §3  the archive is append-only and reachable by no API role.
--    §4  mutation controls: each refusal above is switched off and the probe is
--        shown to change its outcome, so the probe measured the refusal.
--
--  The RPC never touches fahrtenbuch_trips and removes links only through the
--  guarded UPDATE, so the Fahrtenbuch stays append-only and the one-way removal
--  record holds. The support-write context (view refuses, support audits) is the
--  existing trigger pair's and is pinned by platform-contexts.sql /
--  support-write-audit.sql, not here.
--
--  Runs inside BEGIN ... ROLLBACK. Ids come from md5('nt:' || name). Each kit
--  file is its own transaction, so the helpers are defined again here.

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

/* A mutation: the hint's RAISE statement removed from one function's body, the
   probe run, everything undone. p_repl replaces the statement (NULL lets the
   function go on). */
CREATE OR REPLACE FUNCTION _nt_cut(p_def text, p_hint text, p_repl text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(p_def, 'RAISE EXCEPTION [^;]*HINT = ''' || p_hint || '''[^;]*(?:''; ''[^;]*)?;', p_repl, 'g')
$$;

CREATE OR REPLACE FUNCTION _nt_mutant(p_fn regprocedure, p_hint text, p_probe text, p_who text DEFAULT 'owner',
  p_repl text DEFAULT 'NULL;')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_def text; v_new text; v_out text;
BEGIN
  v_def := pg_get_functiondef(p_fn);
  v_new := _nt_cut(v_def, p_hint, p_repl);
  IF v_new = v_def THEN RETURN 'MUTATION CHANGED NOTHING: ' || p_hint; END IF;
  BEGIN
    EXECUTE v_new;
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

-- ─── fixtures ────────────────────────────────────────────────────────────────
-- companies A/B, admin/editor/viewer A, driver A/B and the platform owner come
-- from the base seed. We add a second driver, one import and a few trips/notes.

INSERT INTO drivers (id, company_id, name) VALUES
  (_nt_id('driver:a2'), 'c0000000-0000-4000-8000-00000000000a', 'NT Driver A2');

INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256) VALUES
  (_nt_id('import:fd'), 'c0000000-0000-4000-8000-00000000000a', 5, 2026, 'nt-fd.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nt-fd')||md5('nt-fd'));

/* One trip: original driver A (id and name), assigned the same. */
CREATE OR REPLACE FUNCTION _nt_trip(p_tag text, p_company uuid DEFAULT 'c0000000-0000-4000-8000-00000000000a') RETURNS uuid
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 original_driver_id, original_driver_name, assigned_driver_name,
                                 is_canceled, is_simulated)
  VALUES (_nt_id('trip:' || p_tag), p_company, _nt_id('import:fd'), DATE '2026-05-04', '08:00', '09:00',
          'd0000000-0000-4000-8000-00000000000a', 'NT Orig', 'NT Orig', false, false);
  UPDATE fahrtenbuch_trips SET assigned_driver_id = 'd0000000-0000-4000-8000-00000000000a' WHERE id = _nt_id('trip:' || p_tag);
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

SELECT _nt_note('n1');                                                          -- refusal / mutation target, keeps a live link
SELECT _nt_note('g1');                                                          -- good path, one live link
SELECT _nt_note('g3');                                                          -- good path, one live + one removed link
SELECT _nt_note('g0');                                                          -- good path, no link at all
SELECT _nt_note('nb', 'c0000000-0000-4000-8000-00000000000b', 'd0000000-0000-4000-8000-00000000000b');  -- company B

SELECT _nt_trip('tn1');
SELECT _nt_trip('tg1');
SELECT _nt_trip('tga');
SELECT _nt_trip('tgb');

SELECT _nt_link('l_n1', 'n1', 'tn1');
SELECT _nt_link('l_g1', 'g1', 'tg1');
SELECT _nt_link('l_ga', 'g3', 'tga');
SELECT _nt_link('l_gb', 'g3', 'tgb');
-- g3's second link is removed, so a live and an already-removed link coexist on it
SELECT _nt_call('owner', format($q$UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'entfernt' WHERE id = %L$q$, _nt_id('link:l_gb')));

-- ─── §2 refusals (run first; they roll back and leave every note in place) ────

DO $$
DECLARE
  v_admin  constant text := 'a0000000-0000-4000-8000-000000000001';
  v_viewer constant text := 'a0000000-0000-4000-8000-000000000003';
  v_owner  constant text := '50000000-0000-4000-8000-000000000001';
  v_bAdmin constant text := 'b0000000-0000-4000-8000-000000000001';
  v_call   constant text := 'SELECT driver_note_force_delete(%L, %L)::text';
BEGIN
  PERFORM _nt_rec('§2 anon holds no EXECUTE', _nt_try('anon', format(v_call, _nt_id('note:n1'), 'x')), 'ERR 42501 (no hint)');
  PERFORM _nt_rec('§2 service_role holds no EXECUTE', _nt_try('service', format(v_call, _nt_id('note:n1'), 'x')), 'ERR 42501 (no hint)');
  PERFORM _nt_rec('§2 a viewer may not edit notes', _nt_try(v_viewer, format(v_call, _nt_id('note:n1'), 'x')), 'ERR 42501 not_authorized');
  PERFORM _nt_rec('§2 a platform owner outside a context has no active company', _nt_try(v_owner, format(v_call, _nt_id('note:n1'), 'x')), 'ERR 42501 not_authorized');
  PERFORM _nt_rec('§2 a NULL note id is refused', _nt_try(v_admin, 'SELECT driver_note_force_delete(NULL, ''x'')::text'), 'ERR 22023 note_id_required');
  PERFORM _nt_rec('§2 an empty reason is refused', _nt_try(v_admin, format(v_call, _nt_id('note:n1'), '')), 'ERR 22023 reason_length');
  PERFORM _nt_rec('§2 a blank reason is refused (btrim)', _nt_try(v_admin, format(v_call, _nt_id('note:n1'), '   ')), 'ERR 22023 reason_length');
  PERFORM _nt_rec('§2 a reason past 500 characters is refused', _nt_try(v_admin, format(v_call, _nt_id('note:n1'), repeat('x', 501))), 'ERR 22023 reason_length');
  PERFORM _nt_rec('§2 a 500-character reason is accepted (so the bound is not off by one)',
    _nt_try(v_admin, format('SELECT (driver_note_force_delete(%L, %L) ->> ''success'')', _nt_id('note:n1'), repeat('x', 500))), 'true');
  PERFORM _nt_rec('§2 another company''s note answers not_found, never a leak', _nt_try(v_admin, format(v_call, _nt_id('note:nb'), 'x')), 'ERR P0002 not_found');
  PERFORM _nt_rec('§2 an unknown note is not found', _nt_try(v_admin, format(v_call, _nt_id('note:nowhere'), 'x')), 'ERR P0002 not_found');
  PERFORM _nt_rec('§2 company B''s admin may not reach company A''s note', _nt_try(v_bAdmin, format(v_call, _nt_id('note:n1'), 'x')), 'ERR P0002 not_found');
END $$;

-- ─── §1 the good path (persists; inspected afterwards) ───────────────────────

DO $$
DECLARE
  v_admin constant text := 'a0000000-0000-4000-8000-000000000001';
  v_res   jsonb;
BEGIN
  -- g1: one live link
  PERFORM _nt_as(v_admin);
  EXECUTE format('SELECT driver_note_force_delete(%L, %L)', _nt_id('note:g1'), 'Fahrer hat aufgehoert') INTO v_res;
  PERFORM _nt_reset();
  PERFORM _nt_rec('§1 success', v_res->>'success', 'true');
  PERFORM _nt_rec('§1 one live link removed', v_res->>'links_removed', '1');
  PERFORM _nt_rec('§1 the note id is echoed', v_res->>'note_id', _nt_id('note:g1')::text);
  PERFORM _nt_rec('§1 the note is gone', (SELECT count(*)::text FROM driver_notes WHERE id = _nt_id('note:g1')), '0');
  PERFORM _nt_rec('§1 the link rows cascaded away', (SELECT count(*)::text FROM driver_note_trips WHERE note_id = _nt_id('note:g1')), '0');
  PERFORM _nt_rec('§1 the Fahrtenbuch trip is untouched', (SELECT count(*)::text FROM fahrtenbuch_trips WHERE id = _nt_id('trip:tg1')), '1');
  PERFORM _nt_rec('§1 the trip kept its driver', (SELECT assigned_driver_name FROM fahrtenbuch_trips WHERE id = _nt_id('trip:tg1')), 'NT Orig');
  PERFORM _nt_rec('§1 the trip is no longer protected', (SELECT app_private.trip_is_protected(_nt_id('trip:tg1')))::text, 'false');
  PERFORM _nt_rec('§1 …so it can be reassigned again', _nt_try('owner', format('UPDATE fahrtenbuch_trips SET assigned_driver_id = %L WHERE id = %L', _nt_id('driver:a2'), _nt_id('trip:tg1'))), 'rows 1');
  PERFORM _nt_rec('§1 the archive kept one row', (SELECT count(*)::text FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1')), '1');
  PERFORM _nt_rec('§1 the archive records the caller', (SELECT deleted_by::text FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1')), v_admin);
  PERFORM _nt_rec('§1 the archive keeps the reason', (SELECT delete_reason FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1')), 'Fahrer hat aufgehoert');
  PERFORM _nt_rec('§1 the archive note_row is the note', (SELECT note_row->>'id' FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1')), _nt_id('note:g1')::text);
  PERFORM _nt_rec('§1 the archive link_rows holds the one link', (SELECT jsonb_array_length(link_rows)::text FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1')), '1');

  -- g3: one live link and one already-removed link
  PERFORM _nt_as(v_admin);
  EXECUTE format('SELECT driver_note_force_delete(%L, %L)', _nt_id('note:g3'), 'Doppelte Notiz entfernt') INTO v_res;
  PERFORM _nt_reset();
  PERFORM _nt_rec('§1 (multi) only the live link is counted', v_res->>'links_removed', '1');
  PERFORM _nt_rec('§1 (multi) the archive keeps both links', (SELECT jsonb_array_length(link_rows)::text FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g3')), '2');

  -- g0: no link at all — the RPC is general, not only for protected notes
  PERFORM _nt_as(v_admin);
  EXECUTE format('SELECT driver_note_force_delete(%L, %L)', _nt_id('note:g0'), 'Leere Notiz') INTO v_res;
  PERFORM _nt_reset();
  PERFORM _nt_rec('§1 (empty) no link to remove', v_res->>'links_removed', '0');
  PERFORM _nt_rec('§1 (empty) the note is gone', (SELECT count(*)::text FROM driver_notes WHERE id = _nt_id('note:g0')), '0');
  PERFORM _nt_rec('§1 (empty) the archive link_rows is empty', (SELECT jsonb_array_length(link_rows)::text FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g0')), '0');
END $$;

-- ─── §3 the archive is append-only and reachable by no API role ──────────────

DO $$
DECLARE
  v_admin constant text := 'a0000000-0000-4000-8000-000000000001';
  v_arow  uuid;
BEGIN
  SELECT id INTO v_arow FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g1');
  PERFORM _nt_rec('§3 an API role cannot read it (no schema usage)',
    _nt_try(v_admin, 'SELECT count(*)::text FROM app_private.driver_note_delete_archive'), 'ERR 42501 %', true);
  PERFORM _nt_rec('§3 an API role cannot write it',
    _nt_try(v_admin, format($q$INSERT INTO app_private.driver_note_delete_archive (note_id, company_id, delete_reason, note_row, link_rows)
      VALUES (%L, 'c0000000-0000-4000-8000-00000000000a', 'x', '{}'::jsonb, '[]'::jsonb)$q$, _nt_id('note:n1'))), 'ERR 42501 %', true);
  PERFORM _nt_rec('§3 append-only refuses UPDATE, for the owner too',
    _nt_try('owner', format('UPDATE app_private.driver_note_delete_archive SET delete_reason = ''z'' WHERE id = %L', v_arow)), 'ERR P0001 (no hint)');
  PERFORM _nt_rec('§3 append-only refuses DELETE',
    _nt_try('owner', format('DELETE FROM app_private.driver_note_delete_archive WHERE id = %L', v_arow)), 'ERR P0001 (no hint)');
  PERFORM _nt_rec('§3 append-only refuses TRUNCATE',
    _nt_try('owner', 'TRUNCATE app_private.driver_note_delete_archive'), 'ERR P0001 (no hint)');
END $$;

-- The one DELETE the archive admits: a company hard delete. platform_company_delete
-- deletes the companies row (guard_company_hard_delete sets the marker), then purges
-- every company_id table with no FK, this archive among them. The probe emulates the
-- marker and deletes a row in a subtransaction it rolls back, so the row, the marker
-- and §4 are left exactly as they were. The control shows the same DELETE refused
-- with no marker, so the probe measured the stand-aside and not a vacuous success.

DO $$
DECLARE
  v_uid  constant text := 'a0000000-0000-4000-8000-000000000001';
  v_arow uuid;
  v_gone text;
BEGIN
  SELECT id INTO v_arow FROM app_private.driver_note_delete_archive WHERE note_id = _nt_id('note:g3');
  BEGIN
    PERFORM set_config('app_private.company_hard_delete', v_uid, true);
    DELETE FROM app_private.driver_note_delete_archive WHERE id = v_arow;
    SELECT count(*)::text INTO v_gone FROM app_private.driver_note_delete_archive WHERE id = v_arow;
    RAISE EXCEPTION '_nt rollback stand-aside probe';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> '_nt rollback stand-aside probe' THEN v_gone := 'ERR ' || SQLERRM; END IF;
  END;
  PERFORM _nt_rec('§3 a company hard delete may purge the archive', v_gone, '0');
  -- control: with no marker the very same DELETE is refused
  PERFORM _nt_rec('control: no marker → the DELETE is refused',
    _nt_try('owner', format('DELETE FROM app_private.driver_note_delete_archive WHERE id = %L', v_arow)), 'ERR P0001 (no hint)');
END $$;

-- ─── §4 mutation controls ────────────────────────────────────────────────────
-- Each cut is run on n1, which still has a live link, in a rolled-back
-- subtransaction. not_authorized and (via the archive NOT NULL) the others are
-- shown to change the probe's outcome, so each probe measured the refusal.

DO $$
DECLARE
  v_fn     constant regprocedure := 'public.driver_note_force_delete(uuid,text)'::regprocedure;
  v_viewer constant text := 'a0000000-0000-4000-8000-000000000003';
  v_admin  constant text := 'a0000000-0000-4000-8000-000000000001';
  v_call   constant text := 'SELECT driver_note_force_delete(%L, %L)::text';
BEGIN
  -- not_authorized cut: the viewer's call goes through and deletes the note
  PERFORM _nt_ctl('not_authorized cut → the viewer''s call goes through',
    _nt_mutant(v_fn, 'not_authorized', format(v_call, _nt_id('note:n1'), 'x'), v_viewer));
  -- note_id_required cut: a NULL id falls through to the lookup, which finds nothing
  PERFORM _nt_rec('control: note_id_required cut → a NULL id becomes not_found',
    _nt_mutant(v_fn, 'note_id_required', 'SELECT driver_note_force_delete(NULL, ''x'')::text', v_admin), 'ERR P0002 not_found');
  -- reason_length cut: an empty reason reaches the link's own removal-reason check
  PERFORM _nt_rec('control: reason_length cut → an empty reason hits the link''s reason check',
    _nt_mutant(v_fn, 'reason_length', format(v_call, _nt_id('note:n1'), ''), v_admin), 'ERR 23514 %', true);
  -- not_found cut: the empty row fails the archive's NOT NULL columns
  PERFORM _nt_rec('control: not_found cut → the empty row fails the archive NOT NULL',
    _nt_mutant(v_fn, 'not_found', format(v_call, _nt_id('note:nb'), 'x'), v_admin), 'ERR 23502 %', true);
END $$;

-- ─── the verdict, all at once ────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer; r record; v_msg text := '';
BEGIN
  SELECT count(*) INTO v_bad FROM _nt_out WHERE NOT matched;
  IF v_bad = 0 THEN
    RAISE NOTICE '── driver note force delete: all % probes matched ──', (SELECT count(*) FROM _nt_out);
    RETURN;
  END IF;
  FOR r IN SELECT * FROM _nt_out WHERE NOT matched ORDER BY n LOOP
    v_msg := v_msg || format(E'\n  %s. %s\n     expected: %s\n     actual:   %s', r.n, r.label, r.expected, r.actual);
  END LOOP;
  RAISE EXCEPTION 'driver note force delete: % of % probes did not match:%', v_bad, (SELECT count(*) FROM _nt_out), v_msg;
END $$;

ROLLBACK;
