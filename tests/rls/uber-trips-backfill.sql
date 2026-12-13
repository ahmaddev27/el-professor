/*
  The Uber trips backfill (migration 20261213160000).

  Runs after assertions.sql against the same throwaway database, as the owner.
  Every check raises on failure; a silent run is a pass. One transaction, rolled
  back at the end, so the files after it see only the migrations and the seeds.
  Every figure, name and address below is invented.

    1. shape       the two RPCs and the three constants, their grants, the pass column
    2. constants   the floor, the morning limit and the span, by value
    3. picker      the batch is anchored at the floor; a filled day is skipped (fill-only)
    4. guards      old days only: a window day, a pre-floor day, a bad morning, a NULL
    5. fill-only   a day that already holds a trip is not claimed
    6. limit       the morning limit parks a day; one morning fewer is claimed
    7. company     a company that may not be pulled gets no days and no claim
    8. pass        a direct run is a window row; a backfill claim writes a backfill row
    9. privilege   anon and authenticated may not call either RPC; service_role may

  DISCARD PLANS runs before every principal, as matrix.sql's guard does.
  This file sorts before uber-trips-pull.sql, so it defines its own helpers.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _btk_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'uber-trips-backfill: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'uber-trips-backfill: ok - %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _btk_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
END $$;

-- Runs one statement as one principal; returns `rows N`, or `ERR <sqlstate> <hint> <message>`.
CREATE OR REPLACE FUNCTION _btk_try(p_role text, p_user uuid, p_sql text) RETURNS text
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
  PERFORM _btk_reset();
  RETURN v_out;
END $$;

-- The SQLSTATE a statement raises as the owner, or 'ok'.
CREATE OR REPLACE FUNCTION _btk_state(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    RAISE EXCEPTION USING ERRCODE = 'ZZ007', MESSAGE = 'ok';
  EXCEPTION
    WHEN SQLSTATE 'ZZ007' THEN RETURN 'ok';
    WHEN OTHERS THEN RETURN SQLSTATE;
  END;
END $$;

-- One trip of Reidey's answer, with the 20 contract keys (copied from
-- uber-trips-pull.sql, which this file sorts before).
CREATE OR REPLACE FUNCTION _btk_trip(p_uuid text, p_status text, p_ordered text, p_started text, p_extra jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'uber_trip_uuid', p_uuid, 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123',
    'service_type', 'UberX', 'pickup_address', 'Musterstrasse 1, 12345 Musterstadt',
    'dropoff_address', 'Musterstrasse 2, 12345 Musterstadt', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', p_ordered, 'arrived_at',
    CASE WHEN p_started IS NULL THEN NULL ELSE to_char(p_started::timestamp + interval '20 minutes', 'YYYY-MM-DD HH24:MI:SS') END,
    'dispatched_at', to_char(p_ordered::timestamp + interval '1 minute', 'YYYY-MM-DD HH24:MI:SS'),
    'started_at', p_started, 'distance_km', 7.5, 'status', p_status,
    'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000) || p_extra;
$$;

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.uber_trip_backfill_days(uuid)',
    'public.uber_trip_backfill_claim(uuid, date, date)'] LOOP
    PERFORM _btk_ok('shape: ' || v_fn || ' is a definer for service_role only',
      to_regprocedure(v_fn) IS NOT NULL
      AND (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure(v_fn))
      AND has_function_privilege('service_role', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('anon', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('authenticated', to_regprocedure(v_fn), 'EXECUTE'));
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY[
    'app_private.uber_trip_backfill_floor()',
    'app_private.uber_trip_backfill_morning_limit()',
    'app_private.uber_trip_backfill_span()'] LOOP
    PERFORM _btk_ok('shape: no API role may reach ' || v_fn,
      NOT has_function_privilege('anon', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('authenticated', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('service_role', to_regprocedure(v_fn), 'EXECUTE'));
  END LOOP;

  PERFORM _btk_ok('shape: the run table carries a NOT NULL pass column defaulting to window',
    EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.uber_trip_pull_runs'::regclass
             AND a.attname = 'pass' AND a.attnotnull AND NOT a.attisdropped)
    AND coalesce((SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d
                   JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                  WHERE a.attrelid = 'public.uber_trip_pull_runs'::regclass AND a.attname = 'pass'), '')
        LIKE '%window%');
  PERFORM _btk_ok('shape: the pass CHECK constraint is present',
    EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.uber_trip_pull_runs'::regclass
             AND contype = 'c' AND conname = 'uber_trip_pull_runs_pass_check'));
  -- The window pull is untouched.
  PERFORM _btk_ok('shape: the window pull functions are still present',
    to_regprocedure('public.uber_trip_pull_claim(uuid, date, date)') IS NOT NULL
    AND to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)') IS NOT NULL);
END $$;

-- ─── 2. constants ─────────────────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _btk_ok('constants: the floor is 2026-09-01',
    app_private.uber_trip_backfill_floor() = DATE '2026-09-01');
  PERFORM _btk_ok('constants: the morning limit is 6',
    app_private.uber_trip_backfill_morning_limit() = 6);
  PERFORM _btk_ok('constants: the span is 7',
    app_private.uber_trip_backfill_span() = 7);
END $$;

-- ─── 3. picker ────────────────────────────────────────────────────────────────

-- Company A starts with no trip and no backfill run, so the oldest open day is
-- the floor and the batch is the floor and the six days after it. Filling one
-- of those days removes it without widening the window.
DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_days date[];
  r jsonb;
BEGIN
  -- The fixture clock must be well past the floor for the floor-anchored batch.
  PERFORM _btk_ok('picker precondition: today is well past the floor',
    v_today - 8 >= DATE '2026-09-07');

  v_days := public.uber_trip_backfill_days(co);
  PERFORM _btk_ok('picker: a clean company''s batch is the floor and the six days after',
    v_days = ARRAY[DATE '2026-09-01', DATE '2026-09-02', DATE '2026-09-03',
                   DATE '2026-09-04', DATE '2026-09-05', DATE '2026-09-06', DATE '2026-09-07']);

  -- Fill the third day of the batch through the real writer.
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-03', DATE '2026-09-03', ARRAY[DATE '2026-09-03'],
         jsonb_build_array(_btk_trip('a1111111-1111-4111-8111-111111111101', 'completed',
                                     '2026-09-03 10:00:00', '2026-09-03 10:05:00')));
  PERFORM _btk_ok('picker precondition: the writer filled 2026-09-03', (r ->> 'ok') = 'true');

  v_days := public.uber_trip_backfill_days(co);
  PERFORM _btk_ok('picker: a filled day is skipped, and the window is not widened for it',
    v_days = ARRAY[DATE '2026-09-01', DATE '2026-09-02', DATE '2026-09-04',
                   DATE '2026-09-05', DATE '2026-09-06', DATE '2026-09-07']);

  -- Backstop: whatever the batch, every day is open, old and within the span.
  PERFORM _btk_ok('picker: every returned day is an old open day within the span',
    (SELECT bool_and(
       d >= DATE '2026-09-01' AND d <= v_today - 8
       AND NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t WHERE t.company_id = co AND t.trip_date = d))
     FROM unnest(public.uber_trip_backfill_days(co)) d)
    AND array_length(public.uber_trip_backfill_days(co), 1) <= 7);
END $$;

-- ─── 4. guards ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
BEGIN
  PERFORM _btk_ok('guard: a window day (the seventh back) is refused as not an old day',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 7, v_today)) = '22023');
  PERFORM _btk_ok('guard: a day before the floor is refused',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, DATE '2026-08-31', v_today)) = '22023');
  PERFORM _btk_ok('guard: a morning two days back is refused',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 20, v_today - 2)) = '22023');
  PERFORM _btk_ok('guard: tomorrow is not a morning',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 20, v_today + 1)) = '22023');
  PERFORM _btk_ok('guard: a NULL argument is refused',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, NULL, %L)', co, v_today)) = '22023');
  PERFORM _btk_ok('guard control: an old day at the eighth morning back is accepted',
    _btk_state(format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 8, v_today)) = 'ok');
END $$;

-- ─── 5. fill-only in the claim ─────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
BEGIN
  -- 2026-09-03 was filled in section 3; it is an old day, so only fill-only can
  -- hold it. A control on the open day beside it proves the guards pass there.
  PERFORM _btk_ok('fill-only: a day that already holds a trip is not claimed',
    public.uber_trip_backfill_claim(co, DATE '2026-09-03', v_today) IS NULL);
  PERFORM _btk_ok('fill-only control: the open day beside it is claimed',
    public.uber_trip_backfill_claim(co, DATE '2026-09-02', v_today) IS NOT NULL);
END $$;

-- ─── 6. the morning limit ──────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_day   date := v_today - 40;
  i int;
BEGIN
  -- Five mornings have already attempted the day (distinct occurrences, none the
  -- morning under test). The sixth is still allowed.
  FOR i IN 2..6 LOOP
    INSERT INTO public.uber_trip_pull_runs (company_id, day_key, occurrence_day, pass)
    VALUES (co, v_day, v_today - i, 'backfill');
  END LOOP;
  PERFORM _btk_ok('limit control: five earlier mornings leave the day claimable',
    public.uber_trip_backfill_claim(co, v_day, v_today) IS NOT NULL);

  -- A sixth earlier morning reaches the limit; the morning under test is parked,
  -- and the picker no longer offers the day.
  INSERT INTO public.uber_trip_pull_runs (company_id, day_key, occurrence_day, pass)
  VALUES (co, v_day, v_today - 7, 'backfill');
  PERFORM _btk_ok('limit: six earlier mornings park the day (NULL)',
    public.uber_trip_backfill_claim(co, v_day, v_today) IS NULL);
END $$;

-- ─── 7. the company gate ───────────────────────────────────────────────────────

DO $$
DECLARE
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_absent constant uuid := '99999999-9999-4999-8999-999999999999';
BEGIN
  PERFORM _btk_ok('company: a company that may not be pulled gets no days',
    public.uber_trip_backfill_days(v_absent) = ARRAY[]::date[]);
  PERFORM _btk_ok('company: a company that may not be pulled is not claimed',
    public.uber_trip_backfill_claim(v_absent, v_today - 20, v_today) IS NULL);

  -- A real company turned inactive is refused the same way.
  UPDATE companies SET status = 'inactive' WHERE id = 'c0000000-0000-4000-8000-00000000000b';
  PERFORM _btk_ok('company: an inactive company gets no days',
    public.uber_trip_backfill_days('c0000000-0000-4000-8000-00000000000b') = ARRAY[]::date[]);
  PERFORM _btk_ok('company: an inactive company is not claimed',
    public.uber_trip_backfill_claim('c0000000-0000-4000-8000-00000000000b', v_today - 20, v_today) IS NULL);
END $$;

-- ─── 8. the pass column ────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_pass text;
  v_id uuid;
BEGIN
  -- A run written with no pass is a window row (the window claim names none).
  INSERT INTO public.uber_trip_pull_runs (company_id, day_key, occurrence_day)
  VALUES (co, DATE '2099-01-01', DATE '2099-01-02') RETURNING pass INTO v_pass;
  PERFORM _btk_ok('pass: a run written with no pass is a window row', v_pass = 'window');

  -- A backfill claim writes a backfill row.
  v_id := public.uber_trip_backfill_claim(co, v_today - 30, v_today);
  PERFORM _btk_ok('pass: a backfill claim returns an id', v_id IS NOT NULL);
  PERFORM _btk_ok('pass: a backfill claim writes a backfill row',
    (SELECT pass FROM public.uber_trip_pull_runs WHERE id = v_id) = 'backfill');
END $$;

-- ─── 9. privilege ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
BEGIN
  PERFORM _btk_ok('privilege: authenticated may not call the picker',
    _btk_try('authenticated', 'a0000000-0000-4000-8000-000000000001',
      format('SELECT public.uber_trip_backfill_days(%L)', co)) LIKE 'ERR 42501%');
  PERFORM _btk_ok('privilege: anon may not call the picker',
    _btk_try('anon', NULL, format('SELECT public.uber_trip_backfill_days(%L)', co)) LIKE 'ERR 42501%');
  PERFORM _btk_ok('privilege: service_role may call the picker',
    _btk_try('service_role', NULL, format('SELECT public.uber_trip_backfill_days(%L)', co)) = 'rows 1');

  PERFORM _btk_ok('privilege: authenticated may not call the claim',
    _btk_try('authenticated', 'a0000000-0000-4000-8000-000000000001',
      format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 15, v_today)) LIKE 'ERR 42501%');
  PERFORM _btk_ok('privilege: anon may not call the claim',
    _btk_try('anon', NULL, format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 15, v_today)) LIKE 'ERR 42501%');
  PERFORM _btk_ok('privilege: service_role may call the claim',
    _btk_try('service_role', NULL,
      format('SELECT public.uber_trip_backfill_claim(%L, %L, %L)', co, v_today - 15, v_today)) = 'rows 1');
END $$;

ROLLBACK;
