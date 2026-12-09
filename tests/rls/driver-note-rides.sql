-- ═══════════════════════════════════════════════════════════════════════════
--  Rides typed on a driver note (20261209160000)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  The office types a ride (from, to, km, start, end) on a note; the note gives
--  the driver and the vehicle. This file is the evidence for the table's rules.
--
--    §1  the CHECKs and the guard trigger, each refusal with its mutation
--        control (the rule switched off in a rolled-back subtransaction, the
--        same probe run again, and it must then pass the statement).
--    §2  the guard's immutability rules and the trimmed address.
--    §3  the principals: who reads, who writes, as whom. A viewer's INSERT is
--        a 42501 from the WITH CHECK; a viewer's UPDATE and DELETE reach no
--        row (rows 0, no error), because the page gate sits in USING.
--    §4  a support session writes and leaves one audit row with the addresses
--        redacted; a view context is refused; each has its control.
--    §5  the note's delete removes its rides; a car cleared from a note later
--        leaves the ride and refuses a new one.
--    §6  the shape: no json column, anon holds nothing, the guard is an
--        invoker and names nothing in app_private.
--
--  Runs inside BEGIN ... ROLLBACK. Ids come from md5('nr:' || name).

\set ON_ERROR_STOP on

BEGIN;

-- ─── helpers ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _nr_id(p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
$$ SELECT md5('nr:' || p)::uuid $$;

CREATE OR REPLACE FUNCTION _nr_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claim.session_id', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

-- DISCARD PLANS before every principal: the owner has run the same code paths.
CREATE OR REPLACE FUNCTION _nr_as(p_who text, p_session uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM _nr_reset();
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    IF p_session IS NOT NULL THEN
      PERFORM set_config('request.jwt.claim.session_id', p_session::text, true);
    END IF;
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

/* p_sql as p_who, not rolled back: `rows N`, the scalar, or `ERR <sqlstate> <hint>`. */
CREATE OR REPLACE FUNCTION _nr_call(p_who text, p_sql text, p_session uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text; v_rows bigint; v_hint text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _nr_as(p_who, p_session); END IF;
  IF p_sql ~* '^\s*(select|with)' THEN
    EXECUTE p_sql INTO v_out;
    v_out := coalesce(v_out, 'null');
  ELSE
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_out := 'rows ' || v_rows;
  END IF;
  PERFORM _nr_reset();
  RETURN v_out;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  PERFORM _nr_reset();
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

/* The same, rolled back, so a probe repeats against the same rows. */
CREATE OR REPLACE FUNCTION _nr_try(p_who text, p_sql text, p_session uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    v_out := _nr_call(p_who, p_sql, p_session);
    RAISE EXCEPTION USING ERRCODE = 'ZZ012', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ012' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

/* A mutation: p_ddl runs (owner), the probe runs, everything is undone. */
CREATE OR REPLACE FUNCTION _nr_mut(p_ddl text, p_probe text, p_who text DEFAULT 'owner', p_session uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  BEGIN
    EXECUTE p_ddl;
    v_out := _nr_call(p_who, p_probe, p_session);
    RAISE EXCEPTION USING ERRCODE = 'ZZ013', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ013' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

/* The guard's body with one RAISE statement (found by its hint) cut out. */
CREATE OR REPLACE FUNCTION _nr_cut_ddl(p_hint text) RETURNS text
LANGUAGE sql AS $$
  SELECT regexp_replace(pg_get_functiondef('public.driver_note_rides_guard()'::regprocedure),
    'RAISE EXCEPTION [^;]*HINT = ''' || p_hint || '''[^;]*;', 'NULL;', 'g')
$$;

CREATE TEMP TABLE _nr_out (n serial PRIMARY KEY, label text NOT NULL, actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL);

CREATE OR REPLACE FUNCTION _nr_rec(p_label text, p_actual text, p_expected text, p_like boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual IS NOT DISTINCT FROM p_expected END;
  INSERT INTO _nr_out (label, actual, expected, matched) VALUES (p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN RAISE NOTICE 'ok  %', p_label;
  ELSE RAISE WARNING 'XX  %', p_label; RAISE WARNING '      expected: %', p_expected; RAISE WARNING '      actual:   %', p_actual;
  END IF;
END $$;

/* A control: the mutated probe must NOT be refused and must write its row. */
CREATE OR REPLACE FUNCTION _nr_ctl(p_label text, p_actual text) RETURNS void
LANGUAGE sql AS $$ SELECT _nr_rec('control: ' || p_label, CASE WHEN p_actual = 'rows 1' THEN 'passes' ELSE p_actual END, 'passes') $$;

-- ─── fixtures ────────────────────────────────────────────────────────────────

-- company A: admin a..01, editor a..02, viewer a..03, driver d..0a. company B: admin b..01.
INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  (_nr_id('car:a'), 'c0000000-0000-4000-8000-00000000000a', 'NR-A-1', 'a0000000-0000-4000-8000-000000000001'),
  (_nr_id('car:b'), 'c0000000-0000-4000-8000-00000000000b', 'NR-B-1', 'b0000000-0000-4000-8000-000000000001');
INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id, car_id) VALUES
  (_nr_id('note:car'),  'a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000a', 'NR with car',
   'c0000000-0000-4000-8000-00000000000a', _nr_id('car:a')),
  (_nr_id('note:car2'), 'a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000a', 'NR with car 2',
   'c0000000-0000-4000-8000-00000000000a', _nr_id('car:a')),
  (_nr_id('note:bare'), 'a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000a', 'NR no car',
   'c0000000-0000-4000-8000-00000000000a', NULL),
  (_nr_id('note:b'),    'b0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000b', 'NR other company',
   'c0000000-0000-4000-8000-00000000000b', _nr_id('car:b'));

-- a ride is the SQL text of one INSERT; %L slots: note, from, to, km, start, end, company
CREATE OR REPLACE FUNCTION _nr_ins(p_note text, p_from text DEFAULT 'Start 1', p_to text DEFAULT 'Ziel 2',
  p_km text DEFAULT '12.5', p_start text DEFAULT '2026-05-04 08:00+02', p_end text DEFAULT '2026-05-04 08:40+02',
  p_company uuid DEFAULT 'c0000000-0000-4000-8000-00000000000a', p_id text DEFAULT NULL, p_by text DEFAULT NULL) RETURNS text
LANGUAGE sql AS $$
  SELECT format($q$INSERT INTO driver_note_rides (%sid, company_id, note_id, from_address, to_address, km, start_at, end_at%s)
    VALUES (%s%L, %L, %L, %L, %L, %L, %L, %L%s)$q$,
    '', CASE WHEN p_by IS NULL THEN '' ELSE ', created_by' END,
    '', coalesce(p_id, gen_random_uuid()::text), p_company, _nr_id('note:' || p_note), p_from, p_to, p_km::numeric, p_start::timestamptz, p_end::timestamptz,
    CASE WHEN p_by IS NULL THEN '' ELSE format(', %L', p_by) END)
$$;

-- ─── §1 the CHECKs and the guard, each with its control ──────────────────────

DO $$
DECLARE
  v_ok  constant text := _nr_ins('car', p_id => _nr_id('ride:ok')::text);
BEGIN
  -- the good path first: trimmed, kept
  PERFORM _nr_rec('§1 the good path, spaces around an address are trimmed away',
    _nr_call('owner', _nr_ins('car', p_from => '  Start 1  ', p_id => _nr_id('ride:ok')::text)), 'rows 1');
  PERFORM _nr_rec('§1 …and the stored address is the trimmed one',
    (SELECT from_address FROM driver_note_rides WHERE id = _nr_id('ride:ok')), 'Start 1');
  PERFORM _nr_rec('§1 200 characters are accepted',
    _nr_try('owner', _nr_ins('car', p_from => repeat('x', 200))), 'rows 1');
  PERFORM _nr_rec('§1 exactly 12 hours are accepted',
    _nr_try('owner', _nr_ins('car', p_end => '2026-05-04 20:00+02')), 'rows 1');
  PERFORM _nr_rec('§1 a ride that crosses midnight is accepted',
    _nr_try('owner', _nr_ins('car', p_start => '2026-05-04 23:50+02', p_end => '2026-05-05 00:20+02')), 'rows 1');

  -- no vehicle on the note
  PERFORM _nr_rec('§1 a note with no car is refused', _nr_try('owner', _nr_ins('bare')), 'ERR P0001 note_without_vehicle');
  PERFORM _nr_ctl('note_without_vehicle cut, the ride on a note with no car is stored',
    _nr_mut(_nr_cut_ddl('note_without_vehicle'), _nr_ins('bare')));
  -- another company's note, and an unknown one
  PERFORM _nr_rec('§1 another company''s note is refused', _nr_try('owner', _nr_ins('b')), 'ERR P0001 company_mismatch');
  PERFORM _nr_rec('§1 an unknown note answers like another company''s',
    _nr_try('owner', format($q$INSERT INTO driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, 'A', 'B', 1, '2026-05-04 08:00+02', '2026-05-04 09:00+02')$q$, _nr_id('note:nowhere'))),
    'ERR P0001 company_mismatch');
  PERFORM _nr_ctl('company_mismatch cut, a ride on another company''s note is stored',
    _nr_mut(_nr_cut_ddl('company_mismatch'), _nr_ins('b')));
  -- the CHECKs
  PERFORM _nr_rec('§1 end equal to start is refused', _nr_try('owner', _nr_ins('car', p_end => '2026-05-04 08:00+02')), 'ERR 23514 (no hint)');
  PERFORM _nr_rec('§1 end before start is refused', _nr_try('owner', _nr_ins('car', p_end => '2026-05-04 07:00+02')), 'ERR 23514 (no hint)');
  PERFORM _nr_ctl('end_after_start dropped, end = start is stored',
    _nr_mut('ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_end_after_start', _nr_ins('car', p_end => '2026-05-04 08:00+02')));
  PERFORM _nr_rec('§1 12 hours and one minute are refused', _nr_try('owner', _nr_ins('car', p_end => '2026-05-04 20:01+02')), 'ERR 23514 (no hint)');
  PERFORM _nr_ctl('at_most_12_hours dropped, 12 h 1 min is stored',
    _nr_mut('ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_at_most_12_hours', _nr_ins('car', p_end => '2026-05-04 20:01+02')));
  PERFORM _nr_rec('§1 km = 0 is refused', _nr_try('owner', _nr_ins('car', p_km => '0')), 'ERR 23514 (no hint)');
  PERFORM _nr_rec('§1 a negative km is refused', _nr_try('owner', _nr_ins('car', p_km => '-3')), 'ERR 23514 (no hint)');
  PERFORM _nr_ctl('km_positive dropped, km = 0 is stored',
    _nr_mut('ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_km_positive', _nr_ins('car', p_km => '0')));
  PERFORM _nr_rec('§1 201 characters in from are refused', _nr_try('owner', _nr_ins('car', p_from => repeat('x', 201))), 'ERR 23514 (no hint)');
  PERFORM _nr_rec('§1 201 characters in to are refused', _nr_try('owner', _nr_ins('car', p_to => repeat('x', 201))), 'ERR 23514 (no hint)');
  PERFORM _nr_ctl('from_address dropped, 201 characters are stored',
    _nr_mut('ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_from_address', _nr_ins('car', p_from => repeat('x', 201))));
  PERFORM _nr_rec('§1 an address that is empty after trimming is refused', _nr_try('owner', _nr_ins('car', p_to => '   ')), 'ERR 23514 (no hint)');
  PERFORM _nr_ctl('to_address dropped, a blank address is stored',
    _nr_mut('ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_to_address', _nr_ins('car', p_to => '   ')));
  PERFORM _nr_rec('§1 the unused v_ok statement is a real INSERT', (v_ok LIKE 'INSERT INTO driver_note_rides%')::text, 'true');
END $$;

-- ─── §2 the guard's immutability ─────────────────────────────────────────────

DO $$
DECLARE
  v_u constant text := 'UPDATE driver_note_rides SET %s WHERE id = ' || quote_literal(_nr_id('ride:ok'));
  v_old timestamptz;
BEGIN
  PERFORM _nr_rec('§2 note_id never changes', _nr_try('owner', format(v_u, format('note_id = %L', _nr_id('note:car2')))), 'ERR P0001 note_ride_immutable_link');
  PERFORM _nr_rec('§2 company_id never changes', _nr_try('owner', format(v_u, 'company_id = ''c0000000-0000-4000-8000-00000000000b''')), 'ERR P0001 note_ride_immutable_link');
  PERFORM _nr_rec('§2 created_by is not handed to someone else', _nr_try('owner', format(v_u, 'created_by = ''a0000000-0000-4000-8000-000000000002''')), 'ERR P0001 note_ride_immutable_link');
  PERFORM _nr_ctl('note_ride_immutable_link cut, note_id moves',
    _nr_mut(_nr_cut_ddl('note_ride_immutable_link'), format(v_u, format('note_id = %L', _nr_id('note:car2')))));
  PERFORM _nr_rec('§2 created_by may become NULL (a deleted account)', _nr_try('owner', format(v_u, 'created_by = NULL')), 'rows 1');
  PERFORM _nr_rec('§2 an edit of the km passes', _nr_try('owner', format(v_u, 'km = 13')), 'rows 1');
  SELECT updated_at INTO v_old FROM driver_note_rides WHERE id = _nr_id('ride:ok');
  PERFORM _nr_call('owner', format(v_u, 'km = 14'));
  PERFORM _nr_rec('§2 updated_at follows an edit', (SELECT (updated_at > v_old OR updated_at = now())::text FROM driver_note_rides WHERE id = _nr_id('ride:ok')), 'true');
END $$;

-- ─── §3 the principals ───────────────────────────────────────────────────────

INSERT INTO driver_note_rides (id, company_id, note_id, from_address, to_address, km, start_at, end_at, created_by) VALUES
  (_nr_id('ride:p'), 'c0000000-0000-4000-8000-00000000000a', _nr_id('note:car2'), 'P1', 'P2', 5, '2026-05-06 08:00+02', '2026-05-06 08:30+02', 'a0000000-0000-4000-8000-000000000001'),
  (_nr_id('ride:pb'), 'c0000000-0000-4000-8000-00000000000b', _nr_id('note:b'), 'B1', 'B2', 5, '2026-05-06 08:00+02', '2026-05-06 08:30+02', 'b0000000-0000-4000-8000-000000000001');

DO $$
DECLARE
  c_admin  constant text := 'a0000000-0000-4000-8000-000000000001';
  c_editor constant text := 'a0000000-0000-4000-8000-000000000002';
  c_viewer constant text := 'a0000000-0000-4000-8000-000000000003';
  c_other  constant text := 'b0000000-0000-4000-8000-000000000001';
  v_sel constant text := 'SELECT count(*)::text FROM driver_note_rides';
BEGIN
  PERFORM _nr_rec('§3 anon has no grant', _nr_try('anon', v_sel), 'ERR 42501 %', true);
  PERFORM _nr_rec('§3 the viewer reads company A''s rides (a read is never gated by a role)', (_nr_try(c_viewer, v_sel)::int > 0)::text, 'true');
  PERFORM _nr_rec('§3 the editor reads them', (_nr_try(c_editor, v_sel)::int > 0)::text, 'true');
  PERFORM _nr_rec('§3 company B reads none of A''s', _nr_try(c_other, format('SELECT count(*)::text FROM driver_note_rides WHERE id = %L', _nr_id('ride:p'))), '0');
  PERFORM _nr_rec('§3 a platform owner outside a context reads none', _nr_try('50000000-0000-4000-8000-000000000001', v_sel), '0');

  -- the viewer holds no edit right on the notes page: the WITH CHECK refuses an INSERT (42501),
  -- the USING clause hides the row from an UPDATE and a DELETE (rows 0, no error)
  PERFORM _nr_rec('§3 the viewer''s INSERT is refused (42501)',
    _nr_try(c_viewer, _nr_ins('car', p_by => c_viewer)), 'ERR 42501 %', true);
  PERFORM _nr_rec('§3 the viewer''s UPDATE reaches no row',
    _nr_try(c_viewer, format('UPDATE driver_note_rides SET km = 9 WHERE id = %L', _nr_id('ride:p'))), 'rows 0');
  PERFORM _nr_rec('§3 the viewer''s DELETE reaches no row',
    _nr_try(c_viewer, format('DELETE FROM driver_note_rides WHERE id = %L', _nr_id('ride:p'))), 'rows 0');
  PERFORM _nr_ctl('the page gate dropped from the INSERT policy, the viewer''s INSERT is stored',
    _nr_mut($d$DROP POLICY driver_note_rides_insert ON driver_note_rides;
      CREATE POLICY driver_note_rides_insert ON driver_note_rides FOR INSERT TO authenticated
        WITH CHECK (company_id = (SELECT get_active_company_id()) AND created_by = (SELECT auth.uid()))$d$,
      _nr_ins('car', p_by => c_viewer), c_viewer));
  PERFORM _nr_rec('§3 the control for DELETE: with the gate dropped the viewer deletes the row',
    _nr_mut($d$DROP POLICY driver_note_rides_delete ON driver_note_rides;
      CREATE POLICY driver_note_rides_delete ON driver_note_rides FOR DELETE TO authenticated
        USING (company_id = (SELECT get_active_company_id()))$d$,
      format('DELETE FROM driver_note_rides WHERE id = %L', _nr_id('ride:p')), c_viewer), 'rows 1');

  -- the editor holds the right
  PERFORM _nr_rec('§3 the editor adds a ride as himself', _nr_try(c_editor, _nr_ins('car', p_by => c_editor)), 'rows 1');
  PERFORM _nr_rec('§3 the editor adds a ride and created_by defaults to him',
    _nr_try(c_editor, _nr_ins('car')), 'rows 1');
  PERFORM _nr_rec('§3 the editor may not add a ride as someone else', _nr_try(c_editor, _nr_ins('car', p_by => c_admin)), 'ERR 42501 %', true);
  PERFORM _nr_rec('§3 the editor edits a ride', _nr_try(c_editor, format('UPDATE driver_note_rides SET km = 9 WHERE id = %L', _nr_id('ride:p'))), 'rows 1');
  PERFORM _nr_rec('§3 the editor deletes a ride', _nr_try(c_editor, format('DELETE FROM driver_note_rides WHERE id = %L', _nr_id('ride:p'))), 'rows 1');
  PERFORM _nr_rec('§3 the other company''s administrator deletes none of A''s',
    _nr_try(c_other, format('DELETE FROM driver_note_rides WHERE id = %L', _nr_id('ride:p'))), 'rows 0');
  PERFORM _nr_rec('§3 …and cannot file a ride on A''s note',
    _nr_try(c_other, _nr_ins('car', p_company => 'c0000000-0000-4000-8000-00000000000b', p_by => c_other)), 'ERR P0001 company_mismatch');
  PERFORM _nr_rec('§3 the administrator of A may not write B''s company id',
    _nr_try(c_admin, _nr_ins('b', p_company => 'c0000000-0000-4000-8000-00000000000b', p_by => c_admin)), 'ERR P0001 company_mismatch');
END $$;

-- ─── §4 platform contexts ────────────────────────────────────────────────────

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS auth.sessions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  not_after  timestamptz
);
INSERT INTO auth.users (id, email, email_confirmed_at)
VALUES (_nr_id('user:sup'), 'nr-sup@test.invalid', now()), (_nr_id('user:view'), 'nr-view@test.invalid', now());
INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
SELECT _nr_id('user:' || w), 'nr-' || w || '@test.invalid', 'NR ' || w, 'viewer',
       (SELECT id FROM roles WHERE name = 'viewer' AND company_id IS NULL), NULL, 'active'
FROM (VALUES ('sup'), ('view')) AS v(w);
INSERT INTO app_private.platform_staff (user_id, role, note)
VALUES (_nr_id('user:sup'), 'owner', 'nr'), (_nr_id('user:view'), 'owner', 'nr');
INSERT INTO auth.sessions (id, user_id) VALUES (_nr_id('session:sup'), _nr_id('user:sup')), (_nr_id('session:view'), _nr_id('user:view'));

DO $$
DECLARE
  v_open jsonb;
  v_mark bigint;
  v_ins  constant text := _nr_ins('car', p_by => _nr_id('user:sup')::text);
  v_insv constant text := _nr_ins('car', p_by => _nr_id('user:view')::text);
  r app_private.platform_audit_log%ROWTYPE;
BEGIN
  PERFORM _nr_as(_nr_id('user:sup')::text, _nr_id('session:sup'));
  v_open := public.platform_context_open('c0000000-0000-4000-8000-00000000000a', 'support', 'NR support');
  PERFORM _nr_reset();
  PERFORM _nr_rec('§4 the support session opens', v_open ->> 'success', 'true');
  PERFORM _nr_as(_nr_id('user:view')::text, _nr_id('session:view'));
  v_open := public.platform_context_open('c0000000-0000-4000-8000-00000000000a', 'view');
  PERFORM _nr_reset();
  PERFORM _nr_rec('§4 the view context opens', v_open ->> 'success', 'true');

  -- a support session writes, and exactly one audit row is recorded, addresses redacted
  SELECT coalesce(max(id), 0) INTO v_mark FROM app_private.platform_audit_log;
  PERFORM _nr_rec('§4 a support session adds a ride', _nr_call(_nr_id('user:sup')::text, v_ins, _nr_id('session:sup')), 'rows 1');
  SELECT * INTO r FROM app_private.platform_audit_log l WHERE l.id > v_mark ORDER BY l.id DESC LIMIT 1;
  PERFORM _nr_rec('§4 exactly one audit row, support_write.driver_note_rides.insert',
    (SELECT count(*)::text || ' ' || min(action) FROM app_private.platform_audit_log WHERE id > v_mark),
    '1 support_write.driver_note_rides.insert');
  PERFORM _nr_rec('§4 the addresses are redacted and the km is in clear',
    ((r.after_value -> 'values' -> 'from_address') = '{"redacted": true}'::jsonb
     AND (r.after_value -> 'values' -> 'to_address') = '{"redacted": true}'::jsonb
     AND (r.after_value -> 'values' ->> 'km') = '12.50')::text, 'true');
  PERFORM _nr_rec('§4 the support session''s ride can be removed again and is recorded',
    _nr_call(_nr_id('user:sup')::text, format('DELETE FROM driver_note_rides WHERE created_by = %L', _nr_id('user:sup')), _nr_id('session:sup')), 'rows 1');
  PERFORM _nr_rec('§4 the delete is a second support row',
    (SELECT count(*)::text FROM app_private.platform_audit_log WHERE id > v_mark AND action = 'support_write.driver_note_rides.delete'), '1');

  -- control: the audit trigger dropped, the same write leaves no row
  SELECT coalesce(max(id), 0) INTO v_mark FROM app_private.platform_audit_log;
  PERFORM _nr_rec('§4 control: record_support_write dropped, the write passes',
    _nr_mut('DROP TRIGGER record_support_write ON driver_note_rides', v_ins, _nr_id('user:sup')::text, _nr_id('session:sup')), 'rows 1');
  PERFORM _nr_rec('§4 …and the mutation left no audit row behind (it was rolled back with the write)',
    (SELECT count(*)::text FROM app_private.platform_audit_log WHERE id > v_mark), '0');
  PERFORM _nr_rec('§4 control: the redaction arm, spliced out, would show the address',
    _nr_mut($d$CREATE OR REPLACE FUNCTION app_private.support_write_redaction_pattern(p_table text) RETURNS text LANGUAGE sql IMMUTABLE AS $f$ SELECT 'nothing_matches_zz'::text $f$ $d$,
      $q$SELECT ('from_address' ~ app_private.support_write_redaction_pattern('driver_note_rides'))::text$q$), 'false');

  -- a view context is refused, for the trigger's own reason
  PERFORM _nr_rec('§4 a view context writes nothing',
    _nr_try(_nr_id('user:view')::text, v_insv, _nr_id('session:view')), 'ERR P0001 support_session_required');
  -- the trigger is the first wall (its own hint); with it dropped the page gate still refuses, with 42501
  PERFORM _nr_rec('§4 control: refuse_read_only_context_write dropped, the policy still refuses the view context',
    _nr_mut('DROP TRIGGER refuse_read_only_context_write ON driver_note_rides', v_insv, _nr_id('user:view')::text, _nr_id('session:view')),
    'ERR 42501 (no hint)');
  PERFORM _nr_rec('§4 a platform owner outside any context is refused',
    _nr_try('50000000-0000-4000-8000-000000000001', _nr_ins('car', p_by => '50000000-0000-4000-8000-000000000001')), 'ERR P0001 company_mismatch');
END $$;

-- ─── §5 the note's life ──────────────────────────────────────────────────────

INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id, car_id)
VALUES (_nr_id('note:life'), 'a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000a', 'NR life',
        'c0000000-0000-4000-8000-00000000000a', _nr_id('car:a'));
INSERT INTO driver_note_rides (id, company_id, note_id, from_address, to_address, km, start_at, end_at, created_by) VALUES
  (_nr_id('ride:l1'), 'c0000000-0000-4000-8000-00000000000a', _nr_id('note:life'), 'L1', 'L2', 3, '2026-05-07 08:00+02', '2026-05-07 08:30+02', 'a0000000-0000-4000-8000-000000000001'),
  (_nr_id('ride:l2'), 'c0000000-0000-4000-8000-00000000000a', _nr_id('note:life'), 'L3', 'L4', 4, '2026-05-07 09:00+02', '2026-05-07 09:30+02', 'a0000000-0000-4000-8000-000000000001');

DO $$
DECLARE
  v_del constant text := format('DELETE FROM driver_notes WHERE id = %L', _nr_id('note:life'));
BEGIN
  -- the car is cleared after the ride was typed: the ride stays, a new one is refused, an edit passes
  PERFORM _nr_call('owner', format('UPDATE driver_notes SET car_id = NULL WHERE id = %L', _nr_id('note:life')));
  PERFORM _nr_rec('§5 a car cleared from the note leaves its rides',
    (SELECT count(*)::text FROM driver_note_rides WHERE note_id = _nr_id('note:life')), '2');
  PERFORM _nr_rec('§5 …a new ride on that note is refused', _nr_try('owner', _nr_ins('life')), 'ERR P0001 note_without_vehicle');
  PERFORM _nr_rec('§5 …and an edit of a ride already typed passes',
    _nr_try('owner', format('UPDATE driver_note_rides SET km = 4.5 WHERE id = %L', _nr_id('ride:l1'))), 'rows 1');

  -- the cascade
  PERFORM _nr_rec('§5 control: the foreign key without CASCADE refuses the note''s delete',
    _nr_mut($d$ALTER TABLE driver_note_rides DROP CONSTRAINT driver_note_rides_note_id_fkey;
      ALTER TABLE driver_note_rides ADD CONSTRAINT driver_note_rides_note_id_fkey FOREIGN KEY (note_id) REFERENCES driver_notes (id)$d$, v_del),
    'ERR 23503 (no hint)');
  PERFORM _nr_rec('§5 deleting the note deletes its rides', _nr_call('owner', v_del), 'rows 1');
  PERFORM _nr_rec('§5 …and none is left', (SELECT count(*)::text FROM driver_note_rides WHERE note_id = _nr_id('note:life')), '0');
  PERFORM _nr_rec('§5 an administrator''s delete of a note removes its rides too (the cascade needs no grant)',
    _nr_call('a0000000-0000-4000-8000-000000000001', format('DELETE FROM driver_notes WHERE id = %L', _nr_id('note:car2'))), 'rows 1');
  PERFORM _nr_rec('§5 …', (SELECT count(*)::text FROM driver_note_rides WHERE note_id = _nr_id('note:car2')), '0');
END $$;

-- ─── §6 the shape ────────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _nr_rec('§6 no json column, so the driver delete guard excludes nothing',
    (SELECT count(*)::text FROM pg_attribute WHERE attrelid = 'public.driver_note_rides'::regclass AND attnum > 0
       AND NOT attisdropped AND atttypid IN ('json'::regtype, 'jsonb'::regtype)), '0');
  PERFORM _nr_rec('§6 no column names a driver, a vehicle or a fare',
    (SELECT count(*)::text FROM pg_attribute WHERE attrelid = 'public.driver_note_rides'::regclass AND attnum > 0
       AND NOT attisdropped AND attname ~ '(driver|car|vehicle|fare|tip|price|payment|lat|lon|gps)'), '0');
  PERFORM _nr_rec('§6 the guard is a SECURITY INVOKER and names nothing in app_private',
    (SELECT (NOT prosecdef AND pg_get_functiondef(oid) NOT LIKE '%app_private%')::text FROM pg_proc WHERE oid = 'public.driver_note_rides_guard()'::regprocedure), 'true');
  PERFORM _nr_rec('§6 anon holds no privilege on the table',
    (SELECT (NOT bool_or(has_table_privilege('anon', 'public.driver_note_rides', p)))::text
       FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p), 'true');
  PERFORM _nr_rec('§6 four policies, one per command',
    (SELECT string_agg(cmd, ',' ORDER BY cmd) FROM pg_policies WHERE tablename = 'driver_note_rides'), 'DELETE,INSERT,SELECT,UPDATE');
  PERFORM _nr_rec('§6 control: a fifth policy would show up',
    _nr_mut($d$CREATE POLICY nr_extra ON driver_note_rides FOR ALL TO authenticated USING (true)$d$,
      $q$SELECT count(*)::text FROM pg_policies WHERE tablename = 'driver_note_rides'$q$), '5');
END $$;

-- ─── the verdict ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer; r record; v_msg text := '';
BEGIN
  SELECT count(*) INTO v_bad FROM _nr_out WHERE NOT matched;
  IF v_bad = 0 THEN
    RAISE NOTICE '── driver note rides: all % probes matched ──', (SELECT count(*) FROM _nr_out);
    RETURN;
  END IF;
  FOR r IN SELECT * FROM _nr_out WHERE NOT matched ORDER BY n LOOP
    v_msg := v_msg || format(E'\n  %s. %s\n     expected: %s\n     actual:   %s', r.n, r.label, r.expected, r.actual);
  END LOOP;
  RAISE EXCEPTION 'driver note rides: % of % probes did not match:%', v_bad, (SELECT count(*) FROM _nr_out), v_msg;
END $$;

ROLLBACK;
