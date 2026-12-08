-- ═══════════════════════════════════════════════════════════════════════════
--  The ride a driver note names (20261206160000): the door, the apply, and the
--  trips the Notes page proposes for it
-- ═══════════════════════════════════════════════════════════════════════════
--
--  The partner's app may send `ride_start_at`, the start of the ride an
--  incident happened on. The door stores it only as an instant WITH an offset
--  inside the note's days, and a value it cannot use never costs the note: it
--  is stored NULL and the answer says why. The apply copies it to driver_notes.
--  note_trip_proposals() then proposes trips; nothing links one on its own.
--
--    §1  the door: an instant with an offset is stored, Z included; no offset,
--        garbage, an impossible date, outside the days, and (with no dates) a
--        value 36 days old are stored NULL and answered as dropped, and the
--        note row is written every time; both edges of the window; an absent
--        or blank value answers no key; a retry rewrites nothing, also when
--        it carries no value at all.
--    §2  the apply: the value reaches driver_notes on arrival and on a link a
--        person confirms later.
--    §3  the grants: one door of 14 arguments for service_role alone, and the
--        read model for authenticated alone.
--    §4  the proposals: same driver and window, edges included; another
--        driver, another company, cancelled, simulated, a ride whose status
--        is not 'completed' (unknown, declined), the wrong car and the wrong
--        plate are not proposed; a trip already given to another driver
--        is returned so the screen can say why it cannot be chosen; a note
--        with no ride start, or with a live link, asks nothing; a removed link
--        is flagged, not hidden; the limit; the argument contract.
--    §5  the tenant boundary is the caller's own policies: the other company's
--        administrator gets nothing for our notes, a viewer gets what the
--        administrator gets, anon may not call it.
--    §6  mutation controls: each rule is switched off in a subtransaction that
--        is rolled back, and its probe must then flip, or it measured nothing.
--
--  Runs inside BEGIN ... ROLLBACK. Ids come from md5('nr:' || name).

\set ON_ERROR_STOP on

BEGIN;

