/*
  # A shared server cache for the simulator's routing and geocoding (19.12.2026)

  ## What this is for

  The calendar simulator asks osrm-sim for the drive between two addresses and
  asks the geocoder to place an address. Both answers are deterministic for a
  given data version, and every run asks for the same ones again. These tables
  keep the raw engine answers so a second run, by anyone, is served from the
  database. Scope is the simulator's lane only: the Fahrtenanalyse, passengers'
  places and a company's own address never read or write here.

  ## What is stored, and what never is

  Coordinates and numbers only. A route leg is four whole microdegrees (the
  text the router puts in the URL, read back as an integer) and four figures.
  A geocoder answer is keyed by a sha256 of the parsed address and holds a point
  and an OpenStreetMap reference, or one of four definitive reasons. No name, no
  address text, no company.

  ## Where it lives, and who may reach it

  Everything is in app_private, which nobody the API authenticates as can use.
  The only way in is four SECURITY DEFINER functions in public whose EXECUTE is
  granted to service_role alone: the two edge functions (travel-route and
  geocode-address) are their only callers. A broken argument contract raises
  22023 with a fixed message; nothing returns or raises the driver's message.

  ## Freshness, versions and the purge

  A row is served for 90 days from computed_at, and a store replaces a row older
  than that and never a fresh one (a fresh row whose numbers differ is counted as
  differing, a determinism alarm the edge logs). The version label carries the
  engine's data version, so a new map or a new rule is a new version and the
  old rows are never read again. app_private.sim_cache_purge_if_due() runs at
  the end of every store, at most once a day, in bounded statements: it removes
  the rows of every version but the newest of each cache, the rows unused for 90
  days, and the emptied older versions. It runs through
  app_private.sim_cache_purge_guarded(), so a purge that fails or hits a
  statement timeout never fails the store and is not retried until the next day.

  The nightly backup excludes these tables' data (a host step, HANDOFF.md).
*/

-- ─── tables ─────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS app_private.sim_cache_versions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cache        text        NOT NULL,
  label        text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_on date        NOT NULL DEFAULT current_date,
  CONSTRAINT sim_cache_versions_cache_check CHECK ((cache IN ('route', 'geocode')) IS TRUE),
  CONSTRAINT sim_cache_versions_label_check CHECK ((char_length(label) BETWEEN 1 AND 200) IS TRUE),
  CONSTRAINT sim_cache_versions_cache_label_key UNIQUE (cache, label)
);

CREATE TABLE IF NOT EXISTS app_private.sim_route_legs (
  version_id   bigint NOT NULL REFERENCES app_private.sim_cache_versions (id) ON DELETE CASCADE,
  from_lon     int4   NOT NULL,
  from_lat     int4   NOT NULL,
  to_lon       int4   NOT NULL,
  to_lat       int4   NOT NULL,
  duration_s   float8 NOT NULL,
  distance_m   float8 NOT NULL,
  snap_from_m  float8 NOT NULL,
  snap_to_m    float8 NOT NULL,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  last_used_on date        NOT NULL DEFAULT current_date,
  PRIMARY KEY (version_id, from_lon, from_lat, to_lon, to_lat),
  CONSTRAINT sim_route_legs_lon_check CHECK ((from_lon BETWEEN -180000000 AND 180000000
                                              AND to_lon BETWEEN -180000000 AND 180000000) IS TRUE),
  CONSTRAINT sim_route_legs_lat_check CHECK ((from_lat BETWEEN -90000000 AND 90000000
                                              AND to_lat BETWEEN -90000000 AND 90000000) IS TRUE),
  CONSTRAINT sim_route_legs_figures_check CHECK ((duration_s >= 0 AND duration_s < 1e12
                                                  AND distance_m >= 0 AND distance_m < 1e12
                                                  AND snap_from_m >= 0 AND snap_from_m < 1e12
                                                  AND snap_to_m >= 0 AND snap_to_m < 1e12) IS TRUE)
);

CREATE INDEX IF NOT EXISTS sim_route_legs_last_used_idx ON app_private.sim_route_legs (last_used_on);

