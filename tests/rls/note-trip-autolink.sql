-- ═══════════════════════════════════════════════════════════════════════════
--  A driver note carries its ride from Reidey, and the import links it on a
--  certain match (20261208100000, 20261208110000)
-- ═══════════════════════════════════════════════════════════════════════════
--
--    §1  the shape: the columns' CHECKs, the link's method/basis pairing, the
--        order time cannot be rewritten.
--    §2  the match, one note per scenario: 119 s links and 121 s does not, the
--        basis says which instant matched, two candidates are ambiguous, and a
--        cancelled, simulated, another driver's, reassigned, wrong-car,
--        wrong-plate or order-time-less trip is ignored. A pair the office
--        removed is never linked again, a note with a live link is left alone
--        and a note with no reference is skipped.
--    §3  the guard: a client cannot write link_method 'automatic_reidey'.
--    §4  the door: a kept reference reaches the note and links at apply time;
--        a malformed id, a time outside the days and an id with no time store
--        the note with five NULLs and say why; a retry says nothing.
--    §5  the import RPC: another company's import is not_found, a viewer and
--        an editor are not_authorized, an administrator links, a second call
--        finds nothing waiting; a support session links and each link leaves
--        its audit row; a view context is refused.
--    §6  the grants.
--    §7  mutation controls: each rule is switched off in a subtransaction that
--        is rolled back, and its probe must then flip, or it measured nothing.
--
--  Runs inside BEGIN ... ROLLBACK. Ids come from md5('na:' || name).

\set ON_ERROR_STOP on

BEGIN;

-- ─── GoTrue stubs (as in support-write-audit.sql) ───────────────────────────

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