-- ─── helpers ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _nr_id(p text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
$$ SELECT md5('nr:' || p)::uuid $$;

CREATE OR REPLACE FUNCTION _nr_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _nr_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
END $$;

/* Runs p_sql as p_who: the scalar it returned, or `ERR <sqlstate> <hint>`. */
CREATE OR REPLACE FUNCTION _nr_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text; v_hint text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _nr_as(p_who); END IF;
  EXECUTE p_sql INTO v_out;
  PERFORM _nr_reset();
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  PERFORM _nr_reset();
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

/* A mutation: one fragment of one function's definition replaced, the probe
   run, everything undone. A fragment that is not in the definition is itself
   a failure, so a renamed line cannot turn a control into a no-op. */
CREATE OR REPLACE FUNCTION _nr_mutant(p_fn regprocedure, p_old text, p_new text, p_probe text,
                                      p_who text DEFAULT 'owner') RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_def text; v_out text;
BEGIN
  v_def := replace(pg_get_functiondef(p_fn), chr(13), '');
  IF position(p_old IN v_def) = 0 THEN
    RETURN 'MUTATION CHANGED NOTHING: ' || p_old;
  END IF;
  BEGIN
    EXECUTE replace(v_def, p_old, p_new);
    v_out := _nr_call(p_who, p_probe);
    RAISE EXCEPTION USING ERRCODE = 'ZZ014', MESSAGE = v_out;
  EXCEPTION WHEN SQLSTATE 'ZZ014' THEN
    v_out := SQLERRM;
  END;
  RESET ROLE;
  RETURN v_out;
END $$;

CREATE TEMP TABLE _nr_out (n serial PRIMARY KEY, label text NOT NULL, actual text NOT NULL,
                           expected text NOT NULL, matched boolean NOT NULL);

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

CREATE OR REPLACE FUNCTION _nr_utc(p timestamptz) RETURNS text LANGUAGE sql IMMUTABLE AS
$$ SELECT coalesce(to_char(p AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'null') $$;

-- ─── fixtures ────────────────────────────────────────────────────────────────

INSERT INTO drivers (id, company_id, name) VALUES
  (_nr_id('driver:d'),  'c0000000-0000-4000-8000-00000000000a', 'NR Fahrer'),
  (_nr_id('driver:d2'), 'c0000000-0000-4000-8000-00000000000a', 'NR Zweiter');

-- `kennzeichen` is globally unique; these plates belong to this file alone.
INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  (_nr_id('car:c1'), 'c0000000-0000-4000-8000-00000000000a', 'B-NR 101', 'a0000000-0000-4000-8000-000000000001'),
  (_nr_id('car:c2'), 'c0000000-0000-4000-8000-00000000000a', 'B-NR 202', 'a0000000-0000-4000-8000-000000000001');

-- One confirmed link for the door's arrival path, and none for `nr-wait-drv`,
-- whose note waits until §2 confirms a proposal by hand, onto the second
-- driver: a driver of ours holds at most one link per partner.
INSERT INTO partner_driver_links (id, company_id, partner, external_driver_id, driver_id, status, linked_at)
VALUES (_nr_id('link:linked'), 'c0000000-0000-4000-8000-00000000000a', 'reidey', 'nr-linked',
        _nr_id('driver:d'), 'linked', now());

/* One door call with the given ride start, as the edge function makes it, and
   what came of it: the dropped reason (or -), the submission's stored value
   and the driver note's. Two statements, so the read sees the write. */
CREATE OR REPLACE FUNCTION _nr_ride(p_ext text, p_ride text, p_start date DEFAULT DATE '2026-11-03',
                                    p_end date DEFAULT NULL, p_driver_ext text DEFAULT 'nr-linked')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_answer jsonb; v_sub timestamptz; v_note timestamptz; v_ok text;
BEGIN
  v_answer := partner_note_submission_record(
    p_company_id => 'c0000000-0000-4000-8000-00000000000a', p_partner => 'reidey',
    p_external_submission_id => p_ext, p_external_driver_id => p_driver_ext,
    p_note_type => 'general', p_note_text => 'NR ' || p_ext,
    p_start_date => p_start, p_end_date => p_end, p_ride_start_at => p_ride);
  SELECT s.ride_start_at, n.ride_start_at INTO v_sub, v_note
    FROM partner_note_submissions s LEFT JOIN driver_notes n ON n.id = s.driver_note_id
   WHERE s.company_id = 'c0000000-0000-4000-8000-00000000000a' AND s.partner = 'reidey'
     AND s.external_submission_id = p_ext;
  v_ok := CASE WHEN (v_answer ->> 'duplicate') = 'true' THEN 'dup' ELSE 'new' END;
  RETURN v_ok || ' dropped=' || coalesce(v_answer ->> 'ride_start_at_dropped', '-')
      || ' sub=' || _nr_utc(v_sub) || ' note=' || _nr_utc(v_note);
END $$;

-- Proposal fixtures. The ride: Monday 04.05.2026, 08:00 in Berlin (CEST), so
-- 06:00Z. Every trip of `d` lies on that morning at a known distance in
-- minutes; the window is 90 minutes either side.
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256) VALUES
  (_nr_id('import:a'), 'c0000000-0000-4000-8000-00000000000a', 5, 2026, 'nr-a.xlsx', 'a0000000-0000-4000-8000-000000000001', md5('nr-a')||md5('nr-a')),
  (_nr_id('import:b'), 'c0000000-0000-4000-8000-00000000000b', 5, 2026, 'nr-b.xlsx', 'b0000000-0000-4000-8000-000000000001', md5('nr-b')||md5('nr-b'));
-- The trip's marker is derived from its import, and the kit's owner is not an
-- API role, so the simulated-import wall stands aside here.
INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by, file_sha256, is_simulated)
VALUES (_nr_id('import:sim'), 'c0000000-0000-4000-8000-00000000000a', 9, 2026, 'nr-sim.xlsx',
        'a0000000-0000-4000-8000-000000000001', md5('nr-sim')||md5('nr-sim'), true);

CREATE TEMP TABLE _nr_trips (tag text PRIMARY KEY, id uuid NOT NULL);

CREATE OR REPLACE FUNCTION _nr_trip(p_tag text, p_minutes integer, p_car text DEFAULT 'c1',
  p_identifier text DEFAULT NULL, p_orig text DEFAULT 'd', p_company uuid DEFAULT 'c0000000-0000-4000-8000-00000000000a',
  p_import text DEFAULT 'a', p_canceled boolean DEFAULT false, p_base timestamptz DEFAULT '2026-05-04 06:00:00+00',
  p_status text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_start timestamptz := p_base + make_interval(mins => p_minutes);
BEGIN
  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 start_at, end_at, time_zone, time_source,
                                 original_driver_id, original_driver_name, assigned_driver_name,
                                 car_id, car_identifier, is_canceled, trip_status)
  VALUES (_nr_id('trip:' || p_tag), p_company, _nr_id('import:' || p_import),
          (v_start AT TIME ZONE 'Europe/Berlin')::date,
          (v_start AT TIME ZONE 'Europe/Berlin')::time,
          ((v_start + interval '30 minutes') AT TIME ZONE 'Europe/Berlin')::time,
          v_start, v_start + interval '30 minutes', 'Europe/Berlin', 'source_start_end',
          _nr_id('driver:' || p_orig), 'NR ' || p_orig, 'NR ' || p_orig,
          CASE WHEN p_car IS NULL THEN NULL ELSE _nr_id('car:' || p_car) END, p_identifier, p_canceled,
          coalesce(p_status, CASE WHEN p_canceled THEN 'cancelled' ELSE 'completed' END));
  UPDATE fahrtenbuch_trips SET assigned_driver_id = _nr_id('driver:' || p_orig) WHERE id = _nr_id('trip:' || p_tag);
  INSERT INTO _nr_trips VALUES (p_tag, _nr_id('trip:' || p_tag));
