/*
  The simulator's shared routing and geocoding cache (migration 20261219120000).

  Runs after the files before it, against the same throwaway database, as
  supabase_admin. Every check raises on failure; a silent run is a pass. The whole
  file is one transaction rolled back at the end, so the files after it see the
  database as the seeds left it.

  Every check is a BEHAVIOUR: a caller does something and the database answers.
  Nothing here reads the text of a function or a policy.

  What is covered, in order:

    1. route store and lookup   hits carry the right indexes and the exact
                                floats; a duplicate key in one batch stores once
    2. unknown label            no hits and no version is created
    3. freshness                a row older than 90 days is not served and a
                                store replaces it; a fresh conflicting store is
                                counted as differing and overwrites nothing
    4. use date                 a lookup moves last_used_on forward
    5. geocode                  the same round trip: located and unlocated
                                answers, exact floats, a null osm stays null,
                                freshness and the differing count
    6. purge                    superseded versions and rows unused for 90 days
                                go, the newest version's fresh rows stay, one
                                run a day, and a store runs it
    7. argument contract        every malformed argument raises 22023, each
                                beside a valid control of the same shape
    8. who may call             anon, an administrator and the platform's own
                                schema users are refused on all four RPCs and
                                on the tables, each refusal with a control that
                                grants and watches the call succeed

  The matrix lines for the four RPCs are in tests/rls/matrix.sql.
  Coordinates are synthetic (Solingen-like), the labels are made up.
*/

\set ON_ERROR_STOP on

BEGIN;

-- Recorded, not asserted: the first CI run of this file failed on a truncated
-- double because the kit's session printed floats with fewer digits.
DO $$ BEGIN RAISE NOTICE 'sim cache kit: session extra_float_digits = %', current_setting('extra_float_digits'); END $$;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _sc_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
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

/* Runs p_sql as p_who ('owner', 'anon', 'service' or a user id) and returns the
   scalar, or `ERR <sqlstate>`. */
CREATE OR REPLACE FUNCTION _sc_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_state text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _sc_as(p_who); END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN 'ERR ' || v_state;
END $$;

CREATE OR REPLACE FUNCTION _sc_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- NULL is a failure: a check that could not be evaluated proved nothing.
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', p_desc;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _sc_eq(p_desc text, p_actual text, p_expected text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_actual IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'FAIL: % (expected %, actual %)', p_desc, p_expected, p_actual;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

/* The service role's call, as a jsonb. A failure here is an error, not a value. */
CREATE OR REPLACE FUNCTION _sc_svc(p_sql text) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  v := _sc_call('service', p_sql);
  IF v LIKE 'ERR %' THEN RAISE EXCEPTION 'unexpected % for %', v, p_sql; END IF;
  RETURN v::jsonb;
END $$;

/* A valid argument and its sabotage, both asked of the service role: the valid
   one must answer ok and the broken one must raise 22023. */
CREATE OR REPLACE FUNCTION _sc_contract(p_desc text, p_fn text, p_label text, p_good jsonb, p_bad jsonb)
RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM _sc_eq(p_desc || ' (control: the valid shape is accepted)',
    (_sc_svc(format('SELECT %s(%L, %L::jsonb)::text', p_fn, p_label, p_good::text)) ->> 'ok'), 'true');
  PERFORM _sc_eq(p_desc,
    _sc_call('service', format('SELECT %s(%L, %L::jsonb)::text', p_fn, p_label, p_bad::text)), 'ERR 22023');
END $$;

CREATE OR REPLACE FUNCTION _sc_hex(p_n int) RETURNS text
LANGUAGE sql IMMUTABLE AS $$ SELECT encode(sha256(convert_to('sc:' || p_n, 'UTF8')), 'hex') $$;

-- Synthetic keys: from_lon, from_lat, to_lon, to_lat in microdegrees.
CREATE OR REPLACE FUNCTION _sc_key(p_n int) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$ SELECT jsonb_build_array(7080000 + p_n, 51160000, 7090000, 51170000 + p_n) $$;

CREATE OR REPLACE FUNCTION _sc_leg(p_n int, p_dur numeric DEFAULT 120.5) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$ SELECT _sc_key(p_n) || jsonb_build_array(p_dur, 1500.25, 3.5, 4.5) $$;