-- ─── helpers ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _na_id(p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
$$ SELECT md5('na:' || p)::uuid $$;

CREATE OR REPLACE FUNCTION _na_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'SET LOCAL ROLE NONE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.session_id', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

CREATE OR REPLACE FUNCTION _na_as(p_who text, p_session uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM _na_reset();
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service_role' THEN
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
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

/* Runs p_sql as p_who: the scalar it returned, `rows N`, or `ERR <sqlstate> <hint>`.
   Nothing it writes survives when p_keep is false. */
CREATE OR REPLACE FUNCTION _na_call(p_who text, p_sql text, p_keep boolean DEFAULT true,
                                    p_session uuid DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text; v_hint text; v_state text; v_rows bigint;
BEGIN
  BEGIN
    IF p_who <> 'owner' THEN PERFORM _na_as(p_who, p_session); END IF;
    BEGIN
      EXECUTE p_sql INTO v_out;
    EXCEPTION WHEN syntax_error OR wrong_object_type THEN
      EXECUTE p_sql;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_out := 'rows ' || v_rows;
    END;
    PERFORM _na_reset();
    IF NOT p_keep THEN
      RAISE EXCEPTION USING ERRCODE = 'ZZ015', MESSAGE = coalesce(v_out, 'null');
    END IF;
    RETURN coalesce(v_out, 'null');
  EXCEPTION
    WHEN SQLSTATE 'ZZ015' THEN
      PERFORM _na_reset();
      RETURN SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
      PERFORM _na_reset();
      RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
  END;
END $$;

CREATE OR REPLACE FUNCTION _na_mutant(p_fn regprocedure, p_old text, p_new text, p_probe text,
                                      p_who text DEFAULT 'owner',
                                      p_old2 text DEFAULT NULL, p_new2 text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_def text; v_out text;
BEGIN
  v_def := replace(pg_get_functiondef(p_fn), chr(13), '');
  IF position(p_old IN v_def) = 0 THEN
    RETURN 'MUTATION CHANGED NOTHING: ' || p_old;
  END IF;
  v_def := replace(v_def, p_old, p_new);
  IF p_old2 IS NOT NULL THEN
    IF position(p_old2 IN v_def) = 0 THEN
      RETURN 'MUTATION CHANGED NOTHING: ' || p_old2;
    END IF;
    v_def := replace(v_def, p_old2, p_new2);
  END IF;
  BEGIN
    EXECUTE v_def;
    v_out := _na_call(p_who, p_probe, false);
    RAISE EXCEPTION USING ERRCODE = 'ZZ014', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ014' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

CREATE TEMP TABLE _na_out (n serial PRIMARY KEY, label text NOT NULL, actual text NOT NULL,
                           expected text NOT NULL, matched boolean NOT NULL);

CREATE OR REPLACE FUNCTION _na_rec(p_label text, p_actual text, p_expected text, p_like boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual IS NOT DISTINCT FROM p_expected END;
  INSERT INTO _na_out (label, actual, expected, matched) VALUES (p_label, coalesce(p_actual, 'NULL'), p_expected, v_ok);
  IF v_ok THEN RAISE NOTICE 'ok  %', p_label;
  ELSE RAISE WARNING 'XX  %', p_label; RAISE WARNING '      expected: %', p_expected; RAISE WARNING '      actual:   %', p_actual;
  END IF;
END $$;

-- ─── fixtures ────────────────────────────────────────────────────────────────

INSERT INTO drivers (id, company_id, name) VALUES
  (_na_id('driver:d'),  'c0000000-0000-4000-8000-00000000000a', 'NA Fahrer'),
  (_na_id('driver:d2'), 'c0000000-0000-4000-8000-00000000000a', 'NA Zweiter');

INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  (_na_id('car:c1'), 'c0000000-0000-4000-8000-00000000000a', 'B-NA 101', 'a0000000-0000-4000-8000-000000000001'),
  (_na_id('car:c2'), 'c0000000-0000-4000-8000-00000000000a', 'B-NA 202', 'a0000000-0000-4000-8000-000000000001');

INSERT INTO partner_driver_links (id, company_id, partner, external_driver_id, driver_id, status, linked_at)
VALUES (_na_id('link:d'), 'c0000000-0000-4000-8000-00000000000a', 'reidey', 'na-linked',
        _na_id('driver:d'), 'linked', now());

INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256) VALUES
  (_na_id('import:a'),   'c0000000-0000-4000-8000-00000000000a', 5, 2026, 'na-a.xlsx',   'a0000000-0000-4000-8000-000000000001', md5('na-a')||md5('na-a')),
  (_na_id('import:imp'), 'c0000000-0000-4000-8000-00000000000a', 6, 2026, 'na-imp.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-i')||md5('na-i')),
  (_na_id('import:im2'), 'c0000000-0000-4000-8000-00000000000a', 7, 2026, 'na-im2.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-j')||md5('na-j')),
  (_na_id('import:im3'), 'c0000000-0000-4000-8000-00000000000a', 8, 2026, 'na-im3.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-k')||md5('na-k'));
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256, is_simulated)
VALUES (_na_id('import:sim'), 'c0000000-0000-4000-8000-00000000000a', 9, 2026, 'na-sim.xlsx',
        'a0000000-0000-4000-8000-000000000001', md5('na-s')||md5('na-s'), true);
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256) VALUES
  (_na_id('import:im4'), 'c0000000-0000-4000-8000-00000000000a', 10, 2026, 'na-im4.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-l')||md5('na-l')),
  (_na_id('import:im5'), 'c0000000-0000-4000-8000-00000000000a', 11, 2026, 'na-im5.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-m')||md5('na-m')),
  (_na_id('import:im6'), 'c0000000-0000-4000-8000-00000000000a', 12, 2026, 'na-im6.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('na-n')||md5('na-n'));

-- Scenario i lives in its own hour, so no two scenarios can see each other.
CREATE OR REPLACE FUNCTION _na_base(p_i integer) RETURNS timestamptz LANGUAGE sql IMMUTABLE AS
$$ SELECT timestamptz '2026-05-04 06:00:00+00' + make_interval(hours => p_i) $$;

CREATE TEMP TABLE _na_trips (tag text PRIMARY KEY, id uuid NOT NULL);

CREATE OR REPLACE FUNCTION _na_trip(p_tag text, p_order timestamptz, p_car text DEFAULT 'c1',
  p_identifier text DEFAULT NULL, p_orig text DEFAULT 'd', p_assigned text DEFAULT NULL,
  p_import text DEFAULT 'a', p_canceled boolean DEFAULT false, p_with_order boolean DEFAULT true)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_start timestamptz := p_order + interval '10 minutes';
BEGIN
  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 start_at, end_at, time_zone, time_source, order_transmitted_at,
                                 original_driver_id, original_driver_name, assigned_driver_name,
                                 car_id, car_identifier, is_canceled, trip_status)
  VALUES (_na_id('trip:' || p_tag), 'c0000000-0000-4000-8000-00000000000a', _na_id('import:' || p_import),
          (v_start AT TIME ZONE 'Europe/Berlin')::date,
          (v_start AT TIME ZONE 'Europe/Berlin')::time,
          ((v_start + interval '30 minutes') AT TIME ZONE 'Europe/Berlin')::time,
          v_start, v_start + interval '30 minutes', 'Europe/Berlin', 'source_start_end',
          CASE WHEN p_with_order THEN p_order END,
          _na_id('driver:' || p_orig), 'NA ' || p_orig, 'NA ' || coalesce(p_assigned, p_orig),
          CASE WHEN p_car IS NULL THEN NULL ELSE _na_id('car:' || p_car) END, p_identifier, p_canceled,
          CASE WHEN p_canceled THEN 'cancelled' ELSE 'completed' END);
  UPDATE fahrtenbuch_trips SET assigned_driver_id = _na_id('driver:' || coalesce(p_assigned, p_orig))
   WHERE id = _na_id('trip:' || p_tag);
  INSERT INTO _na_trips VALUES (p_tag, _na_id('trip:' || p_tag));
END $$;

CREATE OR REPLACE FUNCTION _na_note(p_tag text, p_ordered timestamptz, p_requested timestamptz DEFAULT NULL,
                                    p_car text DEFAULT 'c1', p_uuid text DEFAULT 'offer-00000001') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id, car_id,
                            ride_offer_uuid, ride_ordered_at, ride_requested_at, ride_from, ride_to)
  VALUES (_na_id('note:' || p_tag), 'a0000000-0000-4000-8000-000000000001', _na_id('driver:d'),
          'NA ' || p_tag, 'c0000000-0000-4000-8000-00000000000a',
          CASE WHEN p_car IS NULL THEN NULL ELSE _na_id('car:' || p_car) END,
          CASE WHEN p_ordered IS NULL AND p_requested IS NULL THEN NULL ELSE p_uuid END,
          p_ordered, p_requested,
          CASE WHEN p_ordered IS NULL AND p_requested IS NULL THEN NULL ELSE 'Hauptstrasse 1' END,
          CASE WHEN p_ordered IS NULL AND p_requested IS NULL THEN NULL ELSE 'Bahnhof' END);
END $$;