CREATE TABLE IF NOT EXISTS app_private.sim_geocode_answers (
  version_id   bigint NOT NULL REFERENCES app_private.sim_cache_versions (id) ON DELETE CASCADE,
  query_hash   bytea  NOT NULL,
  kind         text   NOT NULL,
  lat          float8,
  lon          float8,
  osm          text,
  reason       text,
  computed_at  timestamptz NOT NULL DEFAULT now(),
  last_used_on date        NOT NULL DEFAULT current_date,
  PRIMARY KEY (version_id, query_hash),
  CONSTRAINT sim_geocode_answers_hash_check CHECK ((octet_length(query_hash) = 32) IS TRUE),
  CONSTRAINT sim_geocode_answers_shape_check CHECK ((
    (kind = 'located'
       AND lat IS NOT NULL AND lon IS NOT NULL
       AND lat >= 47 AND lat <= 56 AND lon >= 5 AND lon <= 16
       AND (osm IS NULL OR osm ~ '^[a-z]+/[0-9]{1,20}$')
       AND reason IS NULL)
    OR
    (kind = 'unlocated'
       AND lat IS NULL AND lon IS NULL AND osm IS NULL
       AND reason IN ('not_found', 'too_coarse', 'postcode_mismatch', 'ambiguous'))
  ) IS TRUE)
);

CREATE INDEX IF NOT EXISTS sim_geocode_answers_last_used_idx ON app_private.sim_geocode_answers (last_used_on);

CREATE TABLE IF NOT EXISTS app_private.sim_cache_purge_state (
  id           int  PRIMARY KEY,
  last_done_on date,
  CONSTRAINT sim_cache_purge_state_one_row CHECK ((id = 1) IS TRUE)
);

REVOKE ALL ON TABLE app_private.sim_cache_versions, app_private.sim_route_legs,
                    app_private.sim_geocode_answers, app_private.sim_cache_purge_state
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── argument helpers (app_private, no grants) ──────────────────────────────