CREATE OR REPLACE FUNCTION _sc_count(p_sql text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v bigint;
BEGIN EXECUTE p_sql INTO v; RETURN v; END $$;

-- ─── 1. route store and lookup ──────────────────────────────────────────────

DO $t$
DECLARE
  c_label constant text := 'osrm-sim|route-rule-1|kit-engine|data-1';
  r jsonb;
  v_efd text;
  v_r0  jsonb;
BEGIN
  -- the floats the brief names: they must come back as the identical double
  r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(
        _sc_key(1) || '[1234.5678901234567, 0.1, 47.123456789012345, 0.0000001]'::jsonb,
        _sc_leg(2), _sc_leg(3))::text));
  PERFORM _sc_eq('1  store: three legs stored', r ->> 'stored', '3');
  PERFORM _sc_eq('1  store: nothing differing on a first store', r ->> 'differing', '0');

  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label,
        jsonb_build_array(_sc_key(99), _sc_key(1), _sc_key(3), _sc_key(1))::text));
  PERFORM _sc_eq('1  lookup: unknown key skipped, three hits (a repeated key hits twice)',
                 jsonb_array_length(r -> 'hits')::text, '3');
  PERFORM _sc_eq('1  lookup: hits are ordered by index', (SELECT string_agg(h ->> 0, ',') FROM jsonb_array_elements(r -> 'hits') h), '1,2,3');
  PERFORM _sc_ok('1  lookup: duration is the identical double',
                 (r -> 'hits' -> 0 ->> 1)::float8 = 1234.5678901234567::float8);
  PERFORM _sc_ok('1  lookup: distance is the identical double',
                 (r -> 'hits' -> 0 ->> 2)::float8 = 0.1::float8);
  PERFORM _sc_ok('1  lookup: snap_from is the identical double',
                 (r -> 'hits' -> 0 ->> 3)::float8 = 47.123456789012345::float8);
  PERFORM _sc_ok('1  lookup: snap_to is the identical double',
                 (r -> 'hits' -> 0 ->> 4)::float8 = 0.0000001::float8);

  -- The same lookup from a session that prints floats with fewer digits. The
  -- control shows the setting bites; the lookup pins its own, so it stays exact.
  -- Mutation control: drop `SET extra_float_digits = 3` from the lookup and the
  -- two checks after the control fail.
  v_efd := current_setting('extra_float_digits');
  PERFORM set_config('extra_float_digits', '0', true);
  PERFORM _sc_ok('1  control: at extra_float_digits 0 a bare float8 to jsonb loses digits',
                 (jsonb_build_array(1234.5678901234567::float8) ->> 0)::float8 <> 1234.5678901234567::float8);
  v_r0 := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(1))::text));
  PERFORM _sc_ok('1  lookup at extra_float_digits 0: duration is still the identical double',
                 (v_r0 -> 'hits' -> 0 ->> 1)::float8 = 1234.5678901234567::float8);
  PERFORM _sc_ok('1  lookup at extra_float_digits 0: snap_from is still the identical double',
                 (v_r0 -> 'hits' -> 0 ->> 3)::float8 = 47.123456789012345::float8);
  PERFORM set_config('extra_float_digits', v_efd, true);
  PERFORM _sc_ok('1  lookup: the second hit is key 3 with its own figures',
                 (r -> 'hits' -> 1 ->> 0) = '2' AND (r -> 'hits' -> 1 ->> 1)::float8 = 120.5::float8
                 AND (r -> 'hits' -> 1 ->> 2)::float8 = 1500.25::float8);

  -- a duplicate key inside one batch is stored once, the first wins
  r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label,
        jsonb_build_array(_sc_leg(4, 10), _sc_leg(4, 20))::text));
  PERFORM _sc_eq('1  store: a key twice in one batch stores once', r ->> 'stored', '1');
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(4))::text));
  PERFORM _sc_eq('1  store: the first of the duplicates wins', (r -> 'hits' -> 0 ->> 1)::float8::text, '10');

  -- the same key in another version is another row
  PERFORM _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label || '-b', jsonb_build_array(_sc_leg(1, 7))::text));
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label || '-b', jsonb_build_array(_sc_key(1))::text));
  PERFORM _sc_eq('1  a version label keeps its own rows', (r -> 'hits' -> 0 ->> 1)::float8::text, '7');
END $t$;

-- ─── 2. unknown label ───────────────────────────────────────────────────────

DO $t$
DECLARE
  r jsonb;
  v_before bigint;
BEGIN
  v_before := _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions$q$);
  r := _sc_svc($q$SELECT sim_route_legs_lookup('never-stored', '[[1,2,3,4]]'::jsonb)::text$q$);
  PERFORM _sc_eq('2  an unknown route label answers no hits', r::text, '{"ok": true, "hits": []}');
  PERFORM _sc_eq('2  and a lookup creates no version',
                 _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions$q$)::text, v_before::text);
  r := _sc_svc(format($q$SELECT sim_geocode_lookup('never-stored', %L::jsonb)::text$q$, jsonb_build_array(_sc_hex(1))::text));
  PERFORM _sc_eq('2  an unknown geocode label answers no hits', r::text, '{"ok": true, "hits": []}');
  PERFORM _sc_eq('2  and creates no version either',
                 _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions$q$)::text, v_before::text);
  -- control: a store does create it
  PERFORM _sc_svc($q$SELECT sim_route_legs_store('never-stored', '[]'::jsonb)::text$q$);
  PERFORM _sc_eq('2  (control) a store does create the version',
                 _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions WHERE label = 'never-stored'$q$)::text, '1');
END $t$;

-- ─── 3. freshness, replacement, differing ───────────────────────────────────

DO $t$
DECLARE
  c_label constant text := 'osrm-sim|route-rule-1|kit-engine|data-1';
  r jsonb;