-- s1: the vehicle fits, 119 seconds
SELECT _na_note('s1', _na_base(0));
SELECT _na_trip('s1', _na_base(0) + interval '119 seconds');
-- s2: 121 seconds
SELECT _na_note('s2', _na_base(1));
SELECT _na_trip('s2', _na_base(1) + interval '121 seconds');
-- s3: only the requested instant is near
SELECT _na_note('s3', _na_base(2), _na_base(2) + interval '600 seconds');
SELECT _na_trip('s3', _na_base(2) + interval '650 seconds');
-- s3b: both are near, the ordered one is recorded
SELECT _na_note('s3b', _na_base(3), _na_base(3) + interval '60 seconds');
SELECT _na_trip('s3b', _na_base(3) + interval '30 seconds');
-- s4: two candidates
SELECT _na_note('s4', _na_base(4));
SELECT _na_trip('s4a', _na_base(4) + interval '10 seconds');
SELECT _na_trip('s4b', _na_base(4) + interval '20 seconds');
-- s5: one decoy each
SELECT _na_note('s5a', _na_base(5));
SELECT _na_trip('s5a', _na_base(5) + interval '10 seconds', p_canceled => true);
SELECT _na_note('s5b', '2026-09-14 06:00:00+00');
SELECT _na_trip('s5b', timestamptz '2026-09-14 06:00:10+00', p_import => 'sim');
UPDATE fahrtenbuch_trips SET assigned_driver_id = _na_id('driver:d') WHERE id = _na_id('trip:s5b');
SELECT _na_note('s5c', _na_base(7));
SELECT _na_trip('s5c', _na_base(7) + interval '10 seconds', p_orig => 'd2');
SELECT _na_note('s5d', _na_base(8));
SELECT _na_trip('s5d', _na_base(8) + interval '10 seconds', p_assigned => 'd2');
SELECT _na_note('s5e', _na_base(9));
SELECT _na_trip('s5e', _na_base(9) + interval '10 seconds', 'c2');
SELECT _na_note('s5f', _na_base(10));
SELECT _na_trip('s5f', _na_base(10) + interval '10 seconds', NULL, 'B-ZZ 999');
SELECT _na_note('s5g', _na_base(11));
SELECT _na_trip('s5g', _na_base(11) + interval '10 seconds', p_with_order => false);
-- s6: a removed pair. s7: a live link. s8: no reference at all.
SELECT _na_note('s6', _na_base(12));
SELECT _na_trip('s6', _na_base(12) + interval '5 seconds');
INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by) VALUES
  (_na_id('nt:s6'), 'c0000000-0000-4000-8000-00000000000a', _na_id('note:s6'), _na_id('trip:s6'), 'a0000000-0000-4000-8000-000000000001');
UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'NA falsch' WHERE id = _na_id('nt:s6');
SELECT _na_note('s7', _na_base(13));
SELECT _na_trip('s7', _na_base(13) + interval '5 seconds');
INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by) VALUES
  (_na_id('nt:s7'), 'c0000000-0000-4000-8000-00000000000a', _na_id('note:s7'), _na_id('trip:s7'), 'a0000000-0000-4000-8000-000000000001');
SELECT _na_note('s8', NULL);
-- the door's trip, and the import RPC's three
SELECT _na_trip('door', _na_base(20) + interval '30 seconds');
SELECT _na_trip('imp1', _na_base(22) + interval '5 seconds', p_import => 'imp');
SELECT _na_note('imp1', _na_base(22));
SELECT _na_trip('imp2', _na_base(24) + interval '5 seconds', p_import => 'im2');
SELECT _na_note('imp2', _na_base(24));
SELECT _na_trip('imp3', _na_base(26) + interval '5 seconds', p_import => 'im3');
SELECT _na_note('imp3', _na_base(26));
-- the import path at the edge of the tolerance: 119 seconds is in, 121 is out
SELECT _na_trip('im4', _na_base(30) + interval '119 seconds', p_import => 'im4');
SELECT _na_note('im4', _na_base(30));
SELECT _na_trip('im5', _na_base(32) + interval '121 seconds', p_import => 'im5');
SELECT _na_note('im5', _na_base(32));
-- two notes in one import, for the failure isolation
SELECT _na_trip('fa', _na_base(34) + interval '5 seconds', p_import => 'im6');
SELECT _na_note('fa', _na_base(34));
SELECT _na_trip('fb', _na_base(36) + interval '5 seconds', p_import => 'im6');
SELECT _na_note('fb', _na_base(36));

/* One scenario's result as the owner runs it, always rolled back:
   `linked=<n> <skipped> live=<trip tag:method:basis,...>`. */
CREATE OR REPLACE FUNCTION _na_probe(p_notes text[]) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_res jsonb; v_live text; v_out text;
BEGIN
  BEGIN
    v_res := app_private.note_trip_autolink('c0000000-0000-4000-8000-00000000000a',
               (SELECT array_agg(_na_id('note:' || t)) FROM unnest(p_notes) t), NULL);
    SELECT coalesce(string_agg(coalesce(t.tag, '?') || ':' || l.link_method || ':' || coalesce(l.match_basis, '-')
                                || CASE WHEN l.created_by IS NULL THEN '' ELSE ':by' END, ',' ORDER BY t.tag), '')
      INTO v_live
      FROM driver_note_trips l LEFT JOIN _na_trips t ON t.id = l.trip_id
     WHERE l.removed_at IS NULL AND l.note_id IN (SELECT _na_id('note:' || x) FROM unnest(p_notes) x);
    v_out := 'linked=' || (v_res ->> 'linked') || ' ' || (v_res -> 'skipped')::text || ' live=' || v_live;
    RAISE EXCEPTION USING ERRCODE = 'ZZ016', MESSAGE = v_out;
  EXCEPTION
    WHEN SQLSTATE 'ZZ016' THEN v_out := SQLERRM;
    WHEN OTHERS THEN v_out := 'ERR ' || SQLSTATE;
  END;
  RETURN v_out;