END $$;

SELECT _nr_trip('same',       10);
SELECT _nr_trip('re',        -20);
SELECT _nr_trip('noplate',    30, NULL);
SELECT _nr_trip('edge',       90, NULL, 'b nr-101');
SELECT _nr_trip('out',        91);
SELECT _nr_trip('early',     -91);
SELECT _nr_trip('otherdrv',    5, 'c1', NULL, 'd2');
SELECT _nr_trip('can',         3, 'c1', NULL, 'd', p_canceled => true);
-- A row the importer could not read as a ride (a file with no status column)
-- and a declined order: neither is cancelled, neither is a completed ride.
SELECT _nr_trip('unk',         7, 'c1', p_status => 'unknown');
SELECT _nr_trip('dec',         8, 'c1', p_status => 'declined');
SELECT _nr_trip('wrongcar',    2, 'c2');
SELECT _nr_trip('wrongplate',  4, NULL, 'B-ZZ 999');
SELECT _nr_trip('b',           1, NULL, NULL, 'd', 'c0000000-0000-4000-8000-00000000000b', 'b');
-- In September, a week of its own: real and simulated rides of one driver may
-- not share a week (fahrtenbuch_trips_refuse_double_count).
SELECT _nr_trip('sim',         5, NULL, NULL, 'd', p_import => 'sim', p_base => '2026-09-14 06:00:00+00');
-- `re` was planned onto the second driver: protectableTripProblem's case.
UPDATE fahrtenbuch_trips SET assigned_driver_id = _nr_id('driver:d2') WHERE id = _nr_id('trip:re');

CREATE OR REPLACE FUNCTION _nr_note(p_tag text, p_car text DEFAULT 'c1',
  p_ride timestamptz DEFAULT '2026-05-04 06:00:00+00') RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id, car_id, ride_start_at)
  VALUES (_nr_id('note:' || p_tag), 'a0000000-0000-4000-8000-000000000001', _nr_id('driver:d'),
          'NR ' || p_tag, 'c0000000-0000-4000-8000-00000000000a',
          CASE WHEN p_car IS NULL THEN NULL ELSE _nr_id('car:' || p_car) END, p_ride);
END $$;

SELECT _nr_note('n1');
SELECT _nr_note('nocar', NULL);
SELECT _nr_note('noride', 'c1', NULL);
SELECT _nr_note('linked');
SELECT _nr_note('removed');
SELECT _nr_note('sim', NULL, '2026-09-14 06:00:00+00');

INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by) VALUES
  (_nr_id('nt:linked'),  'c0000000-0000-4000-8000-00000000000a', _nr_id('note:linked'),  _nr_id('trip:same'), 'a0000000-0000-4000-8000-000000000001'),
  (_nr_id('nt:removed'), 'c0000000-0000-4000-8000-00000000000a', _nr_id('note:removed'), _nr_id('trip:same'), 'a0000000-0000-4000-8000-000000000001');
UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'NR falsch zugeordnet' WHERE id = _nr_id('nt:removed');

/* The proposals for some notes, as `tag:vehicle_match` in rank order, with a
   `*` on a trip a removed link once named. Run as p_who; the ids are turned
   into tags afterwards, as the owner, because the principals cannot read the
   temp table. */
CREATE OR REPLACE FUNCTION _nr_prop_sql(p_notes text[], p_window integer DEFAULT 90, p_limit integer DEFAULT 10)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT format($q$SELECT string_agg(note_id::text || '>' || trip_id::text || ':' || vehicle_match
                    || CASE WHEN previously_removed THEN '*' ELSE '' END, ',' ORDER BY note_id, proposal_rank)
                    FROM note_trip_proposals(%L::uuid[], %s, %s)$q$,
                (SELECT array_agg(_nr_id('note:' || t)) FROM unnest(p_notes) t)::text, p_window, p_limit)
$$;