BEGIN
  UPDATE app_private.sim_route_legs SET computed_at = now() - interval '91 days'
   WHERE from_lon = 7080000 + 2 AND from_lat = 51160000;
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(2), _sc_key(3))::text));
  PERFORM _sc_eq('3  a row 91 days old is not served (the fresh one beside it is)',
                 jsonb_array_length(r -> 'hits')::text, '1');
  PERFORM _sc_eq('3  (and it is the fresh one)', r -> 'hits' -> 0 ->> 0, '1');

  -- control: 89 days is still served
  UPDATE app_private.sim_route_legs SET computed_at = now() - interval '89 days'
   WHERE from_lon = 7080000 + 2 AND from_lat = 51160000;
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(2))::text));
  PERFORM _sc_eq('3  (control) a row 89 days old is served', jsonb_array_length(r -> 'hits')::text, '1');
  UPDATE app_private.sim_route_legs SET computed_at = now() - interval '91 days'
   WHERE from_lon = 7080000 + 2 AND from_lat = 51160000;

  r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_leg(2, 99.5))::text));
  PERFORM _sc_eq('3  a store replaces the stale row', r ->> 'stored', '1');
  PERFORM _sc_eq('3  a stale row is not a differing answer', r ->> 'differing', '0');
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(2))::text));
  PERFORM _sc_eq('3  the replaced row is served with the new figure', (r -> 'hits' -> 0 ->> 1)::float8::text, '99.5');

  r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_leg(2, 7.25))::text));
  PERFORM _sc_eq('3  a fresh conflicting store writes nothing', r ->> 'stored', '0');
  PERFORM _sc_eq('3  and counts one differing answer', r ->> 'differing', '1');
  r := _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(2))::text));
  PERFORM _sc_eq('3  the stored figure is untouched', (r -> 'hits' -> 0 ->> 1)::float8::text, '99.5');

  r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_leg(2, 99.5))::text));
  PERFORM _sc_eq('3  (control) the identical figures are neither stored nor differing',
                 (r ->> 'stored') || '/' || (r ->> 'differing'), '0/0');
END $t$;

-- ─── 4. use date ────────────────────────────────────────────────────────────

DO $t$
DECLARE
  c_label constant text := 'osrm-sim|route-rule-1|kit-engine|data-1';
  v_day date;
BEGIN
  UPDATE app_private.sim_route_legs SET last_used_on = current_date - 5
   WHERE from_lon = 7080000 + 3 AND from_lat = 51160000;
  UPDATE app_private.sim_cache_versions SET last_used_on = current_date - 5 WHERE label = c_label;
  PERFORM _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(3))::text));
  SELECT last_used_on INTO v_day FROM app_private.sim_route_legs WHERE from_lon = 7080000 + 3 AND from_lat = 51160000;
  PERFORM _sc_ok('4  a hit moves the row''s last_used_on to today', v_day = current_date);
  SELECT last_used_on INTO v_day FROM app_private.sim_cache_versions WHERE label = c_label;
  PERFORM _sc_ok('4  and the version''s', v_day = current_date);
  -- control: a row not asked about stays where it was
  UPDATE app_private.sim_route_legs SET last_used_on = current_date - 5
   WHERE from_lon = 7080000 + 4 AND from_lat = 51160000;
  PERFORM _sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_key(3))::text));
  SELECT last_used_on INTO v_day FROM app_private.sim_route_legs WHERE from_lon = 7080000 + 4 AND from_lat = 51160000;
  PERFORM _sc_ok('4  (control) a row that was not asked about keeps its date', v_day = current_date - 5);
END $t$;

-- ─── 5. geocode ─────────────────────────────────────────────────────────────

DO $t$
DECLARE
  c_label constant text := 'geocode-rule-1|nominatim@2026-12-01';
  r jsonb;
  v_answers jsonb;
  v_efd text;
  v_r0  jsonb;
BEGIN
  v_answers := jsonb_build_array(
    jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.123456789012345, 'lon', 7.0123456789, 'osm', 'way/123'),
    jsonb_build_object('h', _sc_hex(2), 'kind', 'located', 'lat', 51.2, 'lon', 7.1, 'osm', NULL),
    jsonb_build_object('h', _sc_hex(3), 'kind', 'unlocated', 'reason', 'not_found'),
    jsonb_build_object('h', _sc_hex(4), 'kind', 'unlocated', 'reason', 'ambiguous'));
  r := _sc_svc(format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_label, v_answers::text));
  PERFORM _sc_eq('5  store: four answers stored', r ->> 'stored', '4');
  PERFORM _sc_eq('5  store: none differing', r ->> 'differing', '0');

  r := _sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_label,
        jsonb_build_array(_sc_hex(9), _sc_hex(3), _sc_hex(1), _sc_hex(2), _sc_hex(4))::text));
  PERFORM _sc_eq('5  lookup: four hits, the unknown hash skipped', jsonb_array_length(r -> 'hits')::text, '4');
  PERFORM _sc_eq('5  lookup: indexes follow the request',
                 (SELECT string_agg(h ->> 'i', ',') FROM jsonb_array_elements(r -> 'hits') h), '1,2,3,4');
  PERFORM _sc_eq('5  lookup: the unlocated answer carries its reason and no point',
                 (r -> 'hits' -> 0)::text, '{"i": 1, "kind": "unlocated", "reason": "not_found"}');
  PERFORM _sc_ok('5  lookup: latitude is the identical double',
                 (r -> 'hits' -> 1 ->> 'lat')::float8 = 51.123456789012345::float8);
  PERFORM _sc_ok('5  lookup: longitude is the identical double',
                 (r -> 'hits' -> 1 ->> 'lon')::float8 = 7.0123456789::float8);
  -- from a session at extra_float_digits 0 (mutation control: drop the lookup's
  -- `SET extra_float_digits = 3` and this fails)
  v_efd := current_setting('extra_float_digits');
  PERFORM set_config('extra_float_digits', '0', true);
  v_r0 := _sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_hex(1))::text));
  PERFORM _sc_ok('5  lookup at extra_float_digits 0: latitude is still the identical double',
                 (v_r0 -> 'hits' -> 0 ->> 'lat')::float8 = 51.123456789012345::float8);
  PERFORM set_config('extra_float_digits', v_efd, true);
  PERFORM _sc_eq('5  lookup: osm comes back', r -> 'hits' -> 1 ->> 'osm', 'way/123');
  PERFORM _sc_eq('5  lookup: a null osm stays a JSON null', jsonb_typeof(r -> 'hits' -> 2 -> 'osm'), 'null');
  PERFORM _sc_ok('5  lookup: a located answer has no reason key', NOT (r -> 'hits' -> 1) ? 'reason');

  -- freshness and differing, as for the routes
  UPDATE app_private.sim_geocode_answers SET computed_at = now() - interval '91 days'
   WHERE query_hash = decode(_sc_hex(3), 'hex');
  r := _sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_hex(3))::text));
  PERFORM _sc_eq('5  an answer 91 days old is not served', jsonb_array_length(r -> 'hits')::text, '0');
  r := _sc_svc(format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_label,
        jsonb_build_array(jsonb_build_object('h', _sc_hex(3), 'kind', 'unlocated', 'reason', 'too_coarse'))::text));
  PERFORM _sc_eq('5  a store replaces it, not counted as differing', (r ->> 'stored') || '/' || (r ->> 'differing'), '1/0');
  r := _sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_hex(3))::text));
  PERFORM _sc_eq('5  the replacement is served', r -> 'hits' -> 0 ->> 'reason', 'too_coarse');
  r := _sc_svc(format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_label,
        jsonb_build_array(jsonb_build_object('h', _sc_hex(3), 'kind', 'located', 'lat', 51.3, 'lon', 7.3, 'osm', NULL))::text));
  PERFORM _sc_eq('5  a fresh conflicting answer is counted and not written', (r ->> 'stored') || '/' || (r ->> 'differing'), '0/1');
  r := _sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_label, jsonb_build_array(_sc_hex(3))::text));
  PERFORM _sc_eq('5  and the stored answer is untouched', r -> 'hits' -> 0 ->> 'reason', 'too_coarse');