CREATE OR REPLACE FUNCTION app_private.sim_cache_is_int(p_value jsonb, p_lo numeric, p_hi numeric)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_num numeric;
BEGIN
  IF jsonb_typeof(p_value) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  v_num := (p_value #>> '{}')::numeric;
  RETURN (v_num = trunc(v_num) AND v_num >= p_lo AND v_num <= p_hi) IS TRUE;
END $$;

CREATE OR REPLACE FUNCTION app_private.sim_cache_is_real(p_value jsonb, p_lo numeric, p_hi numeric)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_num numeric;
BEGIN
  IF jsonb_typeof(p_value) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
  v_num := (p_value #>> '{}')::numeric;
  RETURN (v_num >= p_lo AND v_num <= p_hi) IS TRUE;
END $$;

/* One route key: four whole microdegrees, longitude first. */
CREATE OR REPLACE FUNCTION app_private.sim_route_key_ok(p_key jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF jsonb_typeof(p_key) IS DISTINCT FROM 'array' OR jsonb_array_length(p_key) <> 4 THEN RETURN false; END IF;
  RETURN (app_private.sim_cache_is_int(p_key -> 0, -180000000, 180000000)
      AND app_private.sim_cache_is_int(p_key -> 1, -90000000, 90000000)
      AND app_private.sim_cache_is_int(p_key -> 2, -180000000, 180000000)
      AND app_private.sim_cache_is_int(p_key -> 3, -90000000, 90000000)) IS TRUE;
END $$;

/* One stored leg: the key and four non-negative finite figures. */
CREATE OR REPLACE FUNCTION app_private.sim_route_leg_ok(p_leg jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF jsonb_typeof(p_leg) IS DISTINCT FROM 'array' OR jsonb_array_length(p_leg) <> 8 THEN RETURN false; END IF;
  RETURN (app_private.sim_route_key_ok(jsonb_build_array(p_leg -> 0, p_leg -> 1, p_leg -> 2, p_leg -> 3))
      AND app_private.sim_cache_is_real(p_leg -> 4, 0, 999999999999)
      AND app_private.sim_cache_is_real(p_leg -> 5, 0, 999999999999)
      AND app_private.sim_cache_is_real(p_leg -> 6, 0, 999999999999)
      AND app_private.sim_cache_is_real(p_leg -> 7, 0, 999999999999)) IS TRUE;
END $$;

CREATE OR REPLACE FUNCTION app_private.sim_geocode_hash_ok(p_hash jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN (jsonb_typeof(p_hash) = 'string' AND (p_hash #>> '{}') ~ '^[0-9a-f]{64}$') IS TRUE;
END $$;

/* One stored geocoder answer, as the table's CHECK would judge it. */
CREATE OR REPLACE FUNCTION app_private.sim_geocode_answer_ok(p_answer jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_keys text[];
  v_kind text;
BEGIN
  IF jsonb_typeof(p_answer) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF NOT app_private.sim_geocode_hash_ok(p_answer -> 'h') THEN RETURN false; END IF;
  IF jsonb_typeof(p_answer -> 'kind') IS DISTINCT FROM 'string' THEN RETURN false; END IF;
  v_kind := p_answer ->> 'kind';
  v_keys := ARRAY(SELECT k FROM jsonb_object_keys(p_answer) k ORDER BY k);
  IF v_kind = 'located' THEN
    RETURN (v_keys = ARRAY['h', 'kind', 'lat', 'lon', 'osm']
        AND app_private.sim_cache_is_real(p_answer -> 'lat', 47, 56)
        AND app_private.sim_cache_is_real(p_answer -> 'lon', 5, 16)
        AND (jsonb_typeof(p_answer -> 'osm') = 'null'
             OR (jsonb_typeof(p_answer -> 'osm') = 'string'
                 AND (p_answer ->> 'osm') ~ '^[a-z]+/[0-9]{1,20}$'))) IS TRUE;
  ELSIF v_kind = 'unlocated' THEN
    RETURN (v_keys = ARRAY['h', 'kind', 'reason']
        AND jsonb_typeof(p_answer -> 'reason') = 'string'
        AND (p_answer ->> 'reason') IN ('not_found', 'too_coarse', 'postcode_mismatch', 'ambiguous')) IS TRUE;
  END IF;
  RETURN false;
END $$;

-- ─── the purge ──────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.sim_cache_purge_if_due()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_limit constant integer := 20000;
  v_done  date;
  v_n     integer;
  v_hit   boolean := false;
BEGIN
  INSERT INTO app_private.sim_cache_purge_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  -- A purge already running in another transaction holds the row: skip.
  SELECT s.last_done_on INTO v_done
    FROM app_private.sim_cache_purge_state s WHERE s.id = 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_done IS NOT DISTINCT FROM current_date THEN RETURN; END IF;

  -- 1. Rows of a version that is not the newest of its cache.
  DELETE FROM app_private.sim_route_legs WHERE ctid IN (
    SELECT l.ctid FROM app_private.sim_route_legs l
      JOIN app_private.sim_cache_versions v ON v.id = l.version_id
     WHERE v.id IS DISTINCT FROM (SELECT n.id FROM app_private.sim_cache_versions n
                                   WHERE n.cache = v.cache ORDER BY n.created_at DESC, n.id DESC LIMIT 1)
     LIMIT c_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_hit := v_hit OR v_n >= c_limit;
  DELETE FROM app_private.sim_geocode_answers WHERE ctid IN (
    SELECT g.ctid FROM app_private.sim_geocode_answers g
      JOIN app_private.sim_cache_versions v ON v.id = g.version_id
     WHERE v.id IS DISTINCT FROM (SELECT n.id FROM app_private.sim_cache_versions n
                                   WHERE n.cache = v.cache ORDER BY n.created_at DESC, n.id DESC LIMIT 1)
     LIMIT c_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_hit := v_hit OR v_n >= c_limit;

  -- 2. Rows unused for 90 days.
  DELETE FROM app_private.sim_route_legs WHERE ctid IN (
    SELECT l.ctid FROM app_private.sim_route_legs l
     WHERE l.last_used_on < current_date - 90 LIMIT c_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_hit := v_hit OR v_n >= c_limit;
  DELETE FROM app_private.sim_geocode_answers WHERE ctid IN (
    SELECT g.ctid FROM app_private.sim_geocode_answers g
     WHERE g.last_used_on < current_date - 90 LIMIT c_limit);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_hit := v_hit OR v_n >= c_limit;

  -- 3. An older version with nothing left.
  DELETE FROM app_private.sim_cache_versions v
   WHERE v.id IS DISTINCT FROM (SELECT n.id FROM app_private.sim_cache_versions n
                                 WHERE n.cache = v.cache ORDER BY n.created_at DESC, n.id DESC LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM app_private.sim_route_legs l WHERE l.version_id = v.id)
     AND NOT EXISTS (SELECT 1 FROM app_private.sim_geocode_answers g WHERE g.version_id = v.id);

  -- A statement that hit its limit leaves the day open for the next store.
  IF NOT v_hit THEN
    UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date WHERE id = 1;
  END IF;
END $$;

/* What the two store RPCs call. A purge that fails never takes the store with it,
   and that includes a statement timeout: WHEN OTHERS does not match
   query_canceled, so it is named, or a timeout inside the purge would fail the
   store. A purge that failed is not tried again the same day, or every store
   that day would pay for it again; the next day starts it over. Trapping
   query_canceled also swallows a cancel aimed at the store itself, which then
   finishes: what it stored is a correct engine answer either way. */
CREATE OR REPLACE FUNCTION app_private.sim_cache_purge_guarded()
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  BEGIN
    PERFORM app_private.sim_cache_purge_if_due();
  EXCEPTION WHEN query_canceled OR OTHERS THEN
    BEGIN
      -- the failed attempt's row lock went with its subtransaction
      PERFORM 1 FROM app_private.sim_cache_purge_state s WHERE s.id = 1 FOR UPDATE SKIP LOCKED;
      IF FOUND THEN
        UPDATE app_private.sim_cache_purge_state SET last_done_on = current_date WHERE id = 1;
      END IF;
    EXCEPTION WHEN query_canceled OR OTHERS THEN
      NULL;
    END;
  END;
END $$;

REVOKE ALL ON FUNCTION
  app_private.sim_cache_is_int(jsonb, numeric, numeric),
  app_private.sim_cache_is_real(jsonb, numeric, numeric),
  app_private.sim_route_key_ok(jsonb),
  app_private.sim_route_leg_ok(jsonb),
  app_private.sim_geocode_hash_ok(jsonb),
  app_private.sim_geocode_answer_ok(jsonb),
  app_private.sim_cache_purge_if_due(),
  app_private.sim_cache_purge_guarded()
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── the four RPCs ──────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.sim_route_legs_lookup(p_label text, p_keys jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
-- float8 becomes jsonb through the float output function, which honours the
-- session's extra_float_digits: at 0 a figure loses its last digits. Pinned
-- here, a lookup returns the stored double exactly whatever the caller set.
SET extra_float_digits = 3
AS $$
DECLARE
  v_version bigint;
  v_hits    jsonb;
BEGIN
  IF (p_label IS NOT NULL AND char_length(p_label) BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'sim_route_legs_lookup: invalid label' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_keys) IS DISTINCT FROM 'array' OR jsonb_array_length(p_keys) > 2000 THEN
    RAISE EXCEPTION 'sim_route_legs_lookup: keys must be an array of at most 2000' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_keys) e WHERE NOT app_private.sim_route_key_ok(e)) THEN
    RAISE EXCEPTION 'sim_route_legs_lookup: invalid key' USING ERRCODE = '22023';
  END IF;

  SELECT v.id INTO v_version FROM app_private.sim_cache_versions v
   WHERE v.cache = 'route' AND v.label = p_label;
  IF v_version IS NULL OR jsonb_array_length(p_keys) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'hits', '[]'::jsonb);
  END IF;

  WITH k AS (
    SELECT (t.ord - 1)::int AS idx,
           (t.e ->> 0)::int AS fl, (t.e ->> 1)::int AS fa, (t.e ->> 2)::int AS tl, (t.e ->> 3)::int AS ta
      FROM jsonb_array_elements(p_keys) WITH ORDINALITY t(e, ord)
  ), h AS (
    SELECT k.idx, l.duration_s, l.distance_m, l.snap_from_m, l.snap_to_m,
           k.fl, k.fa, k.tl, k.ta
      FROM k JOIN app_private.sim_route_legs l
        ON l.version_id = v_version AND l.from_lon = k.fl AND l.from_lat = k.fa
       AND l.to_lon = k.tl AND l.to_lat = k.ta
     WHERE l.computed_at > now() - interval '90 days'
  ), bump AS (
    UPDATE app_private.sim_route_legs l SET last_used_on = current_date
      FROM (SELECT DISTINCT fl, fa, tl, ta FROM h) d
     WHERE l.version_id = v_version AND l.from_lon = d.fl AND l.from_lat = d.fa
       AND l.to_lon = d.tl AND l.to_lat = d.ta AND l.last_used_on < current_date
    RETURNING 1
  )
  SELECT coalesce(jsonb_agg(jsonb_build_array(h.idx, h.duration_s, h.distance_m, h.snap_from_m, h.snap_to_m)
                            ORDER BY h.idx), '[]'::jsonb)
    INTO v_hits FROM h;

  UPDATE app_private.sim_cache_versions SET last_used_on = current_date
   WHERE id = v_version AND last_used_on < current_date;

  RETURN jsonb_build_object('ok', true, 'hits', v_hits);
END $$;

CREATE OR REPLACE FUNCTION public.sim_route_legs_store(p_label text, p_legs jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_version bigint;
  v_stored  integer;
  v_diff    integer;
BEGIN
  IF (p_label IS NOT NULL AND char_length(p_label) BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'sim_route_legs_store: invalid label' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_legs) IS DISTINCT FROM 'array' OR jsonb_array_length(p_legs) > 2000 THEN
    RAISE EXCEPTION 'sim_route_legs_store: legs must be an array of at most 2000' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_legs) e WHERE NOT app_private.sim_route_leg_ok(e)) THEN
    RAISE EXCEPTION 'sim_route_legs_store: invalid leg' USING ERRCODE = '22023';
  END IF;

  INSERT INTO app_private.sim_cache_versions (cache, label) VALUES ('route', p_label)
  ON CONFLICT (cache, label) DO UPDATE SET last_used_on = current_date
  RETURNING id INTO v_version;

  WITH incoming AS (
    SELECT DISTINCT ON (s.fl, s.fa, s.tl, s.ta) s.fl, s.fa, s.tl, s.ta, s.dur, s.dist, s.sf, s.st
      FROM (SELECT t.ord,
                   (t.e ->> 0)::int AS fl, (t.e ->> 1)::int AS fa, (t.e ->> 2)::int AS tl, (t.e ->> 3)::int AS ta,
                   (t.e ->> 4)::float8 AS dur, (t.e ->> 5)::float8 AS dist,
                   (t.e ->> 6)::float8 AS sf, (t.e ->> 7)::float8 AS st
              FROM jsonb_array_elements(p_legs) WITH ORDINALITY t(e, ord)) s
     ORDER BY s.fl, s.fa, s.tl, s.ta, s.ord
  ), differing AS (
    SELECT count(*) AS n
      FROM incoming i JOIN app_private.sim_route_legs l
        ON l.version_id = v_version AND l.from_lon = i.fl AND l.from_lat = i.fa
       AND l.to_lon = i.tl AND l.to_lat = i.ta
     WHERE l.computed_at > now() - interval '90 days'
       AND (l.duration_s, l.distance_m, l.snap_from_m, l.snap_to_m)
           IS DISTINCT FROM (i.dur, i.dist, i.sf, i.st)
  ), written AS (
    INSERT INTO app_private.sim_route_legs AS l
      (version_id, from_lon, from_lat, to_lon, to_lat, duration_s, distance_m, snap_from_m, snap_to_m)
    SELECT v_version, i.fl, i.fa, i.tl, i.ta, i.dur, i.dist, i.sf, i.st FROM incoming i
    ON CONFLICT (version_id, from_lon, from_lat, to_lon, to_lat) DO UPDATE
      SET duration_s = EXCLUDED.duration_s, distance_m = EXCLUDED.distance_m,
          snap_from_m = EXCLUDED.snap_from_m, snap_to_m = EXCLUDED.snap_to_m,
          computed_at = now(), last_used_on = current_date
      WHERE l.computed_at <= now() - interval '90 days'
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM written), (SELECT n FROM differing) INTO v_stored, v_diff;

  -- A purge that fails, or runs out of time, never takes the store with it.
  PERFORM app_private.sim_cache_purge_guarded();

  RETURN jsonb_build_object('ok', true, 'stored', v_stored, 'differing', v_diff);
END $$;

CREATE OR REPLACE FUNCTION public.sim_geocode_lookup(p_label text, p_hashes jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
-- float8 becomes jsonb through the float output function, which honours the
-- session's extra_float_digits: at 0 a figure loses its last digits. Pinned
-- here, a lookup returns the stored double exactly whatever the caller set.
SET extra_float_digits = 3
AS $$
DECLARE
  v_version bigint;
  v_hits    jsonb;
BEGIN
  IF (p_label IS NOT NULL AND char_length(p_label) BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'sim_geocode_lookup: invalid label' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_hashes) IS DISTINCT FROM 'array' OR jsonb_array_length(p_hashes) > 50 THEN
    RAISE EXCEPTION 'sim_geocode_lookup: hashes must be an array of at most 50' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_hashes) e WHERE NOT app_private.sim_geocode_hash_ok(e)) THEN
    RAISE EXCEPTION 'sim_geocode_lookup: invalid hash' USING ERRCODE = '22023';
  END IF;

  SELECT v.id INTO v_version FROM app_private.sim_cache_versions v
   WHERE v.cache = 'geocode' AND v.label = p_label;
  IF v_version IS NULL OR jsonb_array_length(p_hashes) = 0 THEN
    RETURN jsonb_build_object('ok', true, 'hits', '[]'::jsonb);
  END IF;

  WITH k AS (
    SELECT (t.ord - 1)::int AS idx, decode(t.e #>> '{}', 'hex') AS qh
      FROM jsonb_array_elements(p_hashes) WITH ORDINALITY t(e, ord)
  ), h AS (
    SELECT k.idx, k.qh, g.kind, g.lat, g.lon, g.osm, g.reason
      FROM k JOIN app_private.sim_geocode_answers g
        ON g.version_id = v_version AND g.query_hash = k.qh
     WHERE g.computed_at > now() - interval '90 days'
  ), bump AS (
    UPDATE app_private.sim_geocode_answers g SET last_used_on = current_date
      FROM (SELECT DISTINCT qh FROM h) d
     WHERE g.version_id = v_version AND g.query_hash = d.qh AND g.last_used_on < current_date
    RETURNING 1
  )
  SELECT coalesce(jsonb_agg(
           CASE WHEN h.kind = 'located'
                THEN jsonb_build_object('i', h.idx, 'kind', 'located', 'lat', h.lat, 'lon', h.lon, 'osm', h.osm)
                ELSE jsonb_build_object('i', h.idx, 'kind', 'unlocated', 'reason', h.reason) END
           ORDER BY h.idx), '[]'::jsonb)
    INTO v_hits FROM h;

  UPDATE app_private.sim_cache_versions SET last_used_on = current_date
   WHERE id = v_version AND last_used_on < current_date;

  RETURN jsonb_build_object('ok', true, 'hits', v_hits);
END $$;

CREATE OR REPLACE FUNCTION public.sim_geocode_store(p_label text, p_answers jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_version bigint;
  v_stored  integer;
  v_diff    integer;
BEGIN
  IF (p_label IS NOT NULL AND char_length(p_label) BETWEEN 1 AND 200) IS NOT TRUE THEN
    RAISE EXCEPTION 'sim_geocode_store: invalid label' USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_answers) IS DISTINCT FROM 'array' OR jsonb_array_length(p_answers) > 50 THEN
    RAISE EXCEPTION 'sim_geocode_store: answers must be an array of at most 50' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_answers) e WHERE NOT app_private.sim_geocode_answer_ok(e)) THEN
    RAISE EXCEPTION 'sim_geocode_store: invalid answer' USING ERRCODE = '22023';
  END IF;

  INSERT INTO app_private.sim_cache_versions (cache, label) VALUES ('geocode', p_label)
  ON CONFLICT (cache, label) DO UPDATE SET last_used_on = current_date
  RETURNING id INTO v_version;

  WITH incoming AS (
    SELECT DISTINCT ON (s.qh) s.qh, s.kind, s.lat, s.lon, s.osm, s.reason
      FROM (SELECT t.ord, decode(t.e ->> 'h', 'hex') AS qh, t.e ->> 'kind' AS kind,
                   (t.e ->> 'lat')::float8 AS lat, (t.e ->> 'lon')::float8 AS lon,
                   t.e ->> 'osm' AS osm, t.e ->> 'reason' AS reason
              FROM jsonb_array_elements(p_answers) WITH ORDINALITY t(e, ord)) s
     ORDER BY s.qh, s.ord
  ), differing AS (
    SELECT count(*) AS n
      FROM incoming i JOIN app_private.sim_geocode_answers g
        ON g.version_id = v_version AND g.query_hash = i.qh
     WHERE g.computed_at > now() - interval '90 days'
       AND (g.kind, g.lat, g.lon, g.osm, g.reason)
           IS DISTINCT FROM (i.kind, i.lat, i.lon, i.osm, i.reason)
  ), written AS (
    INSERT INTO app_private.sim_geocode_answers AS g
      (version_id, query_hash, kind, lat, lon, osm, reason)
    SELECT v_version, i.qh, i.kind, i.lat, i.lon, i.osm, i.reason FROM incoming i
    ON CONFLICT (version_id, query_hash) DO UPDATE
      SET kind = EXCLUDED.kind, lat = EXCLUDED.lat, lon = EXCLUDED.lon,
          osm = EXCLUDED.osm, reason = EXCLUDED.reason,
          computed_at = now(), last_used_on = current_date
      WHERE g.computed_at <= now() - interval '90 days'
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM written), (SELECT n FROM differing) INTO v_stored, v_diff;

  PERFORM app_private.sim_cache_purge_guarded();

  RETURN jsonb_build_object('ok', true, 'stored', v_stored, 'differing', v_diff);
END $$;

REVOKE ALL ON FUNCTION
  public.sim_route_legs_lookup(text, jsonb),
  public.sim_route_legs_store(text, jsonb),
  public.sim_geocode_lookup(text, jsonb),
  public.sim_geocode_store(text, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.sim_route_legs_lookup(text, jsonb),
  public.sim_route_legs_store(text, jsonb),
  public.sim_geocode_lookup(text, jsonb),
  public.sim_geocode_store(text, jsonb)
  TO service_role;

-- ─── self-check: a release that loses one of these fails ────────────────────

DO $check$
DECLARE
  v_fn   text;
  v_role text;
  v_tbl  text;
  v_oid  oid;
  v_id   bigint;
BEGIN
  -- 1. The four RPCs: definer, pinned search_path, service role only.
  FOREACH v_fn IN ARRAY ARRAY[
    'public.sim_route_legs_lookup(text,jsonb)', 'public.sim_route_legs_store(text,jsonb)',
    'public.sim_geocode_lookup(text,jsonb)',    'public.sim_geocode_store(text,jsonb)'] LOOP
    v_oid := v_fn::regprocedure;
    IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_oid) THEN
      RAISE EXCEPTION 'sim cache self-check 1: % is not SECURITY DEFINER', v_fn;
    END IF;
    IF NOT coalesce((SELECT 'search_path=pg_catalog, public' = ANY (p.proconfig) FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      RAISE EXCEPTION 'sim cache self-check 1: % lacks its pinned search_path', v_fn;
    END IF;
    IF v_fn LIKE '%lookup%'
       AND NOT coalesce((SELECT 'extra_float_digits=3' = ANY (p.proconfig) FROM pg_proc p WHERE p.oid = v_oid), false) THEN
      RAISE EXCEPTION 'sim cache self-check 1: % lacks extra_float_digits = 3, so a figure could lose digits', v_fn;
    END IF;
    IF NOT has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'sim cache self-check 1: service_role cannot execute %', v_fn;
    END IF;
    IF has_function_privilege('anon', v_oid, 'EXECUTE') OR has_function_privilege('authenticated', v_oid, 'EXECUTE')
       OR NOT (SELECT NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                                   WHERE p.oid = v_oid AND a.grantee = 0)) THEN
      RAISE EXCEPTION 'sim cache self-check 1: % is executable by a role that must not call it', v_fn;
    END IF;
  END LOOP;

  -- 2. The purge and the argument helpers: no API role, and no PUBLIC.
  FOREACH v_fn IN ARRAY ARRAY[
    'app_private.sim_cache_purge_if_due()', 'app_private.sim_cache_purge_guarded()',
    'app_private.sim_cache_is_int(jsonb,numeric,numeric)',
    'app_private.sim_cache_is_real(jsonb,numeric,numeric)', 'app_private.sim_route_key_ok(jsonb)',
    'app_private.sim_route_leg_ok(jsonb)', 'app_private.sim_geocode_hash_ok(jsonb)',
    'app_private.sim_geocode_answer_ok(jsonb)'] LOOP
    v_oid := v_fn::regprocedure;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, v_oid, 'EXECUTE') THEN
        RAISE EXCEPTION 'sim cache self-check 2: % can execute %', v_role, v_fn;
      END IF;
    END LOOP;
    IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                WHERE p.oid = v_oid AND a.grantee = 0) THEN
      RAISE EXCEPTION 'sim cache self-check 2: % is executable by PUBLIC', v_fn;
    END IF;
  END LOOP;

  -- 2b. A store reaches the purge only through the guard, and the guard names
  --     query_canceled, which WHEN OTHERS does not match: a statement timeout
  --     inside the purge must not fail the store.
  FOREACH v_fn IN ARRAY ARRAY['public.sim_route_legs_store(text,jsonb)', 'public.sim_geocode_store(text,jsonb)'] LOOP
    IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = v_fn::regprocedure) LIKE '%sim_cache_purge_if_due%'
       OR (SELECT p.prosrc FROM pg_proc p WHERE p.oid = v_fn::regprocedure) NOT LIKE '%sim_cache_purge_guarded()%' THEN
      RAISE EXCEPTION 'sim cache self-check 2b: % must call the purge through sim_cache_purge_guarded()', v_fn;
    END IF;
  END LOOP;
  IF (SELECT p.prosrc FROM pg_proc p WHERE p.oid = 'app_private.sim_cache_purge_guarded()'::regprocedure)
     NOT LIKE '%WHEN query_canceled OR OTHERS%' THEN
    RAISE EXCEPTION 'sim cache self-check 2b: sim_cache_purge_guarded() does not trap query_canceled';
  END IF;

  -- 3. The schema and the four tables are unreachable for every API role.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_schema_privilege(v_role, 'app_private', 'USAGE') THEN
      RAISE EXCEPTION 'sim cache self-check 3: % has USAGE on app_private', v_role;
    END IF;
    FOREACH v_tbl IN ARRAY ARRAY['app_private.sim_cache_versions', 'app_private.sim_route_legs',
                                  'app_private.sim_geocode_answers', 'app_private.sim_cache_purge_state'] LOOP
      IF has_table_privilege(v_role, v_tbl, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
        RAISE EXCEPTION 'sim cache self-check 3: % holds a privilege on %', v_role, v_tbl;
      END IF;
    END LOOP;
  END LOOP;

  -- 4. The CHECKs are NULL-proof: each probe is a row they must refuse, and the
  --    last one a row they must accept, so no refusal is a malformed insert.
  INSERT INTO app_private.sim_cache_versions (cache, label) VALUES ('geocode', 'self-check probe')
  ON CONFLICT (cache, label) DO UPDATE SET last_used_on = current_date RETURNING id INTO v_id;
  BEGIN
    INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, lat, lon, osm, reason)
    VALUES (v_id, decode(repeat('ab', 32), 'hex'), 'located', NULL, 7.08, NULL, NULL);
    RAISE EXCEPTION 'sim cache self-check 4a: a located row without a latitude was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, lat, lon, osm, reason)
    VALUES (v_id, decode(repeat('ab', 32), 'hex'), 'unlocated', NULL, NULL, NULL, NULL);
    RAISE EXCEPTION 'sim cache self-check 4b: an unlocated row without a reason was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, lat, lon, osm, reason)
    VALUES (v_id, decode(repeat('ab', 32), 'hex'), 'unlocated', NULL, NULL, NULL, 'rate_limited');
    RAISE EXCEPTION 'sim cache self-check 4c: an infrastructure reason was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, lat, lon, osm, reason)
    VALUES (v_id, decode(repeat('ab', 32), 'hex'), 'located', 51.16, 7.08, 'way/12 ; drop', NULL);
    RAISE EXCEPTION 'sim cache self-check 4d: a malformed osm reference was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO app_private.sim_geocode_answers (version_id, query_hash, kind, lat, lon, osm, reason)
    VALUES (v_id, decode(repeat('ab', 32), 'hex'), 'located', 51.16, 7.08, 'way/12', NULL);
    RAISE EXCEPTION 'sim cache self-check 4e: probe accepted' USING ERRCODE = 'P0002';
  EXCEPTION WHEN SQLSTATE 'P0002' THEN NULL;
  END;
  BEGIN
    INSERT INTO app_private.sim_route_legs (version_id, from_lon, from_lat, to_lon, to_lat,
                                            duration_s, distance_m, snap_from_m, snap_to_m)
    VALUES (v_id, 7080000, 51160000, 7090000, 51170000, 'NaN'::float8, 1, 1, 1);
    RAISE EXCEPTION 'sim cache self-check 4f: a NaN duration was stored';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  DELETE FROM app_private.sim_cache_versions WHERE id = v_id;

  RAISE NOTICE 'sim shared routing cache self-check: passed';
END
$check$;
