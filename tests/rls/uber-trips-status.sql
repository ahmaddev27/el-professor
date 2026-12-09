/*
  The Uber trips pull tolerates a wrong or unknown status (migration 20261209110000, brief 2a).

  Runs after uber-trips-pull.sql against the same throwaway database, as the owner. Every check
  raises on failure; a silent run is a pass. One transaction, rolled back at the end. Every
  figure, name and address below is invented.

    1. unknown   a status the pull does not know is stored for review, verbatim
    2. suspect   a cancellation with completion traces is flagged; each non-trace is not
    3. order     the review reasons in the importer's canonical order
    4. run row   rows_needs_review is the day's stored count, also on an unchanged morning
    5. append    the trips stay append-only, the review CHECK keeps its domain
    6. upload    the uploaded file's unknown row is accepted exactly as before

  DISCARD PLANS runs before every principal, as matrix.sql's guard does.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _utk_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'uber-trips-status: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'uber-trips-status: ok - %', p_desc;
END $$;

CREATE OR REPLACE FUNCTION _utk_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
END $$;

-- Runs one statement as one principal; returns `rows N`, or `ERR <sqlstate> <hint> <message>`.
CREATE OR REPLACE FUNCTION _utk_try(p_role text, p_user uuid, p_sql text) RETURNS text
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
  PERFORM _utk_reset();
  RETURN v_out;
END $$;

-- The SQLSTATE a statement raises as the owner, or 'ok'.
CREATE OR REPLACE FUNCTION _utk_state(p_sql text) RETURNS text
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

-- One trip of Reidey's answer, with the 20 contract keys.
CREATE OR REPLACE FUNCTION _utk_trip(p_uuid text, p_status text, p_ordered text, p_started text, p_extra jsonb DEFAULT '{}')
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

-- One trip the pull stored, by its id.
CREATE OR REPLACE FUNCTION _utk_row(p_uuid text) RETURNS public.fahrtenbuch_trips
LANGUAGE sql AS $$ SELECT t FROM public.fahrtenbuch_trips t WHERE t.uber_trip_uuid = p_uuid::uuid $$;

-- ─── 1. an unknown status ───────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-06';
  v_sql text := 'SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-07-06'', DATE ''2026-07-06'', ARRAY[DATE ''2026-07-06''], %L::jsonb)';
  r jsonb; v_t public.fahrtenbuch_trips;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-06', DATE '2026-07-06', ARRAY[DATE '2026-07-06'], jsonb_build_array(
    _utk_trip('11111111-1111-4111-8111-1111111111a1', 'refunded', d || ' 10:00:00', d || ' 10:05:00'),
    _utk_trip('11111111-1111-4111-8111-1111111111a2', 'completed', d || ' 11:00:00', d || ' 11:05:00'),
    _utk_trip('11111111-1111-4111-8111-1111111111a3', 'canceled', d || ' 12:00:00', d || ' 12:05:00')));
  PERFORM _utk_ok('unknown: the call is ok and imports three trips',
    (r ->> 'ok')::boolean AND r -> 'days' -> 0 ->> 'outcome' = 'imported' AND (r -> 'days' -> 0 ->> 'inserted')::int = 3);

  v_t := _utk_row('11111111-1111-4111-8111-1111111111a1');
  PERFORM _utk_ok('unknown: stored as unknown, not cancelled, for review, with exactly one reason',
    v_t.trip_status = 'unknown' AND NOT v_t.is_canceled AND v_t.needs_review
    AND v_t.review_reasons = ARRAY['unknown_status']::text[] AND v_t.plausibility_status = 'pending');
  PERFORM _utk_ok('unknown: the source word is kept verbatim in source_status and the raw record',
    v_t.source_status = 'refunded' AND v_t.raw_data_json ->> 'Fahrtstatus' = 'refunded'
    AND v_t.raw_data_json ->> 'uber_trip_status' = 'refunded');
  PERFORM _utk_ok('unknown: the clock times are read like a completed ride''s',
    v_t.start_at IS NOT NULL AND v_t.end_at IS NOT NULL AND v_t.start_time IS NOT NULL AND v_t.duration_minutes = 20);
  PERFORM _utk_ok('unknown: the money follows the payment',
    v_t.price_amount = 18.50 AND v_t.cash_amount = 18.50 AND v_t.online_amount = 0);

  v_t := _utk_row('11111111-1111-4111-8111-1111111111a2');
  PERFORM _utk_ok('unknown control: the completed ride beside it has no review and Abgeschlossen',
    v_t.trip_status = 'completed' AND NOT v_t.needs_review AND v_t.review_reasons = ARRAY[]::text[]
    AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Abgeschlossen' AND v_t.source_status = 'Abgeschlossen');

  v_t := _utk_row('11111111-1111-4111-8111-1111111111a3');
  PERFORM _utk_ok('unknown: a word that reads as cancelled elsewhere stays unknown here, never Storniert',
    v_t.trip_status = 'unknown' AND NOT v_t.is_canceled AND v_t.raw_data_json ->> 'Fahrtstatus' = 'canceled');

  PERFORM _utk_ok('unknown: service_role may call the writer with an unknown status',
    _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(
      _utk_trip('11111111-1111-4111-8111-1111111111a4', 'pending_review', d || ' 13:00:00', d || ' 13:05:00')))) = 'rows 1');

  PERFORM _utk_ok('unknown control: a blank status still breaks the contract',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b1', '   ', d || ' 10:00:00', d || ' 10:05:00')))) = '22023');
  PERFORM _utk_ok('unknown control: an empty status still breaks the contract',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b2', '', d || ' 10:00:00', d || ' 10:05:00')))) = '22023');
  PERFORM _utk_ok('unknown control: a 65-character status still breaks the contract',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b3', repeat('x', 65), d || ' 10:00:00', d || ' 10:05:00')))) = '22023');
  PERFORM _utk_ok('unknown control: a null status still breaks the contract',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b4', NULL, d || ' 10:00:00', d || ' 10:05:00')))) = '22023');
  PERFORM _utk_ok('unknown control: a numeric status still breaks the contract',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b5', 'x', d || ' 10:00:00', d || ' 10:05:00') || '{"status": 7}'))) = '22023');
  PERFORM _utk_ok('unknown control: exactly 64 characters is a status',
    _utk_state(format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-1111111111b6', repeat('x', 64), d || ' 14:00:00', d || ' 14:05:00')))) = 'ok');
  PERFORM _utk_ok('unknown: the refused calls wrote none of their trips',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid::text LIKE '11111111-1111-4111-8111-1111111111b%'
                  AND uber_trip_uuid::text <> '11111111-1111-4111-8111-1111111111b6'));
END $$;

-- ─── 2. a suspect cancellation ──────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-07';
  v_t public.fahrtenbuch_trips;
  r jsonb;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-07', DATE '2026-07-07', ARRAY[DATE '2026-07-07'], jsonb_build_array(
    -- flagged
    _utk_trip('22222222-2222-4222-8222-2222222222a1', 'rider_cancelled', d || ' 08:00:00', d || ' 08:05:00', '{"fare_cents": 0, "distance_km": null}'),
    _utk_trip('22222222-2222-4222-8222-2222222222a2', 'driver_cancelled', d || ' 09:00:00', NULL, '{"fare_cents": 900, "distance_km": 3.2}'),
    -- not flagged
    _utk_trip('22222222-2222-4222-8222-2222222222c1', 'rider_cancelled', d || ' 10:00:00', NULL, '{"fare_cents": 500, "distance_km": null}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c2', 'rider_cancelled', d || ' 11:00:00', NULL, '{"fare_cents": null, "distance_km": 4.1}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c3', 'driver_cancelled', d || ' 12:00:00', d || ' 12:05:00', '{"arrived_at": null, "fare_cents": 0, "distance_km": null}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c4', 'driver_cancelled', d || ' 13:00:00', NULL, '{"fare_cents": 0, "distance_km": 5.5}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c5', 'driver_cancelled', d || ' 14:00:00', NULL, '{"arrived_at": "2026-07-07 14:30:00", "fare_cents": 0, "distance_km": null}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c6', 'rider_cancelled', d || ' 15:00:00', NULL, '{"fare_cents": null, "distance_km": null}'),
    _utk_trip('22222222-2222-4222-8222-2222222222c7', 'completed', d || ' 16:00:00', d || ' 16:05:00')));
  PERFORM _utk_ok('suspect: the call imports all nine', (r -> 'days' -> 0 ->> 'inserted')::int = 9);

  v_t := _utk_row('22222222-2222-4222-8222-2222222222a1');
  PERFORM _utk_ok('suspect: both times flag the cancellation, still stored as cancelled',
    v_t.review_reasons = ARRAY['status_suspect']::text[] AND v_t.needs_review AND v_t.is_canceled
    AND v_t.trip_status = 'cancelled' AND v_t.plausibility_status = 'canceled'
    AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert' AND v_t.source_status = 'Storniert');
  PERFORM _utk_ok('suspect: the clock columns stay empty and the money zero, the raw record keeps the payload''s times',
    v_t.start_time IS NULL AND v_t.end_time IS NULL AND v_t.start_at IS NULL
    AND v_t.cash_amount = 0 AND v_t.online_amount = 0);
  v_t := _utk_row('22222222-2222-4222-8222-2222222222a2');
  PERFORM _utk_ok('suspect: a fare and a distance flag it with no times',
    v_t.review_reasons = ARRAY['status_suspect']::text[] AND v_t.needs_review AND v_t.is_canceled AND v_t.trip_status = 'cancelled');

  PERFORM _utk_ok('suspect control: a fee alone is not a trace',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] AND is_canceled FROM _utk_row('22222222-2222-4222-8222-2222222222c1')));
  PERFORM _utk_ok('suspect control: a distance alone is not a trace',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] FROM _utk_row('22222222-2222-4222-8222-2222222222c2')));
  PERFORM _utk_ok('suspect control: one time alone is not a trace',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] FROM _utk_row('22222222-2222-4222-8222-2222222222c3')));
  PERFORM _utk_ok('suspect control: fare 0 with a distance is not a trace',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] FROM _utk_row('22222222-2222-4222-8222-2222222222c4')));
  PERFORM _utk_ok('suspect control: the other single time is not a trace either',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] FROM _utk_row('22222222-2222-4222-8222-2222222222c5')));
  PERFORM _utk_ok('suspect control: a bare cancellation keeps needs_review exactly as before',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] AND is_canceled FROM _utk_row('22222222-2222-4222-8222-2222222222c6')));
  PERFORM _utk_ok('suspect control: a completed ride is not flagged',
    (SELECT NOT needs_review AND review_reasons = ARRAY[]::text[] AND trip_status = 'completed' FROM _utk_row('22222222-2222-4222-8222-2222222222c7')));
  PERFORM _utk_ok('suspect: every cancelled ride is still is_canceled, none became counted',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid::text LIKE '22222222-2222-4222-8222-2222222222%'
        AND trip_status = 'cancelled' AND NOT is_canceled));
  PERFORM _utk_ok('suspect rule: the helper is not executable by the API roles',
    NOT has_function_privilege('authenticated', 'app_private.uber_trip_status_suspect(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'app_private.uber_trip_status_suspect(jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'app_private.uber_trip_status_suspect(jsonb)', 'EXECUTE'));
END $$;

-- ─── 3. the reasons in canonical order ──────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-08';
  r jsonb;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-08', DATE '2026-07-08', ARRAY[DATE '2026-07-08'], jsonb_build_array(
    _utk_trip('33333333-3333-4333-8333-3333333333a1', 'rider_cancelled', d || ' 08:00:00', d || ' 08:05:00',
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('33333333-3333-4333-8333-3333333333a2', 'refunded', d || ' 09:00:00', NULL,
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('33333333-3333-4333-8333-3333333333a3', 'completed', d || ' 10:00:00', NULL,
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('33333333-3333-4333-8333-3333333333a4', 'completed', d || ' 11:00:00', d || ' 11:30:00',
              '{"arrived_at": "2026-07-08 11:10:00"}')));
  PERFORM _utk_ok('order: a suspect cancellation with no driver lists missing_driver, then status_suspect',
    (SELECT review_reasons FROM _utk_row('33333333-3333-4333-8333-3333333333a1')) = ARRAY['missing_driver', 'status_suspect']::text[]);
  PERFORM _utk_ok('order: an unknown ride with no driver and no start lists the importer''s order',
    (SELECT review_reasons FROM _utk_row('33333333-3333-4333-8333-3333333333a2'))
      = ARRAY['missing_start', 'missing_end', 'missing_driver', 'unknown_status']::text[]);
  PERFORM _utk_ok('order: a completed ride with no driver and no start is in the same canonical order',
    (SELECT review_reasons FROM _utk_row('33333333-3333-4333-8333-3333333333a3'))
      = ARRAY['missing_start', 'missing_end', 'missing_driver']::text[]);
  PERFORM _utk_ok('order: every stored reason list of a pulled trip is in REVIEW_REASONS order',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips t WHERE t.uber_trip_uuid IS NOT NULL AND t.review_reasons <> (
      SELECT coalesce(array_agg(x ORDER BY array_position(
        ARRAY['missing_trip_date', 'missing_start', 'unreadable_start', 'missing_end', 'unreadable_end', 'end_before_start',
              'missing_driver', 'unknown_status', 'unreadable_order_transmission', 'status_suspect'], x)), ARRAY[]::text[])
        FROM unnest(t.review_reasons) x)));
END $$;

-- ─── 4. the run row ─────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_review date := v_today - 3;
  v_clean  date := v_today - 4;
  v_run uuid; v_run2 uuid; v_run3 uuid; r jsonb; v_n int; v_trips jsonb;
BEGIN
  v_trips := jsonb_build_array(
    _utk_trip('44444444-4444-4444-8444-4444444444a1', 'refunded', v_review || ' 10:00:00', v_review || ' 10:05:00'),
    _utk_trip('44444444-4444-4444-8444-4444444444a2', 'completed', v_review || ' 11:00:00', v_review || ' 11:05:00'),
    _utk_trip('44444444-4444-4444-8444-4444444444a3', 'completed', v_review || ' 12:00:00', v_review || ' 12:05:00',
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('44444444-4444-4444-8444-4444444444a4', 'rider_cancelled', v_review || ' 13:00:00', v_review || ' 13:05:00'));

  v_run := public.uber_trip_pull_claim(co, v_review, v_today - 1);
  r := public.fahrtenbuch_uber_trips_apply(co, v_review, v_review, ARRAY[v_review], v_trips);
  v_n := (r -> 'days' -> 0 ->> 'needs_review')::int;
  PERFORM _utk_ok('run row: the day entry counts the unknown ride, the one with no driver and the suspect cancellation', v_n = 3);
  PERFORM _utk_ok('run row: the count is the stored day''s needs_review trips, whatever the reason',
    v_n = (SELECT count(*) FROM fahrtenbuch_trips WHERE company_id = co AND trip_date = v_review
             AND uber_trip_uuid IS NOT NULL AND needs_review));
  PERFORM public.uber_trip_pull_settle(v_run, 'imported', NULL, (r -> 'days' -> 0 ->> 'inserted')::int, 0, 0, NULL, v_n);
  PERFORM _utk_ok('run row: the settle stores it',
    (SELECT rows_needs_review = 3 AND rows_inserted = 4 AND outcome = 'imported' FROM uber_trip_pull_runs WHERE id = v_run));

  v_run2 := public.uber_trip_pull_claim(co, v_review, v_today);
  r := public.fahrtenbuch_uber_trips_apply(co, v_review, v_review, ARRAY[v_review], v_trips);
  PERFORM _utk_ok('run row: the second morning is unchanged and inserts nothing',
    r -> 'days' -> 0 ->> 'outcome' = 'unchanged' AND (r -> 'days' -> 0 ->> 'inserted')::int = 0);
  PERFORM public.uber_trip_pull_settle(v_run2, 'unchanged', NULL, 0, 0, (r -> 'days' -> 0 ->> 'unchanged')::int, NULL,
                                       (r -> 'days' -> 0 ->> 'needs_review')::int);
  PERFORM _utk_ok('run row: the unchanged morning stores the same count of the stored day, not the inserts',
    (SELECT rows_needs_review = 3 AND rows_inserted = 0 FROM uber_trip_pull_runs WHERE id = v_run2));

  v_run3 := public.uber_trip_pull_claim(co, v_clean, v_today - 1);
  r := public.fahrtenbuch_uber_trips_apply(co, v_clean, v_clean, ARRAY[v_clean], jsonb_build_array(
    _utk_trip('44444444-4444-4444-8444-4444444444b1', 'completed', v_clean || ' 10:00:00', v_clean || ' 10:05:00')));
  PERFORM _utk_ok('run row control: a day whose trips all pass reports 0',
    (r -> 'days' -> 0 ->> 'needs_review')::int = 0);
  PERFORM public.uber_trip_pull_settle(v_run3, 'imported', NULL, 1, 0, 0, NULL, (r -> 'days' -> 0 ->> 'needs_review')::int);
  PERFORM _utk_ok('run row control: and the run row stores 0',
    (SELECT rows_needs_review = 0 FROM uber_trip_pull_runs WHERE id = v_run3));
END $$;

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_run uuid; v_def text;
BEGIN
  v_run := public.uber_trip_pull_claim(co, v_today - 5, v_today - 1);
  PERFORM _utk_ok('settle: a negative review count is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, NULL, -1)', v_run)) = '22023');
  PERFORM _utk_ok('settle: the refusal settled nothing', (SELECT outcome IS NULL FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('settle control: a call without the eighth argument works',
    public.uber_trip_pull_settle(p_run_id => v_run, p_outcome => 'failed', p_detail => NULL, p_inserted => 0,
                                 p_seen_changed => 0, p_unchanged => 0, p_held_back => NULL));
  PERFORM _utk_ok('settle control: and it stores 0',
    (SELECT rows_needs_review = 0 AND outcome = 'failed' FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('settle: exactly one overload exists, with eight arguments',
    (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'uber_trip_pull_settle') = 1
    AND to_regprocedure('public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)') IS NOT NULL);
  PERFORM _utk_ok('settle: authenticated and anon may not call it',
    _utk_try('authenticated', 'a0000000-0000-4000-8000-000000000001',
      format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, NULL, 1)', v_run)) LIKE 'ERR 42501%'
    AND _utk_try('anon', NULL, format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, NULL, 1)', v_run)) LIKE 'ERR 42501%');
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.uber_trip_pull_runs'::regclass AND conname = 'uber_trip_pull_runs_outcome_check';
  PERFORM _utk_ok('run table: the outcome list is still the fourteen codes',
    (SELECT count(*) FROM regexp_matches(v_def, '''[a-z_]+''::text', 'g')) = 14 AND v_def NOT LIKE '%needs_review%');
  PERFORM _utk_ok('run table: the new column refuses a negative value',
    _utk_state(format('UPDATE uber_trip_pull_runs SET rows_needs_review = -1 WHERE id = %L', v_run)) = '23514');
  PERFORM _utk_ok('run table: the new column is a plain integer and no json column was added',
    (SELECT data_type = 'integer' AND is_nullable = 'NO' FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'uber_trip_pull_runs' AND column_name = 'rows_needs_review')
    AND (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'uber_trip_pull_runs' AND data_type IN ('json', 'jsonb')) = 1);
END $$;

-- ─── 5. append-only, unchanged ──────────────────────────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co  constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_imp uuid := (SELECT id FROM fahrtenbuch_imports WHERE company_id = co AND source = 'uber_pull' AND month = 7 AND year = 2026);
  v_up uuid;
  v_cd text := pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conrelid = 'public.fahrtenbuch_trips'::regclass
                                       AND conname = 'fahrtenbuch_trips_review_check'));
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source)
  VALUES (co, 10, 2026, 'review.xlsx', adm, 'upload') RETURNING id INTO v_up;
  PERFORM _utk_ok('append-only: a pull import exists for the month', v_imp IS NOT NULL);
  PERFORM _utk_ok('append-only: the trips table has select, insert and delete policies and no update policy',
    (SELECT array_agg(polcmd::text ORDER BY polcmd::text) FROM pg_policy WHERE polrelid = 'public.fahrtenbuch_trips'::regclass)
      = ARRAY['a', 'd', 'r']::text[]);
  PERFORM _utk_ok('append-only: the review reasons of a stored trip cannot change, even for the owner',
    _utk_state('UPDATE fahrtenbuch_trips SET review_reasons = ARRAY[]::text[], needs_review = false WHERE uber_trip_uuid IS NOT NULL') = 'P0001');
  PERFORM _utk_ok('append-only: a client updating the review reasons changes no row (no update policy)',
    _utk_try('authenticated', adm, 'UPDATE fahrtenbuch_trips SET review_reasons = ARRAY[]::text[], needs_review = false WHERE uber_trip_uuid IS NOT NULL') = 'rows 0');
  PERFORM _utk_ok('append-only: the trip status of a stored trip cannot change, even for the owner',
    _utk_state('UPDATE fahrtenbuch_trips SET trip_status = ''completed'' WHERE trip_status = ''unknown'' AND uber_trip_uuid IS NOT NULL') = 'P0001');
  PERFORM _utk_ok('append-only: a client updating the trip status changes no row (no update policy)',
    _utk_try('authenticated', adm, 'UPDATE fahrtenbuch_trips SET trip_status = ''completed'' WHERE trip_status = ''unknown'' AND uber_trip_uuid IS NOT NULL') = 'rows 0');
  PERFORM _utk_ok('append-only: a client still cannot insert a pulled trip',
    _utk_try('authenticated', adm, format(
      'INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, uber_trip_uuid) VALUES (%L, %L, DATE ''2026-09-01'', ''x'', ''x'', gen_random_uuid())',
      co, v_imp)) LIKE 'ERR 42501 pull_trip_refused %');
  PERFORM _utk_ok('append-only control: the assignment note can still change',
    _utk_state('UPDATE fahrtenbuch_trips SET assignment_note = ''n'' WHERE uber_trip_uuid IS NOT NULL') = 'ok');

  PERFORM _utk_ok('review check: ten reasons are admitted, status_suspect among them',
    v_cd LIKE '%status_suspect%' AND (SELECT count(*) FROM regexp_matches(v_cd, '''[a-z_]+''::text', 'g')) = 10);
  PERFORM _utk_ok('review check: needs_review true with an empty list is refused, by name',
    _utk_try('authenticated', adm, format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, needs_review, review_reasons) VALUES (%L, %L, DATE ''2026-09-03'', ''x'', ''x'', true, ARRAY[]::text[])', co, v_up))
      LIKE 'ERR 23514 % violates check constraint "fahrtenbuch_trips_review_check"');
  PERFORM _utk_ok('review check: an unknown reason is refused',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, needs_review, review_reasons) VALUES (%L, %L, DATE ''2026-09-03'', ''x'', ''x'', true, ARRAY[''bogus''])', co, v_up)) = '23514');
END $$;

-- ─── 6. the uploaded file's unknown row, unchanged ──────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co  constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_up uuid;
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source)
  VALUES (co, 9, 2026, 'status.xlsx', adm, 'upload') RETURNING id INTO v_up;
  PERFORM _utk_ok('upload: the importer''s unknown row is accepted as it always was',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, trip_status, needs_review, review_reasons) VALUES (%L, %L, DATE ''2026-09-04'', ''x'', ''x'', ''unknown'', true, ARRAY[''unknown_status''])', co, v_up)) = 'ok');
  PERFORM _utk_ok('upload: the shared domain admits status_suspect (the importer never writes it)',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, needs_review, review_reasons) VALUES (%L, %L, DATE ''2026-09-05'', ''x'', ''x'', true, ARRAY[''status_suspect''])', co, v_up)) = 'ok');
  PERFORM _utk_ok('upload control: an unknown trip status with is_canceled true is still refused by its CHECK',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, trip_status, is_canceled) VALUES (%L, %L, DATE ''2026-09-06'', ''x'', ''x'', ''unknown'', true)', co, v_up)) = '23514');
END $$;

ROLLBACK;