END $$;

-- ─── §1 the shape ────────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _na_rec('§1 an offer id with no instant is refused',
    _na_call('owner', format($q$INSERT INTO driver_notes (driver_id, note_text, company_id, created_by, ride_offer_uuid)
      VALUES (%L, 'x', 'c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'offer-00000001')$q$, _na_id('driver:d')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 a malformed offer id is refused',
    _na_call('owner', format($q$INSERT INTO driver_notes (driver_id, note_text, company_id, created_by, ride_offer_uuid, ride_ordered_at)
      VALUES (%L, 'x', 'c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'bad id!', now())$q$, _na_id('driver:d')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 an address with no offer id is refused',
    _na_call('owner', format($q$INSERT INTO driver_notes (driver_id, note_text, company_id, created_by, ride_from)
      VALUES (%L, 'x', 'c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'Strasse')$q$, _na_id('driver:d')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 an address of 201 characters is refused',
    _na_call('owner', format($q$INSERT INTO driver_notes (driver_id, note_text, company_id, created_by, ride_offer_uuid, ride_ordered_at, ride_to)
      VALUES (%L, 'x', 'c0000000-0000-4000-8000-00000000000a', 'a0000000-0000-4000-8000-000000000001', 'offer-00000001', now(), repeat('x', 201))$q$, _na_id('driver:d')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 a manual link with a match basis is refused (the pairing)',
    _na_call('owner', format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by, match_basis)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001', 'ordered_at')$q$,
      _na_id('note:s1'), _na_id('trip:s1')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 an automatic link with no basis is refused (the pairing)',
    _na_call('owner', format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, link_method)
      VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'automatic_reidey')$q$,
      _na_id('note:s1'), _na_id('trip:s1')), false),
    'ERR 23514 (no hint)');
  PERFORM _na_rec('§1 the order time of a stored trip cannot be rewritten',
    _na_call('owner', format($q$UPDATE fahrtenbuch_trips SET order_transmitted_at = now() WHERE id = %L$q$, _na_id('trip:s1')), false),
    'ERR %', true);
END $$;

-- ─── §2 the match ────────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _na_rec('§2 119 seconds links, on the ordered instant, as the system',
    _na_probe(ARRAY['s1']), 'linked=1 {} live=s1:automatic_reidey:ordered_at');
  PERFORM _na_rec('§2 121 seconds does not link',
    _na_probe(ARRAY['s2']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 only the requested instant is near: the basis says so',
    _na_probe(ARRAY['s3']), 'linked=1 {} live=s3:automatic_reidey:requested_at');
  PERFORM _na_rec('§2 both are near: the ordered instant is recorded',
    _na_probe(ARRAY['s3b']), 'linked=1 {} live=s3b:automatic_reidey:ordered_at');
  PERFORM _na_rec('§2 two candidates are ambiguous and nothing is linked',
    _na_probe(ARRAY['s4']), 'linked=0 {"ambiguous": 1} live=');
  PERFORM _na_rec('§2 a cancelled trip is ignored', _na_probe(ARRAY['s5a']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 a simulated trip is ignored', _na_probe(ARRAY['s5b']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 another driver''s trip is ignored', _na_probe(ARRAY['s5c']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 a trip already given to another driver is ignored', _na_probe(ARRAY['s5d']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 another car''s trip is ignored', _na_probe(ARRAY['s5e']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 another plate is ignored', _na_probe(ARRAY['s5f']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 a trip close in start but with no order time is ignored', _na_probe(ARRAY['s5g']), 'linked=0 {"no_candidate": 1} live=');
  PERFORM _na_rec('§2 a removed pair is never linked again', _na_probe(ARRAY['s6']), 'linked=0 {"previously_removed": 1} live=');
  PERFORM _na_rec('§2 a note with a live link is left alone', _na_probe(ARRAY['s7']), 'linked=0 {"already_linked": 1} live=s7:manual:-:by');
  PERFORM _na_rec('§2 a note with no reference is skipped', _na_probe(ARRAY['s8']), 'linked=0 {"no_order_time": 1} live=');
  PERFORM _na_rec('§2 several notes in one call are counted together',
    _na_probe(ARRAY['s1', 's2', 's4', 's8']),
    'linked=1 {"ambiguous": 1, "no_candidate": 1, "no_order_time": 1} live=s1:automatic_reidey:ordered_at');
END $$;

-- ─── §3 the guard ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_sql text := format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by, link_method, match_basis)
    VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001', 'automatic_reidey', 'ordered_at')$q$,
    _na_id('note:s1'), _na_id('trip:s1'));
  v_upd text;
  v_grd2 constant regprocedure := 'public.driver_note_trips_guard_link_method()'::regprocedure;
BEGIN
  PERFORM _na_rec('§3 an administrator cannot write an automatic link',
    _na_call('a0000000-0000-4000-8000-000000000001', v_sql, false), 'ERR 42501 link_method_reserved');
  -- The grant below is the kit's own: production revokes service_role's write
  -- on this table, so the guard is a second wall for that role. The probe gives
  -- the grant to reach the trigger; the file is a transaction that is rolled back.
  GRANT INSERT ON public.driver_note_trips TO service_role;
  PERFORM _na_rec('§3 the service role cannot either',
    _na_call('service_role', v_sql, false), 'ERR 42501 link_method_reserved');
  PERFORM _na_rec('§3 an administrator writes a manual link as before',
    _na_call('a0000000-0000-4000-8000-000000000001',
      format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
        VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$,
        _na_id('note:s1'), _na_id('trip:s1')), false),
    'rows 1');

  -- A client may not change a link's method or basis afterwards either. The
  -- administrator holds notes edit, so the table's own update policy lets the
  -- statement through and only the guard stands in the way.
  PERFORM _na_call('owner', format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
    VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001')$q$,
    _na_id('note:s1'), _na_id('trip:s1')), true);
  v_upd := format($q$UPDATE driver_note_trips SET link_method = 'automatic_reidey', match_basis = 'ordered_at'
    WHERE note_id = %L AND trip_id = %L$q$, _na_id('note:s1'), _na_id('trip:s1'));
  PERFORM _na_rec('§3 an administrator cannot turn a manual link into an automatic one',
    _na_call('a0000000-0000-4000-8000-000000000001', v_upd, false), 'ERR 42501 link_method_reserved');
  PERFORM _na_rec('control: the UPDATE branch removed, the forged automatic link is written',
    _na_mutant(v_grd2, 'TG_OP = ''UPDATE''', 'false', v_upd, 'a0000000-0000-4000-8000-000000000001'),
    'rows 1');
  PERFORM _na_call('owner', v_upd, true);
  PERFORM _na_rec('§3 an administrator cannot turn an automatic link into a manual one',
    _na_call('a0000000-0000-4000-8000-000000000001',
      format($q$UPDATE driver_note_trips SET link_method = 'manual', match_basis = NULL
        WHERE note_id = %L AND trip_id = %L$q$, _na_id('note:s1'), _na_id('trip:s1')), false),
    'ERR 42501 link_method_reserved');
  PERFORM _na_rec('§3 removing a link (removed_at only) is still allowed',
    _na_call('a0000000-0000-4000-8000-000000000001',
      format($q$UPDATE driver_note_trips SET removed_at = now(), removed_by = 'a0000000-0000-4000-8000-000000000001', removed_reason = 'kit'
        WHERE note_id = %L AND trip_id = %L$q$, _na_id('note:s1'), _na_id('trip:s1')), false),
    'rows 1');
  PERFORM _na_call('owner', format($q$DELETE FROM driver_note_trips WHERE note_id = %L AND trip_id = %L$q$,
    _na_id('note:s1'), _na_id('trip:s1')), true);
END $$;

-- ─── §4 the door ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _na_door(p_ext text, p_uuid text, p_ord text, p_req text,
  p_from text DEFAULT NULL, p_to text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_answer jsonb; v_sub text; v_note text; v_link text; v_len text;
BEGIN
  v_answer := partner_note_submission_record(
    p_company_id => 'c0000000-0000-4000-8000-00000000000a', p_partner => 'reidey',
    p_external_submission_id => p_ext, p_external_driver_id => 'na-linked',
    p_note_type => 'general', p_note_text => 'NA ' || p_ext,
    p_start_date => DATE '2026-05-05', p_end_date => NULL,
    p_ride_offer_uuid => p_uuid, p_ride_ordered_at => p_ord, p_ride_requested_at => p_req,
    p_ride_from => p_from, p_ride_to => p_to);
  SELECT coalesce(s.ride_offer_uuid, '-'), coalesce(n.ride_offer_uuid, '-'), coalesce(length(n.ride_from)::text, '-'),
         coalesce((SELECT string_agg(coalesce(t.tag, '?') || ':' || l.link_method || ':' || coalesce(l.match_basis, '-'), ',')
                     FROM driver_note_trips l LEFT JOIN _na_trips t ON t.id = l.trip_id
                    WHERE l.note_id = n.id AND l.removed_at IS NULL), '-')
    INTO v_sub, v_note, v_len, v_link
    FROM partner_note_submissions s LEFT JOIN driver_notes n ON n.id = s.driver_note_id
   WHERE s.company_id = 'c0000000-0000-4000-8000-00000000000a' AND s.partner = 'reidey'
     AND s.external_submission_id = p_ext;
  RETURN CASE WHEN (v_answer ->> 'duplicate') = 'true' THEN 'dup' ELSE 'new' END
      || ' dropped=' || coalesce(v_answer ->> 'ride_reference_dropped', '-')
      || ' sub=' || v_sub || ' note=' || v_note || ' from=' || v_len || ' link=' || v_link;
END $$;

DO $$
DECLARE
  v_iso constant text := to_char(_na_base(20) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
BEGIN
  PERFORM _na_rec('§4 a kept reference reaches the note, and the trip already imported is linked at apply time',
    _na_door('na-d1', 'offer-door-0001', v_iso, NULL, 'Hauptstrasse 1', 'Bahnhof'),
    'new dropped=- sub=offer-door-0001 note=offer-door-0001 from=14 link=door:automatic_reidey:ordered_at');
  PERFORM _na_rec('§4 a retry says nothing more and writes nothing',
    _na_door('na-d1', 'offer-door-0001', v_iso, NULL, 'Hauptstrasse 1', 'Bahnhof'),
    'dup dropped=- sub=offer-door-0001 note=offer-door-0001 from=14 link=door:automatic_reidey:ordered_at');
  PERFORM _na_rec('§4 a malformed offer id: the note lands with five NULLs',
    _na_door('na-d2', 'bad id!', v_iso, NULL), 'new dropped=unparseable sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 an instant outside the note''s days is dropped',
    _na_door('na-d3', 'offer-door-0003', '2026-01-01T00:00:00Z', NULL), 'new dropped=outside_window sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 an offer id with no instant is incomplete',
    _na_door('na-d4', 'offer-door-0004', NULL, NULL), 'new dropped=incomplete sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 an instant with no offer id is incomplete',
    _na_door('na-d5', NULL, v_iso, NULL), 'new dropped=incomplete sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 an instant with no offset is unparseable',
    _na_door('na-d6', 'offer-door-0006', '2026-05-05T04:00:00', NULL), 'new dropped=unparseable sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 nothing at all is not a drop',
    _na_door('na-d7', NULL, NULL, NULL), 'new dropped=- sub=- note=- from=- link=-');
  PERFORM _na_rec('§4 an address over 200 characters is cut, not refused',
    _na_door('na-d8', 'offer-door-0008', v_iso, NULL, repeat('x', 300), 'y'),
    'new dropped=- sub=offer-door-0008 note=offer-door-0008 from=200 link=door:automatic_reidey:ordered_at');
END $$;

-- ─── §6 the grants ───────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _na_rec('§6 the door is service_role''s alone, in one 19-argument signature',
    (SELECT count(*)::text || ' ' || bool_and(NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                                              AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
                                              AND has_function_privilege('service_role', p.oid, 'EXECUTE'))::text
       || ' ' || max(p.pronargs)::text
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'partner_note_submission_record'),
    '1 true 19');
  PERFORM _na_rec('§6 the autolink has no API grant',
    (SELECT (has_function_privilege('anon', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE')
          OR has_function_privilege('authenticated', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE')
          OR has_function_privilege('service_role', 'app_private.note_trip_autolink(uuid, uuid[], uuid)', 'EXECUTE'))::text),
    'false');
  PERFORM _na_rec('§6 the tolerance function has no API grant',
    (SELECT (has_function_privilege('anon', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE')
          OR has_function_privilege('authenticated', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE')
          OR has_function_privilege('service_role', 'app_private.note_trip_autolink_tolerance()', 'EXECUTE'))::text),
    'false');
  PERFORM _na_rec('§6 the import function is authenticated''s alone',
    (SELECT (has_function_privilege('anon', 'public.note_trip_autolink_import(uuid)', 'EXECUTE')
          OR has_function_privilege('service_role', 'public.note_trip_autolink_import(uuid)', 'EXECUTE'))::text
         || ' ' || has_function_privilege('authenticated', 'public.note_trip_autolink_import(uuid)', 'EXECUTE')::text),
    'false true');
  PERFORM _na_rec('§6 the guard is an invoker that names no private schema',
    (SELECT (NOT p.prosecdef)::text || ' ' || (p.prosrc !~* 'app_private')::text
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'driver_note_trips_guard_link_method'),
    'true true');
END $$;

-- ─── §7 mutation controls ────────────────────────────────────────────────────

DO $$
DECLARE
  v_fn  constant regprocedure := 'app_private.note_trip_autolink(uuid, uuid[], uuid)'::regprocedure;
  v_imp constant regprocedure := 'public.note_trip_autolink_import(uuid)'::regprocedure;
  v_grd constant regprocedure := 'public.driver_note_trips_guard_link_method()'::regprocedure;
  v_tol constant regprocedure := 'app_private.note_trip_autolink_tolerance()'::regprocedure;
  v_admin  constant text := 'a0000000-0000-4000-8000-000000000001';
  v_viewer constant text := 'a0000000-0000-4000-8000-000000000003';
  v_adminb constant text := 'b0000000-0000-4000-8000-000000000001';
  v_call4  constant text := format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:im4'));
  v_call5  constant text := format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:im5'));
  v_call6  constant text := format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:im6'));
  v_call   constant text := format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:imp'));
BEGIN
  PERFORM _na_rec('control: a wider tolerance links 121 seconds',
    _na_mutant(v_tol, 'secs => 120', 'secs => 130',
               $q$SELECT _na_probe(ARRAY['s2'])$q$),
    'linked=1 {} live=s2:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: a narrower tolerance drops 119 seconds',
    _na_mutant(v_tol, 'secs => 120', 'secs => 100',
               $q$SELECT _na_probe(ARRAY['s1'])$q$),
    'linked=0 {"no_candidate": 1} live=');
  -- The import's pre-filter reads the same tolerance: 119 seconds link through
  -- it, 121 do not, and a copy of the literal in the filter alone is caught.
  PERFORM _na_rec('§7 119 seconds link through the import path',
    _na_call(v_admin, v_call4, false), '{"ok": true, "notes": 1, "failed": [], "linked": 1, "skipped": {}}');
  PERFORM _na_rec('§7 121 seconds are not even selected by the import path',
    _na_call(v_admin, v_call5, false), '{"ok": true, "notes": 0, "failed": [], "linked": 0, "skipped": {}}');
  PERFORM _na_rec('control: a narrower literal in the import''s pre-filter only, 119 seconds no longer link',
    _na_mutant(v_imp, 'c_tolerance constant interval := app_private.note_trip_autolink_tolerance()',
               'c_tolerance constant interval := interval ''60 seconds''', v_call4, v_admin),
    '{"ok": true, "notes": 0, "failed": [], "linked": 0, "skipped": {}}');
  PERFORM _na_rec('control: the shared tolerance widened, the import path links 121 seconds',
    _na_mutant(v_tol, 'secs => 120', 'secs => 130', v_call5, v_admin),
    '{"ok": true, "notes": 1, "failed": [], "linked": 1, "skipped": {}}');
  -- One note failing must not strand the next. No product wall raises for a
  -- single note here, so the kit adds a trigger that raises for note fa only.
  CREATE FUNCTION _na_force_fail() RETURNS trigger LANGUAGE plpgsql AS $f$
  BEGIN
    IF NEW.note_id = (SELECT id FROM driver_notes WHERE note_text = 'NA fa') THEN
      RAISE EXCEPTION 'kit' USING ERRCODE = 'P0001', HINT = 'kit_forced';
    END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER _na_force_fail BEFORE INSERT ON driver_note_trips
    FOR EACH ROW EXECUTE FUNCTION _na_force_fail();
  PERFORM _na_rec('§7 note fa fails, note fb in the same import still links',
    _na_call(v_admin, v_call6, false),
    format('{"ok": true, "notes": 2, "failed": [{"hint": "kit_forced", "note_id": "%s"}], "linked": 1, "skipped": {}}',
           _na_id('note:fa')));
  PERFORM _na_rec('control: no per-note subtransaction, the first failure aborts the import',
    _na_mutant(v_imp, 'EXCEPTION WHEN OTHERS THEN', 'EXCEPTION WHEN SQLSTATE ''ZZ999'' THEN', v_call6, v_admin),
    'ERR P0001 kit_forced');
  DROP TRIGGER _na_force_fail ON driver_note_trips;
  DROP FUNCTION _na_force_fail();
  PERFORM _na_rec('control: cancelled let through, the table refuses it instead',
    _na_mutant(v_fn, 'NOT t.is_canceled', 'true', $q$SELECT _na_probe(ARRAY['s5a'])$q$, 'owner',
               'AND t.trip_status = ''completed''', 'AND true'),
    'ERR P0001');
  PERFORM _na_rec('control: simulated let through, the table refuses it instead',
    _na_mutant(v_fn, 'NOT t.is_simulated', 'true', $q$SELECT _na_probe(ARRAY['s5b'])$q$),
    'ERR P0001');
  PERFORM _na_rec('control: the driver term removed, another driver''s trip links',
    _na_mutant(v_fn, 't.original_driver_id = a.driver_id', 'true', $q$SELECT _na_probe(ARRAY['s5c'])$q$),
    'linked=1 {} live=s5c:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: the reassigned term removed, the link is refused by the table instead',
    _na_mutant(v_fn, 'AND t.assigned_driver_id IS NOT DISTINCT FROM t.original_driver_id', 'AND true',
               $q$SELECT _na_probe(ARRAY['s5d'])$q$),
    'ERR P0001');
  PERFORM _na_rec('control: the car term removed, another car''s trip links',
    _na_mutant(v_fn, 'OR t.car_id = a.car_id', 'OR t.car_id IS NOT NULL', $q$SELECT _na_probe(ARRAY['s5e'])$q$),
    'linked=1 {} live=s5e:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: the plate term removed, another plate links',
    _na_mutant(v_fn, 'OR app_private.plate_key(t.car_identifier) = a.a_plate_key', 'OR true',
               $q$SELECT _na_probe(ARRAY['s5f'])$q$),
    'linked=1 {} live=s5f:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: the removed-pair term removed, a removed pair links again',
    _na_mutant(v_fn, 'AND NOT p.was_removed', '', $q$SELECT _na_probe(ARRAY['s6'])$q$),
    'linked=1 {"previously_removed": 1} live=s6:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: exactly one candidate relaxed, an ambiguous note links',
    _na_mutant(v_fn, 'p.n = 1', 'p.n >= 1', $q$SELECT _na_probe(ARRAY['s4'])$q$),
    'linked=1 {"ambiguous": 1} live=s4a:automatic_reidey:ordered_at');
  PERFORM _na_rec('control: the live-link term removed, the table refuses the second link of the pair',
    _na_mutant(v_fn, 'AND l.removed_at IS NULL) AS has_live', 'AND false) AS has_live', $q$SELECT _na_probe(ARRAY['s7'])$q$),
    'ERR 23505');
  PERFORM _na_rec('control: the guard switched off, an administrator writes an automatic link',
    _na_mutant(v_grd, 'current_user IN (''anon'', ''authenticated'', ''service_role'')', 'false',
      format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by, link_method, match_basis)
        VALUES ('c0000000-0000-4000-8000-00000000000a', %L, %L, 'a0000000-0000-4000-8000-000000000001', 'automatic_reidey', 'ordered_at')$q$,
        _na_id('note:s1'), _na_id('trip:s1')), 'a0000000-0000-4000-8000-000000000001'),
    'rows 1');
  PERFORM _na_rec('control: the company term removed, another company''s administrator gets past the gate and still links nothing of A''s',
    _na_mutant(v_imp, 'v_import_co IS DISTINCT FROM v_company', 'false', v_call, v_adminb),
    '{"ok": true, "notes": 0, "failed": [], "linked": 0, "skipped": {}}');
  PERFORM _na_rec('control: the page gate removed, a viewer links',
    _na_mutant(v_imp, 'NOT public.current_role_permits(''documents'', true)', 'false', v_call, v_viewer),
    '{"ok": true, "notes": 1, "failed": [], "linked": 1, "skipped": {}}');
END $$;

-- ─── §5 the import RPC ───────────────────────────────────────────────────────

INSERT INTO auth.users (id, email, email_confirmed_at)
SELECT _na_id('user:' || v.who), 'na-' || v.who || '@test.invalid', now()
  FROM (VALUES ('owner'), ('owner-view')) AS v(who)
ON CONFLICT (id) DO NOTHING;
INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
SELECT _na_id('user:' || v.who), 'na-' || v.who || '@test.invalid', 'NA ' || v.who, 'viewer',
       (SELECT r.id FROM roles r WHERE r.name = 'viewer' AND r.company_id IS NULL), NULL, 'active'
  FROM (VALUES ('owner'), ('owner-view')) AS v(who)
ON CONFLICT (user_id) DO NOTHING;
INSERT INTO app_private.platform_staff (user_id, role, note)
VALUES (_na_id('user:owner'), 'owner', 'na'), (_na_id('user:owner-view'), 'owner', 'na')
ON CONFLICT (user_id) DO NOTHING;
INSERT INTO auth.sessions (id, user_id)
VALUES (_na_id('session:owner'), _na_id('user:owner')), (_na_id('session:owner-view'), _na_id('user:owner-view'))
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  v_admin  constant text := 'a0000000-0000-4000-8000-000000000001';
  v_editor constant text := 'a0000000-0000-4000-8000-000000000002';
  v_viewer constant text := 'a0000000-0000-4000-8000-000000000003';
  v_adminb constant text := 'b0000000-0000-4000-8000-000000000001';
  v_call1  constant text := format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:imp'));
  v_mark   bigint;
  v_open   jsonb;
BEGIN
  PERFORM _na_rec('§5 anon may not call it', _na_call('anon', v_call1), 'ERR 42501 (no hint)');
  PERFORM _na_rec('§5 another company''s administrator gets not_found',
    _na_call(v_adminb, v_call1), '{"ok": false, "reason": "not_found"}');
  PERFORM _na_rec('§5 an import that does not exist is not_found',
    _na_call(v_admin, format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:none'))),
    '{"ok": false, "reason": "not_found"}');
  PERFORM _na_rec('§5 a viewer is not_authorized',
    _na_call(v_viewer, v_call1), '{"ok": false, "reason": "not_authorized"}');
  PERFORM _na_rec('§5 an editor, who may not edit documents, is not_authorized',
    _na_call(v_editor, v_call1), '{"ok": false, "reason": "not_authorized"}');
  PERFORM _na_rec('§5 an administrator links the waiting note',
    _na_call(v_admin, v_call1), '{"ok": true, "notes": 1, "failed": [], "linked": 1, "skipped": {}}');
  PERFORM _na_rec('§5 …as the system: no creator, the method and the basis',
    (SELECT l.link_method || ':' || coalesce(l.match_basis, '-') || ':' || (l.created_by IS NULL)::text
       FROM driver_note_trips l WHERE l.note_id = _na_id('note:imp1') AND l.removed_at IS NULL),
    'automatic_reidey:ordered_at:true');
  PERFORM _na_rec('§5 a second call finds nothing waiting',
    _na_call(v_admin, v_call1), '{"ok": true, "notes": 0, "failed": [], "linked": 0, "skipped": {}}');

  -- a support session
  v_open := (SELECT _na_call(_na_id('user:owner')::text,
    format($q$SELECT public.platform_context_open(%L, 'support', 'NA Ticket')::text$q$, 'c0000000-0000-4000-8000-00000000000a'),
    true, _na_id('session:owner')))::jsonb;
  PERFORM _na_rec('§5 the platform owner opens a support session', v_open ->> 'success', 'true');
  SELECT coalesce(max(id), 0) INTO v_mark FROM app_private.platform_audit_log;
  PERFORM _na_rec('§5 a support session links, and the import''s company is its company',
    _na_call(_na_id('user:owner')::text,
      format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:im2')), true, _na_id('session:owner')),
    '{"ok": true, "notes": 1, "failed": [], "linked": 1, "skipped": {}}');
  PERFORM _na_rec('§5 …and the link leaves exactly one support-write audit row',
    (SELECT count(*)::text FROM app_private.platform_audit_log l
      WHERE l.id > v_mark AND l.action = 'support_write.driver_note_trips.insert'), '1');
  PERFORM _na_call(_na_id('user:owner')::text, format($q$SELECT public.platform_context_close(%L)::text$q$,
    (v_open -> 'context' ->> 'id')), true, _na_id('session:owner'));

  -- a view context
  v_open := (SELECT _na_call(_na_id('user:owner-view')::text,
    format($q$SELECT public.platform_context_open(%L, 'view')::text$q$, 'c0000000-0000-4000-8000-00000000000a'),
    true, _na_id('session:owner-view')))::jsonb;
  PERFORM _na_rec('§5 a view context links nothing: the page gate refuses it',
    _na_call(_na_id('user:owner-view')::text,
      format('SELECT public.note_trip_autolink_import(%L)::text', _na_id('import:im3')), true, _na_id('session:owner-view')),
    '{"ok": false, "reason": "not_authorized"}');
END $$;

-- ─── the verdict, all at once ────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer; r record; v_msg text := '';
BEGIN
  SELECT count(*) INTO v_bad FROM _na_out WHERE NOT matched;
  IF v_bad = 0 THEN
    RAISE NOTICE '── note trip autolink: all % probes matched ──', (SELECT count(*) FROM _na_out);
    RETURN;
  END IF;
  FOR r IN SELECT * FROM _na_out WHERE NOT matched ORDER BY n LOOP
    v_msg := v_msg || format(E'\n  %s. %s\n     expected: %s\n     actual:   %s', r.n, r.label, r.expected, r.actual);
  END LOOP;
  RAISE EXCEPTION 'note trip autolink: % of % probes did not match:%', v_bad, (SELECT count(*) FROM _na_out), v_msg;
END $$;

ROLLBACK;