END $t$;

-- ─── 6. purge ───────────────────────────────────────────────────────────────

DO $t$
DECLARE
  c_route constant text := 'osrm-sim|route-rule-1|kit-engine|data-1';
  c_geo   constant text := 'geocode-rule-1|nominatim@2026-12-01';
  v_old bigint; v_geo_old bigint; v_main bigint; v_geo bigint;
  r jsonb;
BEGIN
  -- A tidy field: the earlier sections leave versions of their own.
  DELETE FROM app_private.sim_cache_versions WHERE label NOT IN (c_route, c_geo);
  UPDATE app_private.sim_cache_versions SET created_at = now() WHERE label IN (c_route, c_geo);
  SELECT id INTO v_main FROM app_private.sim_cache_versions WHERE label = c_route;
  SELECT id INTO v_geo  FROM app_private.sim_cache_versions WHERE label = c_geo;

  INSERT INTO app_private.sim_cache_versions (cache, label, created_at) VALUES ('route', 'kit-old-route', now() - interval '2 days') RETURNING id INTO v_old;
  INSERT INTO app_private.sim_cache_versions (cache, label, created_at) VALUES ('geocode', 'kit-old-geocode', now() - interval '2 days') RETURNING id INTO v_geo_old;
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m)
    VALUES (v_old, 1, 1, 1, 1, 1, 1, 1, 1);
  INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, reason)
    VALUES (v_geo_old, decode(_sc_hex(50), 'hex'), 'unlocated', 'not_found');
  -- unused for 91 days, in the newest version
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m, last_used_on)
    VALUES (v_main, 2, 2, 2, 2, 1, 1, 1, 1, current_date - 91);
  INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, reason, last_used_on)
    VALUES (v_geo, decode(_sc_hex(51), 'hex'), 'unlocated', 'not_found', current_date - 91);
  -- unused for 89 days: a control that the cut is at 90
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m, last_used_on)
    VALUES (v_main, 3, 3, 3, 3, 1, 1, 1, 1, current_date - 89);

  UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;
  PERFORM app_private.sim_cache_purge_if_due();

  PERFORM _sc_eq('6  the superseded route version''s rows are gone',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s', v_old))::text, '0');
  PERFORM _sc_eq('6  the superseded geocode version''s rows are gone',
    _sc_count(format('SELECT count(*) FROM app_private.sim_geocode_answers WHERE version_id = %s', v_geo_old))::text, '0');
  PERFORM _sc_eq('6  the emptied older versions are gone',
    _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions WHERE label LIKE 'kit-old-%'$q$)::text, '0');
  PERFORM _sc_eq('6  a route row unused for 91 days is gone',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 2', v_main))::text, '0');
  PERFORM _sc_eq('6  a geocode answer unused for 91 days is gone',
    _sc_count(format('SELECT count(*) FROM app_private.sim_geocode_answers WHERE version_id = %s AND query_hash = decode(%L, ''hex'')', v_geo, _sc_hex(51)))::text, '0');
  PERFORM _sc_eq('6  (control) a row unused for 89 days stays',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 3', v_main))::text, '1');
  PERFORM _sc_eq('6  the newest versions keep their fresh rows (route 5 rows, geocode 4)',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon <> 2', v_main))::text
    || '/' || _sc_count(format('SELECT count(*) FROM app_private.sim_geocode_answers WHERE version_id = %s', v_geo))::text, '5/4');
  PERFORM _sc_eq('6  the newest versions themselves stay',
    _sc_count(format('SELECT count(*) FROM app_private.sim_cache_versions WHERE id IN (%s, %s)', v_main, v_geo))::text, '2');
  PERFORM _sc_eq('6  the purge marked the day done',
    (SELECT (last_done_on = current_date)::text FROM app_private.sim_cache_purge_state WHERE id = 1), 'true');

  -- once a day: a row that qualifies now is left alone, until the day moves on
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m, last_used_on)
    VALUES (v_main, 4, 4, 4, 4, 1, 1, 1, 1, current_date - 120);
  PERFORM app_private.sim_cache_purge_if_due();
  PERFORM _sc_eq('6  a second run on the same day deletes nothing',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 4', v_main))::text, '1');
  UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;
  PERFORM app_private.sim_cache_purge_if_due();
  PERFORM _sc_eq('6  (control) the next day it does',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 4', v_main))::text, '0');

  -- a store runs the purge: the service role's own call reaches it
  INSERT INTO app_private.sim_cache_versions (cache, label, created_at) VALUES ('route', 'kit-old-route', now() - interval '2 days') RETURNING id INTO v_old;
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m)
    VALUES (v_old, 1, 1, 1, 1, 1, 1, 1, 1);
  UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;
  PERFORM _sc_svc(format($q$SELECT sim_route_legs_store(%L, '[]'::jsonb)::text$q$, c_route));
  PERFORM _sc_eq('6  a store by the service role purges when the day is due',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s', v_old))::text, '0');

  -- the purge does not touch another cache's newest version
  PERFORM _sc_eq('6  and the other cache is untouched',
    _sc_count(format('SELECT count(*) FROM app_private.sim_geocode_answers WHERE version_id = %s', v_geo))::text, '4');

  -- a new version supersedes: the old newest goes at the next purge
  r := _sc_svc(format($q$SELECT sim_route_legs_store('osrm-sim|route-rule-1|kit-engine|data-2', %L::jsonb)::text$q$, jsonb_build_array(_sc_leg(1))::text));
  UPDATE app_private.sim_cache_versions SET created_at = now() + interval '1 hour' WHERE label = 'osrm-sim|route-rule-1|kit-engine|data-2';
  UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;
  PERFORM app_private.sim_cache_purge_if_due();
  PERFORM _sc_eq('6  a newer version makes the older one superseded: its rows and version go',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s', v_main))::text
    || '/' || _sc_count(format('SELECT count(*) FROM app_private.sim_cache_versions WHERE id = %s', v_main))::text, '0/0');
  PERFORM _sc_eq('6  the new version keeps its row',
    _sc_count($q$SELECT count(*) FROM app_private.sim_route_legs l JOIN app_private.sim_cache_versions v ON v.id = l.version_id WHERE v.label LIKE '%data-2'$q$)::text, '1');
END $t$;

-- A purge that fails inside a store, a timeout included, never fails the store
-- and is not tried again that day. A trigger stands in for the failure, because
-- a statement timeout cannot be aimed at one statement inside a function.
-- Mutation control: change sim_cache_purge_guarded's handlers back to
-- WHEN OTHERS alone and the 57014 store below raises.
CREATE OR REPLACE FUNCTION _sc_refuse_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'kit: purge refused' USING ERRCODE = current_setting('kit.sc_errcode');
END $$;

DO $t$
DECLARE
  c_route constant text := 'osrm-sim|route-rule-1|kit-engine|data-2';
  v_main  bigint;
  v_code  text;
  v_out   text;
  r jsonb;
  n int := 0;
BEGIN
  SELECT id INTO v_main FROM app_private.sim_cache_versions WHERE label = c_route;
  INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m, last_used_on)
    VALUES (v_main, 9, 9, 9, 9, 1, 1, 1, 1, current_date - 120);
  CREATE TRIGGER _sc_refuse_delete BEFORE DELETE ON app_private.sim_route_legs
    FOR EACH ROW EXECUTE FUNCTION _sc_refuse_delete();

  FOREACH v_code IN ARRAY ARRAY['57014', '22012'] LOOP
    n := n + 1;
    PERFORM set_config('kit.sc_errcode', v_code, true);
    UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;

    -- control: the trigger really refuses the purge
    BEGIN
      PERFORM app_private.sim_cache_purge_if_due();
      v_out := 'ran';
    EXCEPTION WHEN query_canceled OR OTHERS THEN
      GET STACKED DIAGNOSTICS v_out = RETURNED_SQLSTATE;
    END;
    PERFORM _sc_eq(format('6  (control) the trigger makes the purge raise %s', v_code), v_out, v_code);

    r := _sc_svc(format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_route,
          jsonb_build_array(_sc_leg(70 + n))::text));
    PERFORM _sc_eq(format('6  a purge raising %s leaves the store ok', v_code), r ->> 'ok', 'true');
    PERFORM _sc_eq(format('6  and the store kept its leg (%s)', v_code), r ->> 'stored', '1');
    PERFORM _sc_eq(format('6  the refused purge removed nothing (%s)', v_code),
      _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 9', v_main))::text, '1');
    PERFORM _sc_eq(format('6  and the day is marked, so it is not tried again today (%s)', v_code),
      (SELECT (last_done_on = current_date)::text FROM app_private.sim_cache_purge_state WHERE id = 1), 'true');
  END LOOP;

  DROP TRIGGER _sc_refuse_delete ON app_private.sim_route_legs;
  UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date - 1;
  PERFORM _sc_svc(format($q$SELECT sim_route_legs_store(%L, '[]'::jsonb)::text$q$, c_route));
  PERFORM _sc_eq('6  (control) without the trigger the next day''s store purges that row',
    _sc_count(format('SELECT count(*) FROM app_private.sim_route_legs WHERE version_id = %s AND from_lon = 9', v_main))::text, '0');
END $t$;

-- ─── 7. argument contract ───────────────────────────────────────────────────

DO $t$
DECLARE
  c_good_label constant text := 'osrm-sim|route-rule-1|kit-engine|contract';
  c_g constant text := 'geocode-rule-1|nominatim@2026-12-02';
  v_many jsonb;
BEGIN
  -- route lookup
  PERFORM _sc_contract('7  route lookup: a key with three numbers', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[[1,2,3]]');
  PERFORM _sc_contract('7  route lookup: a key with five numbers', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[[1,2,3,4,5]]');
  PERFORM _sc_contract('7  route lookup: a string for a number', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[["1",2,3,4]]');
  PERFORM _sc_contract('7  route lookup: a fraction for a microdegree', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[[1.5,2,3,4]]');
  PERFORM _sc_contract('7  route lookup: a null number', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[[null,2,3,4]]');
  PERFORM _sc_contract('7  route lookup: longitude past 180', 'sim_route_legs_lookup', c_good_label, '[[180000000,2,3,4]]', '[[180000001,2,3,4]]');
  PERFORM _sc_contract('7  route lookup: latitude past 90', 'sim_route_legs_lookup', c_good_label, '[[1,90000000,3,4]]', '[[1,90000001,3,4]]');
  PERFORM _sc_contract('7  route lookup: to-latitude below -90', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,-90000000]]', '[[1,2,3,-90000001]]');
  PERFORM _sc_contract('7  route lookup: a key that is not an array', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[{"a":1}]');
  PERFORM _sc_contract('7  route lookup: a null element', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '[null]');
  PERFORM _sc_contract('7  route lookup: keys that are an object', 'sim_route_legs_lookup', c_good_label, '[[1,2,3,4]]', '{"a":1}');
  SELECT jsonb_agg('[1,2,3,4]'::jsonb) INTO v_many FROM generate_series(1, 2000);
  PERFORM _sc_eq('7  route lookup: 2000 keys are accepted (control)',
    (_sc_svc(format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_good_label, v_many::text)) ->> 'ok'), 'true');
  SELECT jsonb_agg('[1,2,3,4]'::jsonb) INTO v_many FROM generate_series(1, 2001);
  PERFORM _sc_eq('7  route lookup: 2001 keys raise',
    _sc_call('service', format($q$SELECT sim_route_legs_lookup(%L, %L::jsonb)::text$q$, c_good_label, v_many::text)), 'ERR 22023');
  PERFORM _sc_eq('7  route lookup: a null key list raises',
    _sc_call('service', format($q$SELECT sim_route_legs_lookup(%L, NULL)::text$q$, c_good_label)), 'ERR 22023');

  -- route store
  PERFORM _sc_contract('7  route store: seven figures', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[1,2,3,4,5,6,7]]');
  PERFORM _sc_contract('7  route store: nine figures', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[1,2,3,4,5,6,7,8,9]]');
  PERFORM _sc_contract('7  route store: a string duration', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[1,2,3,4,"5",6,7,8]]');
  PERFORM _sc_contract('7  route store: a negative duration', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,0,6,7,8]]', '[[1,2,3,4,-0.5,6,7,8]]');
  PERFORM _sc_contract('7  route store: a negative snap', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,0,8]]', '[[1,2,3,4,5,6,-1,8]]');
  PERFORM _sc_contract('7  route store: a duration of 1e12 or more', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[1,2,3,4,1000000000000,6,7,8]]');
  PERFORM _sc_contract('7  route store: a null figure', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[1,2,3,4,5,null,7,8]]');
  PERFORM _sc_contract('7  route store: a coordinate out of range', 'sim_route_legs_store', c_good_label, '[[1,2,3,4,5,6,7,8]]', '[[200000000,2,3,4,5,6,7,8]]');
  PERFORM _sc_contract('7  route store: one bad element spoils the whole call', 'sim_route_legs_store', c_good_label,
    '[[1,2,3,4,5,6,7,8],[1,2,3,5,5,6,7,8]]', '[[1,2,3,4,5,6,7,8],[1,2,3,5,5,6,7]]');
  PERFORM _sc_eq('7  route store: the spoiled call stored nothing of its good element, nor a version',
    _sc_call('service', $q$SELECT sim_route_legs_store('spoiled-label', '[[1,2,3,4,5,6,7,8],[1,2,3,5,5,6,7]]'::jsonb)::text$q$)
    || '/' || _sc_count($q$SELECT count(*) FROM app_private.sim_cache_versions WHERE label = 'spoiled-label'$q$)::text, 'ERR 22023/0');
  SELECT jsonb_agg('[1,2,3,4,5,6,7,8]'::jsonb) INTO v_many FROM generate_series(1, 2001);
  PERFORM _sc_eq('7  route store: 2001 legs raise',
    _sc_call('service', format($q$SELECT sim_route_legs_store(%L, %L::jsonb)::text$q$, c_good_label, v_many::text)), 'ERR 22023');
  PERFORM _sc_eq('7  route store: a null leg list raises',
    _sc_call('service', format($q$SELECT sim_route_legs_store(%L, NULL)::text$q$, c_good_label)), 'ERR 22023');

  -- labels, on all four
  PERFORM _sc_eq('7  label: null raises (route lookup)', _sc_call('service', $q$SELECT sim_route_legs_lookup(NULL, '[]'::jsonb)::text$q$), 'ERR 22023');
  PERFORM _sc_eq('7  label: empty raises (route store)', _sc_call('service', $q$SELECT sim_route_legs_store('', '[]'::jsonb)::text$q$), 'ERR 22023');
  PERFORM _sc_eq('7  label: empty raises (geocode lookup)', _sc_call('service', $q$SELECT sim_geocode_lookup('', '[]'::jsonb)::text$q$), 'ERR 22023');
  PERFORM _sc_eq('7  label: null raises (geocode store)', _sc_call('service', $q$SELECT sim_geocode_store(NULL, '[]'::jsonb)::text$q$), 'ERR 22023');
  PERFORM _sc_eq('7  label: 201 characters raise (route store)',
    _sc_call('service', format($q$SELECT sim_route_legs_store(%L, '[]'::jsonb)::text$q$, repeat('x', 201))), 'ERR 22023');
  PERFORM _sc_eq('7  label: 200 characters are accepted (control)',
    (_sc_svc(format($q$SELECT sim_route_legs_store(%L, '[]'::jsonb)::text$q$, repeat('x', 200)) ) ->> 'ok'), 'true');
  PERFORM _sc_eq('7  label: 201 characters raise (geocode lookup)',
    _sc_call('service', format($q$SELECT sim_geocode_lookup(%L, '[]'::jsonb)::text$q$, repeat('x', 201))), 'ERR 22023');

  -- geocode lookup
  PERFORM _sc_contract('7  geocode lookup: an upper-case hash', 'sim_geocode_lookup', c_g, to_jsonb(ARRAY[_sc_hex(1)]), to_jsonb(ARRAY[upper(_sc_hex(1))]));
  PERFORM _sc_contract('7  geocode lookup: a short hash', 'sim_geocode_lookup', c_g, to_jsonb(ARRAY[_sc_hex(1)]), to_jsonb(ARRAY[left(_sc_hex(1), 63)]));
  PERFORM _sc_contract('7  geocode lookup: a non-hex character', 'sim_geocode_lookup', c_g, to_jsonb(ARRAY[_sc_hex(1)]), to_jsonb(ARRAY['g' || left(_sc_hex(1), 63)]));
  PERFORM _sc_contract('7  geocode lookup: a number for a hash', 'sim_geocode_lookup', c_g, to_jsonb(ARRAY[_sc_hex(1)]), '[5]');
  SELECT jsonb_agg(_sc_hex(g)) INTO v_many FROM generate_series(1, 50) g;
  PERFORM _sc_eq('7  geocode lookup: 50 hashes are accepted (control)',
    (_sc_svc(format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_g, v_many::text)) ->> 'ok'), 'true');
  SELECT jsonb_agg(_sc_hex(g)) INTO v_many FROM generate_series(1, 51) g;
  PERFORM _sc_eq('7  geocode lookup: 51 hashes raise',
    _sc_call('service', format($q$SELECT sim_geocode_lookup(%L, %L::jsonb)::text$q$, c_g, v_many::text)), 'ERR 22023');

  -- geocode store
  PERFORM _sc_contract('7  geocode store: an infrastructure reason', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'postcode_mismatch')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'rate_limited')));
  PERFORM _sc_contract('7  geocode store: a text-decided reason', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'unparseable')));
  PERFORM _sc_contract('7  geocode store: a missing reason', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'too_coarse')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated')));
  PERFORM _sc_contract('7  geocode store: an osm that is not a reference', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', 'node/42')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', 'node/42; x')));
  PERFORM _sc_contract('7  geocode store: an osm with an upper-case type', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', 'Way/1')));
  PERFORM _sc_contract('7  geocode store: a latitude outside Germany', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 56, 'lon', 7.1, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 56.5, 'lon', 7.1, 'osm', NULL)));
  PERFORM _sc_contract('7  geocode store: a longitude outside Germany', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 5, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 4.9, 'osm', NULL)));
  PERFORM _sc_contract('7  geocode store: a string latitude', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', '51.1', 'lon', 7.1, 'osm', NULL)));
  PERFORM _sc_contract('7  geocode store: an extra key', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL, 'street', 'Teststrasse')));
  PERFORM _sc_contract('7  geocode store: a located answer with a reason', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL)),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'located', 'lat', 51.1, 'lon', 7.1, 'osm', NULL, 'reason', 'not_found')));
  PERFORM _sc_contract('7  geocode store: an unlocated answer with a point', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found', 'lat', 51.1)));
  PERFORM _sc_contract('7  geocode store: an unknown kind', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'maybe', 'reason', 'not_found')));
  PERFORM _sc_contract('7  geocode store: a missing hash', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    jsonb_build_array(jsonb_build_object('kind', 'unlocated', 'reason', 'not_found')));
  PERFORM _sc_contract('7  geocode store: an upper-case hash', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    jsonb_build_array(jsonb_build_object('h', upper(_sc_hex(1)), 'kind', 'unlocated', 'reason', 'not_found')));
  PERFORM _sc_contract('7  geocode store: an element that is not an object', 'sim_geocode_store', c_g,
    jsonb_build_array(jsonb_build_object('h', _sc_hex(1), 'kind', 'unlocated', 'reason', 'not_found')),
    '[5]');
  SELECT jsonb_agg(jsonb_build_object('h', _sc_hex(g), 'kind', 'unlocated', 'reason', 'not_found')) INTO v_many FROM generate_series(1, 51) g;
  PERFORM _sc_eq('7  geocode store: 51 answers raise',
    _sc_call('service', format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_g, v_many::text)), 'ERR 22023');
  SELECT jsonb_agg(jsonb_build_object('h', _sc_hex(g), 'kind', 'unlocated', 'reason', 'not_found')) INTO v_many FROM generate_series(1, 50) g;
  PERFORM _sc_eq('7  geocode store: 50 answers are accepted (control)',
    (_sc_svc(format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_g, v_many::text)) ->> 'ok'), 'true');
  -- all four definitive reasons are accepted
  PERFORM _sc_eq('7  geocode store: the four definitive reasons are accepted',
    (_sc_svc(format($q$SELECT sim_geocode_store(%L, %L::jsonb)::text$q$, c_g, (
       SELECT jsonb_agg(jsonb_build_object('h', _sc_hex((100 + n)::int), 'kind', 'unlocated', 'reason', r))
         FROM unnest(ARRAY['not_found', 'too_coarse', 'postcode_mismatch', 'ambiguous']) WITH ORDINALITY u(r, n))::text)) ->> 'stored'), '4');