CREATE OR REPLACE FUNCTION _nr_tags(p text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE r record; v text := p;
BEGIN
  FOR r IN SELECT tag, id FROM _nr_trips LOOP
    v := replace(v, r.id::text, r.tag);
  END LOOP;
  -- one note per call in every probe but one, so the note id is noise there
  v := regexp_replace(v, '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}>', '', 'g');
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION _nr_prop(p_who text, p_notes text[], p_window integer DEFAULT 90, p_limit integer DEFAULT 10)
RETURNS text LANGUAGE sql AS $$ SELECT _nr_tags(_nr_call(p_who, _nr_prop_sql(p_notes, p_window, p_limit))) $$;

-- ─── §1 the door ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_old36 constant text := to_char((now() - interval '36 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
  v_old34 constant text := to_char((now() - interval '34 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
BEGIN
  PERFORM _nr_rec('§1 an instant with an offset inside the note''s days is stored',
    _nr_ride('nr-1', '2026-11-03T08:15:00+01:00'),
    'new dropped=- sub=2026-11-03T07:15:00Z note=2026-11-03T07:15:00Z');
  PERFORM _nr_rec('§1 Z is an offset',
    _nr_ride('nr-2', '2026-11-03T07:15:00Z'),
    'new dropped=- sub=2026-11-03T07:15:00Z note=2026-11-03T07:15:00Z');
  PERFORM _nr_rec('§1 an offset without a colon, and seconds with a fraction',
    _nr_ride('nr-3', '2026-11-03 08:15:30.5+0100'),
    'new dropped=- sub=2026-11-03T07:15:30Z note=2026-11-03T07:15:30Z');
  PERFORM _nr_rec('§1 no offset: the note lands, the value does not',
    _nr_ride('nr-4', '2026-11-03T08:15:00'),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('§1 garbage: the note lands, the value does not',
    _nr_ride('nr-5', 'gestern früh'),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('§1 a date that does not exist passes the pattern and fails the cast',
    _nr_ride('nr-6', '2026-02-30T08:15:00+01:00'),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('§1 a thirteenth month passes the pattern and fails the cast',
    _nr_ride('nr-19', '2026-13-03T09:00:00+01:00'),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('§1 two days after the note''s day is outside',
    _nr_ride('nr-7', '2026-11-06T12:00:00+01:00'),
    'new dropped=outside_window sub=null note=null');
  PERFORM _nr_rec('§1 the lower edge, Berlin midnight of the day before, is inside',
    _nr_ride('nr-8', '2026-11-02T00:00:00+01:00'),
    'new dropped=- sub=2026-11-01T23:00:00Z note=2026-11-01T23:00:00Z');
  PERFORM _nr_rec('§1 one second before it is outside',
    _nr_ride('nr-9', '2026-11-01T23:59:59+01:00'),
    'new dropped=outside_window sub=null note=null');
  PERFORM _nr_rec('§1 the last second of the day after is inside',
    _nr_ride('nr-10', '2026-11-04T23:59:59+01:00'),
    'new dropped=- sub=2026-11-04T22:59:59Z note=2026-11-04T22:59:59Z');
  PERFORM _nr_rec('§1 Berlin midnight two days after is outside (the upper end is exclusive)',
    _nr_ride('nr-11', '2026-11-05T00:00:00+01:00'),
    'new dropped=outside_window sub=null note=null');
  PERFORM _nr_rec('§1 with an end date the window runs to the day after the end',
    _nr_ride('nr-12', '2026-11-05T12:00:00+01:00', DATE '2026-11-03', DATE '2026-11-04'),
    'new dropped=- sub=2026-11-05T11:00:00Z note=2026-11-05T11:00:00Z');
  PERFORM _nr_rec('§1 no dates: 34 days ago is inside',
    _nr_ride('nr-13', v_old34, NULL, NULL),
    format('new dropped=- sub=%1$s note=%1$s', v_old34));
  PERFORM _nr_rec('§1 no dates: 36 days ago is outside',
    _nr_ride('nr-14', v_old36, NULL, NULL),
    'new dropped=outside_window sub=null note=null');
  PERFORM _nr_rec('§1 no dates: a day and a minute ahead is outside',
    _nr_ride('nr-15', to_char((now() + interval '1 day 1 minute') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), NULL, NULL),
    'new dropped=outside_window sub=null note=null');
  PERFORM _nr_rec('§1 absent: no key in the answer',
    _nr_ride('nr-16', NULL),
    'new dropped=- sub=null note=null');
  PERFORM _nr_rec('§1 blank is absent, not unparseable',
    _nr_ride('nr-17', '   '),
    'new dropped=- sub=null note=null');
  PERFORM _nr_rec('§1 longer than forty characters is unparseable',
    _nr_ride('nr-18', repeat('9', 41)),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('§1 a retry with another value rewrites nothing and drops nothing',
    _nr_ride('nr-1', 'Unsinn'),
    'dup dropped=- sub=2026-11-03T07:15:00Z note=2026-11-03T07:15:00Z');
  PERFORM _nr_rec('§1 a retry with no value at all keeps the stored one and says nothing',
    _nr_ride('nr-2', NULL),
    'dup dropped=- sub=2026-11-03T07:15:00Z note=2026-11-03T07:15:00Z');
  PERFORM _nr_rec('§1 a retry of a dropped one stays dropped and says nothing',
    _nr_ride('nr-4', '2026-11-03T08:15:00+01:00'),
    'dup dropped=- sub=null note=null');
  PERFORM _nr_rec('§1 every one of those notes reached driver_notes',
    (SELECT count(*)::text FROM partner_note_submissions s JOIN driver_notes n ON n.id = s.driver_note_id
      WHERE s.company_id = 'c0000000-0000-4000-8000-00000000000a' AND s.external_submission_id LIKE 'nr-%'),
    '19');
END $$;

-- ─── §2 the apply, on arrival and on a link confirmed later ──────────────────

DO $$
BEGIN
  PERFORM _nr_rec('§2 a note from a driver nobody linked waits with its value',
    _nr_ride('nr-wait', '2026-11-03T09:00:00+01:00', DATE '2026-11-03', NULL, 'nr-wait-drv'),
    'new dropped=- sub=2026-11-03T08:00:00Z note=null');
  INSERT INTO partner_driver_links (id, company_id, partner, external_driver_id, proposed_name)
  VALUES (_nr_id('link:wait'), 'c0000000-0000-4000-8000-00000000000a', 'reidey', 'nr-wait-drv', 'NR Zweiter');
  PERFORM _nr_rec('§2 an administrator confirms the link by hand',
    _nr_call('a0000000-0000-4000-8000-000000000001',
      format($q$SELECT (partner_driver_link_confirm(%L, %L) ->> 'ok')$q$, _nr_id('link:wait'), _nr_id('driver:d2'))),
    'true');
  PERFORM _nr_rec('§2 the waiting note is applied and carries the ride start',
    (SELECT _nr_utc(n.ride_start_at) FROM partner_note_submissions s JOIN driver_notes n ON n.id = s.driver_note_id
      WHERE s.external_submission_id = 'nr-wait'),
    '2026-11-03T08:00:00Z');
  PERFORM _nr_rec('§2 the driver note names the confirmed driver',
    (SELECT (n.driver_id = _nr_id('driver:d2'))::text FROM partner_note_submissions s JOIN driver_notes n ON n.id = s.driver_note_id
      WHERE s.external_submission_id = 'nr-wait'),
    'true');
END $$;

-- ─── §3 the grants ───────────────────────────────────────────────────────────

DO $$
DECLARE
  v_door constant text := 'public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text)';
  v_prop constant text := 'public.note_trip_proposals(uuid[], integer, integer)';
BEGIN
  PERFORM _nr_rec('§3 the 13-argument door is gone',
    (to_regprocedure('public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text)') IS NULL)::text, 'true');
  PERFORM _nr_rec('§3 the door: anon may not call it', has_function_privilege('anon', v_door, 'EXECUTE')::text, 'false');
  PERFORM _nr_rec('§3 the door: authenticated may not call it', has_function_privilege('authenticated', v_door, 'EXECUTE')::text, 'false');
  PERFORM _nr_rec('§3 the door: service_role may', has_function_privilege('service_role', v_door, 'EXECUTE')::text, 'true');
  PERFORM _nr_rec('§3 the proposals: anon may not call them', has_function_privilege('anon', v_prop, 'EXECUTE')::text, 'false');
  PERFORM _nr_rec('§3 the proposals: authenticated may', has_function_privilege('authenticated', v_prop, 'EXECUTE')::text, 'true');
  PERFORM _nr_rec('§3 the proposals: service_role may not (it has no caller to answer for)',
    has_function_privilege('service_role', v_prop, 'EXECUTE')::text, 'false');
  PERFORM _nr_rec('§3 the proposals are SECURITY INVOKER',
    (SELECT (NOT p.prosecdef)::text FROM pg_proc p WHERE p.oid = to_regprocedure(v_prop)), 'true');
  PERFORM _nr_rec('§3 anon calling the proposals is refused',
    _nr_call('anon', $q$SELECT count(*)::text FROM note_trip_proposals('{}'::uuid[])$q$), 'ERR 42501 (no hint)');
END $$;

-- ─── §4 the proposals ────────────────────────────────────────────────────────

DO $$
DECLARE
  v_ids text;
BEGIN
  PERFORM _nr_rec('§4 same driver, same car, both edges of the window, ranked by distance; '
                  'a trip planned onto another driver is returned for the screen to explain',
    _nr_prop('owner', ARRAY['n1']), 'same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('§4 a note with no car checks no vehicle, and says so',
    _nr_prop('owner', ARRAY['nocar']),
    'wrongcar:unchecked,wrongplate:unchecked,same:unchecked,re:unchecked,noplate:unchecked,edge:unchecked');
  PERFORM _nr_rec('§4 a note with no ride start asks nothing', _nr_prop('owner', ARRAY['noride']), 'null');
  PERFORM _nr_rec('§4 a note with a live link asks nothing', _nr_prop('owner', ARRAY['linked']), 'null');
  PERFORM _nr_rec('§4 a removed link is flagged, not hidden',
    _nr_prop('owner', ARRAY['removed']), 'same:same_car*,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('§4 a simulated trip is never proposed', _nr_prop('owner', ARRAY['sim']), 'null');
  PERFORM _nr_rec('§4 only a completed ride is proposed: an unknown status and a declined order are not',
    (SELECT count(*)::text FROM note_trip_proposals(ARRAY[_nr_id('note:n1'), _nr_id('note:nocar')]) p
      WHERE p.trip_id IN (_nr_id('trip:unk'), _nr_id('trip:dec'))), '0');
  PERFORM _nr_rec('§4 the limit keeps the nearest', _nr_prop('owner', ARRAY['n1'], 90, 1), 'same:same_car');
  PERFORM _nr_rec('§4 a narrower window keeps the nearer ones', _nr_prop('owner', ARRAY['n1'], 20), 'same:same_car,re:same_car');
  PERFORM _nr_rec('§4 two notes in one call, each with its own list',
    (SELECT count(*)::text FROM note_trip_proposals(ARRAY[_nr_id('note:n1'), _nr_id('note:nocar'), _nr_id('note:noride')])), '10');
  PERFORM _nr_rec('§4 the columns protectableTripProblem reads come back',
    (SELECT format('%s %s %s %s', p.is_canceled, p.is_simulated, p.original_driver_id = _nr_id('driver:d'), p.assigned_driver_id = _nr_id('driver:d2'))
       FROM note_trip_proposals(ARRAY[_nr_id('note:n1')]) p WHERE p.trip_id = _nr_id('trip:re')),
    'f f t t');
  PERFORM _nr_rec('§4 the distance is in seconds', (SELECT string_agg(p.distance_seconds::text, ',' ORDER BY p.proposal_rank)
       FROM note_trip_proposals(ARRAY[_nr_id('note:n1')]) p), '600,1200,1800,5400');

  SELECT string_agg(gen_random_uuid()::text, ',') INTO v_ids FROM generate_series(1, 101);
  PERFORM _nr_rec('§4 more than a hundred notes is refused',
    _nr_call('owner', format($q$SELECT count(*)::text FROM note_trip_proposals('{%s}'::uuid[])$q$, v_ids)), 'ERR 22023 invalid_note_ids');
  SELECT string_agg(gen_random_uuid()::text, ',') INTO v_ids FROM generate_series(1, 100);
  PERFORM _nr_rec('§4 a hundred is not',
    _nr_call('owner', format($q$SELECT count(*)::text FROM note_trip_proposals('{%s}'::uuid[])$q$, v_ids)), '0');
  PERFORM _nr_rec('§4 a NULL list is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals(NULL)$q$), 'ERR 22023 invalid_note_ids');
  PERFORM _nr_rec('§4 a NULL inside the list is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals(ARRAY[NULL::uuid])$q$), 'ERR 22023 invalid_note_ids');
  PERFORM _nr_rec('§4 a window of 0 minutes is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals('{}'::uuid[], 0)$q$), 'ERR 22023 invalid_window');
  PERFORM _nr_rec('§4 a window over a day is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals('{}'::uuid[], 1441)$q$), 'ERR 22023 invalid_window');
  PERFORM _nr_rec('§4 a limit of 0 is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals('{}'::uuid[], 90, 0)$q$), 'ERR 22023 invalid_limit');
  PERFORM _nr_rec('§4 a limit over 50 is refused',
    _nr_call('owner', $q$SELECT count(*)::text FROM note_trip_proposals('{}'::uuid[], 90, 51)$q$), 'ERR 22023 invalid_limit');
  PERFORM _nr_rec('§4 nothing was written: still exactly the two fixture links',
    (SELECT count(*)::text FROM driver_note_trips WHERE note_id IN (SELECT _nr_id('note:' || t) FROM unnest(ARRAY['n1','nocar','noride','linked','removed','sim']) t)), '2');
END $$;

-- ─── §5 the tenant boundary is the caller's own policies ─────────────────────

DO $$
BEGIN
  PERFORM _nr_rec('§5 the company''s administrator gets the proposals',
    _nr_prop('a0000000-0000-4000-8000-000000000001', ARRAY['n1']), 'same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('§5 a viewer of the company reads what the administrator reads',
    _nr_prop('a0000000-0000-4000-8000-000000000003', ARRAY['n1']), 'same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('§5 the other company''s administrator gets nothing for our notes',
    _nr_prop('b0000000-0000-4000-8000-000000000001', ARRAY['n1', 'nocar']), 'null');
END $$;

-- ─── §6 mutation controls ────────────────────────────────────────────────────

DO $$
DECLARE
  v_door  constant regprocedure := 'public.partner_note_submission_record(uuid, text, text, text, text, text, date, date, boolean, text, text, jsonb, text, text, text, text, text, text, text)'::regprocedure;
  v_apply constant regprocedure := 'app_private.partner_note_apply(uuid)'::regprocedure;
  v_prop  constant regprocedure := 'public.note_trip_proposals(uuid[], integer, integer)'::regprocedure;
  v_old36 constant text := to_char((now() - interval '36 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
BEGIN
  -- the door
  PERFORM _nr_rec('control: the no-dates window widened, 36 days ago is stored',
    _nr_mutant(v_door, 'interval ''35 days''', 'interval ''3650 days''',
      format($q$SELECT _nr_ride('nr-m1', %L, NULL, NULL)$q$, v_old36)),
    'new dropped=- sub=%', true);
  PERFORM _nr_rec('control: the dated window widened, the second before the lower edge is stored',
    _nr_mutant(v_door, '(coalesce(p_start_date, p_end_date) - 1)', '(coalesce(p_start_date, p_end_date) - 3)',
      $q$SELECT _nr_ride('nr-m2', '2026-11-01T23:59:59+01:00')$q$),
    'new dropped=- sub=2026-11-01T22:59:59Z note=2026-11-01T22:59:59Z');
  PERFORM _nr_rec('control: the upper end made inclusive, Berlin midnight two days after is stored',
    _nr_mutant(v_door, 'v_ride_start >= v_ride_until', 'v_ride_start > v_ride_until',
      $q$SELECT _nr_ride('nr-m3', '2026-11-05T00:00:00+01:00')$q$),
    'new dropped=- sub=2026-11-04T23:00:00Z note=2026-11-04T23:00:00Z');
  PERFORM _nr_rec('control: the offset made optional, a bare wall time is stored',
    _nr_mutant(v_door, '(Z|[+-]\d{2}(:?\d{2})?)$', '(Z|[+-]\d{2}(:?\d{2})?)?$',
      $q$SELECT _nr_ride('nr-m4', '2026-11-03T08:15:00')$q$),
    'new dropped=- sub=%', true);
  PERFORM _nr_rec('control: the door stores the value it dropped, the column is no longer NULL',
    _nr_mutant(v_door, '        v_ride_start   := NULL;', '        NULL;',
      $q$SELECT _nr_ride('nr-m5', '2026-11-06T12:00:00+01:00')$q$),
    'new dropped=outside_window sub=2026-11-06T11:00:00Z note=2026-11-06T11:00:00Z');
  PERFORM _nr_rec('control: the cast''s catch narrowed, a thirteenth month fails the whole note',
    _nr_mutant(v_door, 'EXCEPTION WHEN data_exception THEN', 'EXCEPTION WHEN division_by_zero THEN',
      $q$SELECT _nr_ride('nr-m7', '2026-13-03T09:00:00+01:00')$q$),
    'ERR 22%', true);
  -- The pattern caps a value at 32 characters, so the length guard refuses on
  -- its own only where the pattern does not. With the pattern switched off, a
  -- 42-character instant the cast reads (a fraction of sixteen digits) must
  -- still be refused by the length alone; the second line switches both off
  -- and shows that value really is castable and inside the note's days, so the
  -- first line flips exactly when the length guard goes.
  PERFORM _nr_rec('control: the pattern switched off, the length guard alone refuses a castable 42-character value',
    _nr_mutant(v_door, 'OR v_ride_text !~ ', 'OR false AND v_ride_text !~ ',
      $q$SELECT _nr_ride('nr-m8', '2026-11-03 08:15:00.0000000000000000+01:00')$q$),
    'new dropped=unparseable sub=null note=null');
  PERFORM _nr_rec('control: the pattern and the length guard both switched off, that value is stored',
    _nr_mutant(v_door, 'OR v_ride_text !~ ', 'AND false AND v_ride_text !~ ',
      $q$SELECT _nr_ride('nr-m9', '2026-11-03 08:15:00.0000000000000000+01:00')$q$),
    'new dropped=- sub=2026-11-03T07:15:00Z note=2026-11-03T07:15:00Z');
  PERFORM _nr_rec('control: a retry that rewrites the column, a retry with no value erases the stored one',
    _nr_mutant(v_door,
      E'    RETURN jsonb_build_object(\n      ''ok'', true, ''duplicate'', true,',
      E'    UPDATE public.partner_note_submissions SET ride_start_at = v_ride_start WHERE id = v_row.id;\n'
        || E'    RETURN jsonb_build_object(\n      ''ok'', true, ''duplicate'', true,',
      $q$SELECT _nr_ride('nr-2', NULL)$q$),
    'dup dropped=- sub=null note=2026-11-03T07:15:00Z');
  -- the apply
  PERFORM _nr_rec('control: the apply skips the copy, the driver note has no ride start',
    _nr_mutant(v_apply, 'v_car, v_row.ride_start_at,', 'v_car, NULL,',
      $q$SELECT _nr_ride('nr-m6', '2026-11-03T08:15:00+01:00')$q$),
    'new dropped=- sub=2026-11-03T07:15:00Z note=null');
  -- the proposals
  PERFORM _nr_rec('control: the company term removed, the owner sees the other company''s trip',
    _nr_tags(_nr_mutant(v_prop, 't.company_id = a.a_company_id', 'true', _nr_prop_sql(ARRAY['n1']))),
    'b:unchecked,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the company term removed, the other company''s administrator still gets nothing (the policies hold)',
    _nr_tags(_nr_mutant(v_prop, 't.company_id = a.a_company_id', 'true', _nr_prop_sql(ARRAY['n1']), 'b0000000-0000-4000-8000-000000000001')),
    'null');
  PERFORM _nr_rec('control: the driver term removed, another driver''s trip is proposed',
    _nr_tags(_nr_mutant(v_prop, 't.original_driver_id = a.a_driver_id', 'true', _nr_prop_sql(ARRAY['n1']))),
    'otherdrv:same_car,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the window''s upper edge made strict, the trip at exactly 90 minutes goes',
    _nr_tags(_nr_mutant(v_prop, 't.start_at <= a.a_ride_start', 't.start_at < a.a_ride_start', _nr_prop_sql(ARRAY['n1']))),
    'same:same_car,re:same_car,noplate:unchecked');
  PERFORM _nr_rec('control: the window''s lower bound dropped, the trip 91 minutes early comes in',
    _nr_tags(_nr_mutant(v_prop, 't.start_at >= a.a_ride_start - make_interval(mins => p_window_minutes)', 'true', _nr_prop_sql(ARRAY['n1']))),
    'same:same_car,re:same_car,noplate:unchecked,edge:same_plate,early:same_car');
  -- The CHECK ties trip_status 'cancelled' to is_canceled, so each of the two
  -- terms alone keeps a cancelled ride out: the cancelled control drops the
  -- flag and widens the status to 'cancelled' in one replacement, and the
  -- status control drops the status term alone.
  PERFORM _nr_rec('control: cancelled let through',
    _nr_tags(_nr_mutant(v_prop, E'AND NOT t.is_canceled\n           AND t.trip_status = ''completed''',
      'AND t.trip_status IN (''completed'', ''cancelled'')', _nr_prop_sql(ARRAY['n1']))),
    'can:same_car,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the status term removed, an unknown status and a declined order are proposed',
    _nr_tags(_nr_mutant(v_prop, E'\n           AND t.trip_status = ''completed''', '', _nr_prop_sql(ARRAY['n1']))),
    'unk:same_car,dec:same_car,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: simulated let through',
    _nr_tags(_nr_mutant(v_prop, 'AND NOT t.is_simulated', '', _nr_prop_sql(ARRAY['sim']))),
    'sim:unchecked');
  PERFORM _nr_rec('control: the car term removed, another car''s trip is proposed',
    _nr_tags(_nr_mutant(v_prop, 'OR t.car_id = a.a_car_id', 'OR t.car_id IS NOT NULL', _nr_prop_sql(ARRAY['n1']))),
    'wrongcar:same_car,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the plate term dropped, another plate is proposed',
    _nr_tags(_nr_mutant(v_prop, 'OR k.t_plate_key = a.a_plate_key)))', 'OR true)))', _nr_prop_sql(ARRAY['n1']))),
    'wrongplate:same_plate,same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the link test counts removed links too, a note whose link was removed asks nothing',
    _nr_tags(_nr_mutant(v_prop, 'AND l.removed_at IS NULL', '', _nr_prop_sql(ARRAY['removed']))),
    'null');
  PERFORM _nr_rec('control: the link test dropped, a note with a live link asks again',
    _nr_tags(_nr_mutant(v_prop, 'WHERE l.note_id = n.id AND l.removed_at IS NULL)', 'WHERE false)', _nr_prop_sql(ARRAY['linked']))),
    'same:same_car,re:same_car,noplate:unchecked,edge:same_plate');
  PERFORM _nr_rec('control: the array cap lifted, a hundred and one notes pass',
    _nr_mutant(v_prop, 'cardinality(p_note_ids) > c_max_notes', 'false',
      format($q$SELECT count(*)::text FROM note_trip_proposals('{%s}'::uuid[])$q$,
             (SELECT string_agg(gen_random_uuid()::text, ',') FROM generate_series(1, 101)))),
    '0');
END $$;

-- ─── the verdict, all at once ────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer; r record; v_msg text := '';
BEGIN
  SELECT count(*) INTO v_bad FROM _nr_out WHERE NOT matched;
  IF v_bad = 0 THEN
    RAISE NOTICE '── partner note ride start: all % probes matched ──', (SELECT count(*) FROM _nr_out);
    RETURN;
  END IF;
  FOR r IN SELECT * FROM _nr_out WHERE NOT matched ORDER BY n LOOP
    v_msg := v_msg || format(E'\n  %s. %s\n     expected: %s\n     actual:   %s', r.n, r.label, r.expected, r.actual);
  END LOOP;
  RAISE EXCEPTION 'partner note ride start: % of % probes did not match:%', v_bad, (SELECT count(*) FROM _nr_out), v_msg;
END $$;

ROLLBACK;