END $t$;

-- ─── 8. who may call ────────────────────────────────────────────────────────

DO $t$
DECLARE
  c_admin constant text := 'a0000000-0000-4000-8000-000000000001';
  v_who text;
  v_call text;
  v_calls text[] := ARRAY[
    $q$SELECT sim_route_legs_lookup('x', '[]'::jsonb)::text$q$,
    $q$SELECT sim_route_legs_store('x', '[]'::jsonb)::text$q$,
    $q$SELECT sim_geocode_lookup('x', '[]'::jsonb)::text$q$,
    $q$SELECT sim_geocode_store('x', '[]'::jsonb)::text$q$];
  v_tables text[] := ARRAY['sim_cache_versions', 'sim_route_legs', 'sim_geocode_answers', 'sim_cache_purge_state'];
  v_tbl text;
BEGIN
  -- control: the service role is let in on every one of them
  FOREACH v_call IN ARRAY v_calls LOOP
    PERFORM _sc_eq('8  (control) service_role may call ' || split_part(v_call, '(', 1),
                   (_sc_svc(v_call) ->> 'ok'), 'true');
  END LOOP;

  FOREACH v_who IN ARRAY ARRAY['anon', c_admin] LOOP
    FOREACH v_call IN ARRAY v_calls LOOP
      PERFORM _sc_eq('8  ' || CASE WHEN v_who = 'anon' THEN 'anon' ELSE 'a company administrator' END
                     || ' is refused ' || split_part(v_call, '(', 1),
                     _sc_call(v_who, v_call), 'ERR 42501');
    END LOOP;
    FOREACH v_tbl IN ARRAY v_tables LOOP
      PERFORM _sc_eq('8  ' || CASE WHEN v_who = 'anon' THEN 'anon' ELSE 'a company administrator' END
                     || ' cannot read app_private.' || v_tbl,
                     _sc_call(v_who, format('SELECT count(*)::text FROM app_private.%I', v_tbl)), 'ERR 42501');
    END LOOP;
  END LOOP;

  FOREACH v_tbl IN ARRAY v_tables LOOP
    PERFORM _sc_eq('8  the service role cannot read app_private.' || v_tbl || ' directly either',
                   _sc_call('service', format('SELECT count(*)::text FROM app_private.%I', v_tbl)), 'ERR 42501');
  END LOOP;
  PERFORM _sc_eq('8  nobody the API authenticates as can call the purge',
    _sc_call('service', 'SELECT app_private.sim_cache_purge_if_due()::text'), 'ERR 42501');
  PERFORM _sc_eq('8  (authenticated, the purge too)',
    _sc_call(c_admin, 'SELECT app_private.sim_cache_purge_if_due()::text'), 'ERR 42501');

  -- Mutation controls: each refusal above would read the same if the call
  -- failed for another reason, so grant what would let it through and watch it
  -- succeed. Rolled back with the file.
  GRANT EXECUTE ON FUNCTION public.sim_route_legs_lookup(text, jsonb) TO anon, authenticated;
  PERFORM _sc_eq('8  (control) with EXECUTE granted, anon is let in',
    (_sc_call('anon', $q$SELECT sim_route_legs_lookup('x', '[]'::jsonb)::text$q$))::jsonb ->> 'ok', 'true');
  PERFORM _sc_eq('8  (control) with EXECUTE granted, an administrator is let in',
    (_sc_call(c_admin, $q$SELECT sim_route_legs_lookup('x', '[]'::jsonb)::text$q$))::jsonb ->> 'ok', 'true');
  REVOKE EXECUTE ON FUNCTION public.sim_route_legs_lookup(text, jsonb) FROM anon, authenticated;
  PERFORM _sc_eq('8  and refused again once revoked',
    _sc_call('anon', $q$SELECT sim_route_legs_lookup('x', '[]'::jsonb)::text$q$), 'ERR 42501');

  GRANT USAGE ON SCHEMA app_private TO service_role;
  GRANT SELECT ON app_private.sim_route_legs TO service_role;
  PERFORM _sc_ok('8  (control) with USAGE and SELECT granted, the service role reads the table',
    _sc_call('service', 'SELECT count(*)::text FROM app_private.sim_route_legs') NOT LIKE 'ERR %');
  REVOKE SELECT ON app_private.sim_route_legs FROM service_role;
  REVOKE USAGE ON SCHEMA app_private FROM service_role;
  PERFORM _sc_eq('8  and refused again once revoked',
    _sc_call('service', 'SELECT count(*)::text FROM app_private.sim_route_legs'), 'ERR 42501');
END $t$;

ROLLBACK;
