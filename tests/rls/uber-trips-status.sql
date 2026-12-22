/*
  The Uber trips pull stores only a status Uber gave it, through a rule (migration 20261209120000,
  brief 2c, replacing 2a's unknown arm).

  Runs after uber-trips-pull.sql against the same throwaway database, as the owner. Every check
  raises on failure; a silent run is a pass. One transaction, rolled back at the end. Every
  figure, name and address below is invented.

    1. vocabulary  a status without a rule: 22023 with the hint unknown_status, nothing stored
    2. contract    a broken status beside it: 22023 with no hint, the contract failure wins
    3. ruled       the edge removes a held day; the others store, with the right words
    4. no unknown  no pulled row can be unknown or carry unknown_status; control: the guard fails
    5. suspect     a cancellation with completion traces is flagged; each non-trace is not
    6. order       the review reasons in the importer's canonical order
    7. run row     rows_needs_review is the day's stored count, also on an unchanged morning
    8. claim       a day settled unknown_status is claimed again the same morning, with the count reset
    9. outcomes    the outcome CHECK holds the fifteen; one settle overload
   10. append      the trips stay append-only, the review CHECK keeps its domain
   11. upload      the uploaded file's unknown row is accepted exactly as before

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

-- A refusal with SQLSTATE 22023 and no hint (the hint is empty or absent).
CREATE OR REPLACE FUNCTION _utk_nohint(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT p LIKE 'ERR 22023 %' AND p NOT LIKE 'ERR 22023 unknown_status %' $$;

-- ─── 1. a status without a rule, and 2. a broken contract ─────────────────

CREATE OR REPLACE FUNCTION _utk_counts(p_co uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT (SELECT count(*) FROM public.fahrtenbuch_trips WHERE company_id = p_co) || '/'
      || (SELECT count(*) FROM public.fahrtenbuch_imports WHERE company_id = p_co)
$$;

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-06';
  v_sql text := 'SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-07-06'', DATE ''2026-07-06'', ARRAY[DATE ''2026-07-06''], %L::jsonb)';
  v_words text[] := ARRAY['refunded', 'reserved', 'payment_failed', 'Completed'];
  v_before text; v_res text; i int;
BEGIN
  FOR i IN 1 .. cardinality(v_words) LOOP
    v_before := _utk_counts(co);
    v_res := _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(
      _utk_trip('11111111-1111-4111-8111-11111111a' || lpad(i::text, 3, '0'), v_words[i], d || ' 10:00:00', d || ' 10:05:00'))));
    PERFORM _utk_ok('vocabulary: ' || v_words[i] || ' raises 22023 with the hint unknown_status', v_res LIKE 'ERR 22023 unknown_status %');
    PERFORM _utk_ok('vocabulary: ' || v_words[i] || ' stored nothing, no trip and no import', _utk_counts(co) = v_before);
  END LOOP;

  v_before := _utk_counts(co);
  v_res := _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(
    _utk_trip('11111111-1111-4111-8111-11111111b001', 'completed', d || ' 09:00:00', d || ' 09:05:00'),
    _utk_trip('11111111-1111-4111-8111-11111111b002', 'reserved', d || ' 10:00:00', d || ' 10:05:00'))));
  PERFORM _utk_ok('vocabulary: one unruled trip refuses the whole call, the ruled one beside it is not stored',
    v_res LIKE 'ERR 22023 unknown_status %' AND _utk_counts(co) = v_before);

  PERFORM public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-06', DATE '2026-07-06', ARRAY[DATE '2026-07-06'],
    jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111c001', 'completed', d || ' 10:00:00', d || ' 10:05:00')));
  PERFORM _utk_ok('vocabulary control: the same trip with completed stores one completed row',
    (SELECT trip_status = 'completed' AND NOT needs_review FROM _utk_row('11111111-1111-4111-8111-11111111c001'))
    AND _utk_counts(co) <> v_before);

  -- 2. The contract failure wins over the vocabulary.
  v_before := _utk_counts(co);
  v_res := _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(
    _utk_trip('11111111-1111-4111-8111-11111111d001', 'reserved', d || ' 10:00:00', d || ' 10:05:00'),
    _utk_trip('11111111-1111-4111-8111-11111111d002', '   ', d || ' 11:00:00', d || ' 11:05:00'))));
  PERFORM _utk_ok('contract: an unruled word beside a blank status raises 22023 with no hint',
    _utk_nohint(v_res) AND _utk_counts(co) = v_before);
  PERFORM _utk_ok('contract control: a blank status alone has no hint',
    _utk_nohint(_utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111d003', '', d || ' 10:00:00', d || ' 10:05:00'))))));
  PERFORM _utk_ok('contract control: a 65-character status has no hint',
    _utk_nohint(_utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111d004', repeat('x', 65), d || ' 10:00:00', d || ' 10:05:00'))))));
  PERFORM _utk_ok('contract control: a null status has no hint',
    _utk_nohint(_utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111d005', NULL, d || ' 10:00:00', d || ' 10:05:00'))))));
  PERFORM _utk_ok('contract control: a numeric status has no hint',
    _utk_nohint(_utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111d006', 'x', d || ' 10:00:00', d || ' 10:05:00') || '{"status": 7}')))));
  PERFORM _utk_ok('contract control: a 64-character word passes the contract and meets the vocabulary',
    _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(_utk_trip('11111111-1111-4111-8111-11111111d007', repeat('x', 64), d || ' 10:00:00', d || ' 10:05:00')))) LIKE 'ERR 22023 unknown_status %');
  PERFORM _utk_ok('vocabulary: authenticated and anon may not call the writer',
    _utk_try('authenticated', 'a0000000-0000-4000-8000-000000000001', format(v_sql, co, '[]')) LIKE 'ERR 42501%'
    AND _utk_try('anon', NULL, format(v_sql, co, '[]')) LIKE 'ERR 42501%');
END $$;

-- ─── 3. the ruled words, with the held day removed by the edge ──────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  r jsonb; v_t public.fahrtenbuch_trips;
BEGIN
  -- Three days; the edge held the middle one back, so it is neither ready nor in the trips.
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-06-10', DATE '2026-06-12',
    ARRAY[DATE '2026-06-10', DATE '2026-06-12'], jsonb_build_array(
      _utk_trip('55555555-5555-4555-8555-5555555555a1', 'completed', '2026-06-10 10:00:00', '2026-06-10 10:05:00'),
      _utk_trip('55555555-5555-4555-8555-5555555555a2', 'rider_cancelled', '2026-06-12 10:00:00', NULL, '{"fare_cents": 0, "distance_km": null}'),
      _utk_trip('55555555-5555-4555-8555-5555555555a3', 'driver_cancelled', '2026-06-12 11:00:00', NULL, '{"fare_cents": 0, "distance_km": null}')));
  PERFORM _utk_ok('ruled: the other days store normally',
    r -> 'days' -> 0 ->> 'outcome' = 'imported' AND (r -> 'days' -> 0 ->> 'inserted')::int = 1
    AND r -> 'days' -> 2 ->> 'outcome' = 'imported' AND (r -> 'days' -> 2 ->> 'inserted')::int = 2);
  PERFORM _utk_ok('ruled: the held day is listed as not ready and nothing is stored for it',
    r -> 'days' -> 1 ->> 'outcome' = 'partner_not_ready' AND (r -> 'days' -> 1 ->> 'inserted')::int = 0
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE company_id = co AND trip_date = DATE '2026-06-11' AND uber_trip_uuid IS NOT NULL));

  v_t := _utk_row('55555555-5555-4555-8555-5555555555a1');
  PERFORM _utk_ok('ruled: completed is completed, Abgeschlossen, the word verbatim',
    v_t.trip_status = 'completed' AND NOT v_t.is_canceled AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Abgeschlossen'
    AND v_t.source_status = 'Abgeschlossen' AND v_t.raw_data_json ->> 'uber_trip_status' = 'completed');
  v_t := _utk_row('55555555-5555-4555-8555-5555555555a2');
  PERFORM _utk_ok('ruled: rider_cancelled is cancelled, Storniert, the word verbatim',
    v_t.trip_status = 'cancelled' AND v_t.is_canceled AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert'
    AND v_t.source_status = 'Storniert' AND v_t.raw_data_json ->> 'uber_trip_status' = 'rider_cancelled');
  v_t := _utk_row('55555555-5555-4555-8555-5555555555a3');
  PERFORM _utk_ok('ruled: driver_cancelled is cancelled, Storniert, the word verbatim',
    v_t.trip_status = 'cancelled' AND v_t.is_canceled AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert'
    AND v_t.source_status = 'Storniert' AND v_t.raw_data_json ->> 'uber_trip_status' = 'driver_cancelled');
END $$;

-- ─── 3b. the three failed/split words store as a plain cancellation ──────────

-- delivery_failed, failed and fare_split are ruled since 20261222120000: each is
-- stored exactly as the two named cancellations — trip_status cancelled,
-- is_canceled true, Storniert, no clock times, the word kept verbatim in
-- uber_trip_status — and never carries the review reason unknown_status (section
-- 4 pins that no pulled row does). status_suspect is gated to the two named
-- cancellations, so these words are never flagged even with completion traces.
DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-06-13';
  r jsonb; v_t public.fahrtenbuch_trips;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-06-13', DATE '2026-06-13',
    ARRAY[DATE '2026-06-13'], jsonb_build_array(
      -- delivery_failed and failed: dispatched, never started, a fee, no times.
      _utk_trip('55555555-5555-4555-8555-5555555555b1', 'delivery_failed', d || ' 10:00:00', NULL,
                '{"distance_km": null}'),
      _utk_trip('55555555-5555-4555-8555-5555555555b2', 'failed', d || ' 11:00:00', NULL,
                '{"distance_km": null}'),
      -- fare_split: carries both clock times, a fee and a distance; a named
      -- cancellation with this shape would be status_suspect, but this word is
      -- not one, so it must store unflagged.
      _utk_trip('55555555-5555-4555-8555-5555555555b3', 'fare_split', d || ' 12:00:00', d || ' 12:05:00')));
  PERFORM _utk_ok('ruled failed/split: the day stores all three',
    r -> 'days' -> 0 ->> 'outcome' = 'imported' AND (r -> 'days' -> 0 ->> 'inserted')::int = 3
    AND (r -> 'days' -> 0 ->> 'needs_review')::int = 0);

  v_t := _utk_row('55555555-5555-4555-8555-5555555555b1');
  PERFORM _utk_ok('ruled: delivery_failed is cancelled, Storniert, unflagged, the word verbatim, no times',
    v_t.trip_status = 'cancelled' AND v_t.is_canceled AND NOT v_t.needs_review
    AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert' AND v_t.source_status = 'Storniert'
    AND v_t.raw_data_json ->> 'uber_trip_status' = 'delivery_failed'
    AND v_t.start_at IS NULL AND v_t.end_at IS NULL AND v_t.plausibility_status = 'canceled');
  v_t := _utk_row('55555555-5555-4555-8555-5555555555b2');
  PERFORM _utk_ok('ruled: failed is cancelled, Storniert, unflagged, the word verbatim',
    v_t.trip_status = 'cancelled' AND v_t.is_canceled AND NOT v_t.needs_review
    AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert' AND v_t.source_status = 'Storniert'
    AND v_t.raw_data_json ->> 'uber_trip_status' = 'failed');
  v_t := _utk_row('55555555-5555-4555-8555-5555555555b3');
  PERFORM _utk_ok('ruled: fare_split with completion traces is still cancelled and unflagged (suspect is gated to the two named words)',
    v_t.trip_status = 'cancelled' AND v_t.is_canceled AND NOT v_t.needs_review
    AND NOT ('status_suspect' = ANY (v_t.review_reasons))
    AND v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert'
    AND v_t.raw_data_json ->> 'uber_trip_status' = 'fare_split'
    AND v_t.start_at IS NULL AND v_t.end_at IS NULL);
END $$;

-- ─── 4. no pulled row is unknown ────────────────────────────────────────────

-- The invariant the pull must keep: no stored pulled trip is unknown and none
-- carries the review reason unknown_status (the upload path may write both).
CREATE OR REPLACE FUNCTION _utk_no_unknown() RETURNS boolean
LANGUAGE sql AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
                      WHERE t.uber_trip_uuid IS NOT NULL
                        AND (t.trip_status = 'unknown' OR 'unknown_status' = ANY (t.review_reasons)))
$$;

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_imp uuid := (SELECT id FROM fahrtenbuch_imports WHERE company_id = co AND source = 'uber_pull' AND month = 6 AND year = 2026);
  v_caught boolean := false;
BEGIN
  PERFORM _utk_ok('no unknown: after every call above, no pulled row is unknown or carries unknown_status', _utk_no_unknown());
  -- Control: the shape the old unknown arm wrote, inserted in a subtransaction
  -- that is rolled back; the guard must see it.
  BEGIN
    INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name,
                                   trip_status, needs_review, review_reasons, uber_trip_uuid)
    VALUES (co, v_imp, DATE '2026-06-10', 'x', 'x', 'unknown', true, ARRAY['unknown_status'], gen_random_uuid());
    IF NOT _utk_no_unknown() THEN v_caught := true; END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZZ008', MESSAGE = 'control rolled back';
  EXCEPTION WHEN SQLSTATE 'ZZ008' THEN NULL;
  END;
  PERFORM _utk_ok('no unknown control: the old unknown arm''s row makes the guard fail, and it was rolled back',
    v_caught AND _utk_no_unknown());
END $$;

-- The old code path as a real control (20261209110000's writer, restated in a
-- subtransaction that is rolled back): a refunded ride written through it is an
-- unknown pulled row, and the guard above must see it. Then the current writer
-- must be back, refusing the same ride with the hint.
DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-21';
  v_ride jsonb := jsonb_build_array(_utk_trip('66666666-6666-4666-8666-666666666601', 'refunded', d || ' 10:00:00', d || ' 10:05:00'));
  v_sql text := format('SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-07-21'', DATE ''2026-07-21'', ARRAY[DATE ''2026-07-21''], %L::jsonb)', co, v_ride);
  v_old_has_arm boolean := false; v_caught boolean := false;
BEGIN
  PERFORM _utk_ok('old path control: the current writer refuses refunded with the hint',
    _utk_try('service_role', NULL, v_sql) LIKE 'ERR 22023 unknown_status %');
  BEGIN
    EXECUTE 'CREATE OR REPLACE FUNCTION app_private.uber_trip_valid(t jsonb) RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $q$ SELECT app_private.uber_trip_contract_valid(t) $q$';
    EXECUTE $oldapply$
CREATE OR REPLACE FUNCTION public.fahrtenbuch_uber_trips_apply(
  p_company_id uuid,
  p_from       date,
  p_to         date,
  p_ready_days date[],
  p_trips      jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_bad CONSTANT text := 'fahrtenbuch_uber_trips_apply: the arguments do not match the contract';
  v_day      date;
  v_days     jsonb := '[]'::jsonb;
  v_row      record;
  v_t        jsonb;
  v_raw      jsonb;
  v_import   uuid;
  v_touched  uuid[] := ARRAY[]::uuid[];
  v_ins      integer;
  v_chg      integer;
  v_same     integer;
  v_seen     integer;
  v_outcome  text;
  v_held     jsonb;
  v_old      jsonb;
  v_n        integer;
  v_completed boolean;
  v_known_cancel boolean;
  v_unknown boolean;
  v_needs    integer;
  v_name     text;
  v_times    record;
  v_start_time time;
  v_end_time   time;
  v_duration integer;
  v_reasons  text[];
  v_car      uuid;
  v_car_n    integer;
  v_price    numeric(10,2);
  v_cash     boolean;
  v_lo       timestamptz;
  v_hi       timestamptz;
  v_notes    uuid[];
  v_note     uuid;
  v_hint     text;
BEGIN
  IF p_company_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_ready_days IS NULL OR p_trips IS NULL THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF p_to < p_from OR p_to - p_from > 30 THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_ready_days) d WHERE d IS NULL OR d < p_from OR d > p_to) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF jsonb_typeof(p_trips) <> 'array' OR jsonb_array_length(p_trips) > 20000 THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_trips) e WHERE NOT app_private.uber_trip_valid(e)) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
       SELECT 1 FROM jsonb_array_elements(p_trips) e
        WHERE app_private.uber_trip_day(e ->> 'dispatched_at', e ->> 'ordered_at')
              NOT BETWEEN p_from AND p_to) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) <> count(DISTINCT lower(e ->> 'uber_trip_uuid')) FROM jsonb_array_elements(p_trips) e) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;

  -- The same company gate as the claim, uber_pull_daily_candidates' terms: a
  -- lapsed subscription is written nothing, whoever holds the service key.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_blocked');
  END IF;

  FOR v_day IN SELECT g::date FROM generate_series(p_from, p_to, interval '1 day') g LOOP
    v_ins := 0; v_chg := 0; v_same := 0; v_seen := 0; v_held := NULL; v_needs := 0;

    IF NOT (v_day = ANY (p_ready_days)) THEN
      v_outcome := 'partner_not_ready';
      v_held := '[{"reason": "partner_not_ready"}]'::jsonb;
    -- An uploaded file labels a ride with the day its order was transmitted,
    -- the same day D1 dates a pulled ride by, so the label alone matches. A ride
    -- labelled the day before and started after midnight belongs to the day
    -- before for both sources and holds back nothing here.
    ELSIF EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
                   WHERE t.company_id = p_company_id AND t.uber_trip_uuid IS NULL
                     AND t.trip_date = v_day) THEN
      v_outcome := 'day_uploaded';
      v_held := '[{"reason": "day_uploaded"}]'::jsonb;
    ELSE
     -- One subtransaction per day: the double-count refusal of a driver-week that
     -- holds simulated trips (20261020110000) holds back that day only, never
     -- the call. Every other exception still propagates.
     BEGIN
      v_import := NULL;
      FOR v_row IN
        SELECT e.value AS trip, e.ordinality AS idx
          FROM jsonb_array_elements(p_trips) WITH ORDINALITY e
         WHERE app_private.uber_trip_day(e.value ->> 'dispatched_at', e.value ->> 'ordered_at') = v_day
         ORDER BY e.ordinality
      LOOP
        v_t := v_row.trip;
        v_seen := v_seen + 1;
        v_raw := app_private.uber_trip_raw(v_t, v_day);

        IF v_import IS NULL THEN
          v_import := app_private.uber_trip_import_for(
            p_company_id, extract(year FROM v_day)::integer, extract(month FROM v_day)::integer);
        END IF;

        v_completed := v_t ->> 'status' = 'completed';
        v_known_cancel := v_t ->> 'status' IN ('rider_cancelled', 'driver_cancelled');
        v_unknown := NOT v_completed AND NOT v_known_cancel;
        v_name := nullif(btrim(coalesce(v_t ->> 'driver_first_name', '') || ' '
                               || coalesce(v_t ->> 'driver_last_name', '')), '');

        -- A cancelled trip has no journey: no clock times, as the importer does.
        -- A status we do not know is not a cancellation: its times are read like
        -- a completed ride's, as the importer does for an unknown row.
        IF NOT v_known_cancel THEN
          SELECT * INTO v_times FROM app_private.fahrtenbuch_times_from_cells(
            v_t -> 'started_at', v_t -> 'arrived_at', v_day, NULL, NULL);
          v_start_time := CASE WHEN v_t ->> 'started_at' IS NOT NULL
                               THEN substr(v_t ->> 'started_at', 12, 5)::time END;
          v_end_time := CASE WHEN v_t ->> 'arrived_at' IS NOT NULL
                             THEN substr(v_t ->> 'arrived_at', 12, 5)::time END;
        ELSE
          SELECT NULL::timestamptz AS start_at, NULL::timestamptz AS end_at, NULL::text AS time_zone,
                 'missing'::text AS time_source INTO v_times;
          v_start_time := NULL; v_end_time := NULL;
        END IF;

        v_duration := NULL;
        IF v_times.start_at IS NOT NULL AND v_times.end_at >= v_times.start_at THEN
          v_duration := (extract(epoch FROM date_trunc('minute', v_times.end_at)
                                          - date_trunc('minute', v_times.start_at)) / 60)::integer;
        ELSIF v_start_time IS NOT NULL AND v_end_time IS NOT NULL THEN
          v_duration := (extract(epoch FROM (v_end_time - v_start_time)) / 60)::integer;
          IF v_duration < 0 THEN v_duration := v_duration + 1440; END IF;
        END IF;

        -- review_reasons is written in the importer's canonical order
        -- (REVIEW_REASONS in fahrtenbuchImportParser.ts), the CHECK's list order.
        v_reasons := ARRAY[]::text[];
        IF NOT v_known_cancel THEN
          IF v_t ->> 'started_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_start'::text); END IF;
          IF v_times.time_source = 'ambiguous' THEN v_reasons := array_append(v_reasons, 'unreadable_start'::text); END IF;
          IF v_t ->> 'arrived_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_end'::text); END IF;
          IF v_times.time_source = 'source_start_end' AND v_times.end_at < v_times.start_at THEN
            v_reasons := array_append(v_reasons, 'end_before_start'::text);
          END IF;
        END IF;
        IF v_name IS NULL THEN v_reasons := array_append(v_reasons, 'missing_driver'::text); END IF;
        IF v_unknown THEN v_reasons := array_append(v_reasons, 'unknown_status'::text); END IF;
        IF v_known_cancel AND app_private.uber_trip_status_suspect(v_t) THEN
          v_reasons := array_append(v_reasons, 'status_suspect'::text);
        END IF;

        SELECT count(*), min(c.id::text)::uuid INTO v_car_n, v_car
          FROM public.cars c
         WHERE c.company_id = p_company_id AND app_private.plate_key(v_t ->> 'plate') IS NOT NULL
           AND app_private.plate_key(c.kennzeichen) = app_private.plate_key(v_t ->> 'plate');
        IF v_car_n <> 1 THEN v_car := NULL; END IF;

        v_price := coalesce((v_t ->> 'fare_cents')::numeric, 0) / 100;
        v_cash := lower(coalesce(v_t ->> 'payment_method', '')) = 'cash';

        INSERT INTO public.fahrtenbuch_trips (
          company_id, import_id, trip_date, start_time, end_time, duration_minutes,
          original_driver_id, original_driver_name, assigned_driver_id, assigned_driver_name,
          car_id, car_identifier, route_start, route_end,
          price_amount, cash_amount, online_amount, tip_amount, action_amount,
          raw_data_json, plausibility_status, source_status, is_canceled, source_row_index,
          start_at, end_at, time_zone, time_source, trip_status, needs_review, review_reasons,
          currency, currency_source, source_row_key, source_row_key_basis,
          order_transmitted_at, uber_trip_uuid)
        VALUES (
          p_company_id, v_import, v_day, v_start_time, v_end_time, v_duration,
          NULL, coalesce(v_name, ''), NULL, coalesce(v_name, ''),
          v_car, v_t ->> 'plate', v_t ->> 'pickup_address', v_t ->> 'dropoff_address',
          v_price,
          CASE WHEN NOT v_known_cancel AND v_cash THEN v_price ELSE 0 END,
          CASE WHEN NOT v_known_cancel AND NOT v_cash THEN v_price ELSE 0 END,
          0, 0,
          v_raw, CASE WHEN v_known_cancel THEN 'canceled' ELSE 'pending' END,
          v_raw ->> 'Fahrtstatus', v_known_cancel, v_row.idx::integer,
          v_times.start_at, v_times.end_at, v_times.time_zone, v_times.time_source,
          CASE WHEN v_completed THEN 'completed' WHEN v_known_cancel THEN 'cancelled' ELSE 'unknown' END,
          cardinality(v_reasons) > 0, v_reasons,
          'EUR', 'assumed', 'uber_trip:' || lower(v_t ->> 'uber_trip_uuid'), 'uber_trip_uuid',
          app_private.fahrtenbuch_order_instant(v_raw), (v_t ->> 'uber_trip_uuid')::uuid)
        ON CONFLICT (company_id, uber_trip_uuid) WHERE uber_trip_uuid IS NOT NULL DO NOTHING;
        GET DIAGNOSTICS v_n = ROW_COUNT;

        IF v_n > 0 THEN
          v_ins := v_ins + 1;
        ELSE
          SELECT t.raw_data_json INTO v_old FROM public.fahrtenbuch_trips t
           WHERE t.company_id = p_company_id AND t.uber_trip_uuid = (v_t ->> 'uber_trip_uuid')::uuid;
          IF v_old IS DISTINCT FROM v_raw THEN v_chg := v_chg + 1; ELSE v_same := v_same + 1; END IF;
        END IF;
      END LOOP;

      IF v_ins > 0 THEN
        UPDATE public.fahrtenbuch_imports SET row_count = row_count + v_ins WHERE id = v_import;
        IF NOT (v_import = ANY (v_touched)) THEN v_touched := array_append(v_touched, v_import); END IF;
      END IF;
      v_outcome := CASE WHEN v_ins > 0 THEN 'imported'
                        WHEN v_seen > 0 THEN 'unchanged'
                        ELSE 'nothing_to_import' END;
      -- The day's stored pulled trips that wait for a look, whatever the reason
      -- and whoever wrote them: a morning that inserts nothing still reports it.
      SELECT count(*) INTO v_needs FROM public.fahrtenbuch_trips t
       WHERE t.company_id = p_company_id AND t.trip_date = v_day
         AND t.uber_trip_uuid IS NOT NULL AND t.needs_review;
     EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
      IF v_hint IS DISTINCT FROM 'simulated_double_count_refused' THEN
        RAISE;
      END IF;
      v_ins := 0; v_chg := 0; v_same := 0; v_seen := 0; v_needs := 0;
      v_outcome := 'refused';
      v_held := '[{"reason": "simulated_week"}]'::jsonb;
     END;
    END IF;

    v_days := v_days || jsonb_build_array(jsonb_build_object(
      'day', v_day::text, 'outcome', v_outcome, 'inserted', v_ins,
      'changed_seen', v_chg, 'unchanged', v_same, 'held_back', v_held,
      'needs_review', v_needs));
  END LOOP;

  -- D4. The note autolink for each import written into. Every step is its own
  -- subtransaction: a failure is dropped, never raised.
  FOREACH v_import IN ARRAY v_touched LOOP
    BEGIN
      SELECT min(t.order_transmitted_at), max(t.order_transmitted_at) INTO v_lo, v_hi
        FROM public.fahrtenbuch_trips t
       WHERE t.import_id = v_import AND t.company_id = p_company_id;
      IF v_lo IS NOT NULL THEN
        SELECT array_agg(n.id) INTO v_notes
          FROM public.driver_notes n
         WHERE n.company_id = p_company_id
           AND n.ride_offer_uuid IS NOT NULL
           AND ((n.ride_ordered_at BETWEEN v_lo - app_private.note_trip_autolink_tolerance()
                                       AND v_hi + app_private.note_trip_autolink_tolerance())
             OR (n.ride_requested_at BETWEEN v_lo - app_private.note_trip_autolink_tolerance()
                                         AND v_hi + app_private.note_trip_autolink_tolerance()))
           AND NOT EXISTS (SELECT 1 FROM public.driver_note_trips l
                            WHERE l.note_id = n.id AND l.removed_at IS NULL);
        IF v_notes IS NOT NULL THEN
          FOREACH v_note IN ARRAY v_notes LOOP
            BEGIN
              PERFORM app_private.note_trip_autolink(p_company_id, ARRAY[v_note], v_import);
            EXCEPTION WHEN OTHERS THEN
              NULL;
            END;
          END LOOP;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END LOOP;

  RETURN jsonb_build_object('ok', true, 'days', v_days);
END $fn$;
$oldapply$;
    v_old_has_arm := pg_get_functiondef('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'::regprocedure) LIKE '%v_unknown%';
    PERFORM public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-21', DATE '2026-07-21', ARRAY[DATE '2026-07-21'], v_ride);
    v_caught := NOT _utk_no_unknown();
    RAISE EXCEPTION USING ERRCODE = 'ZZ008', MESSAGE = 'old path rolled back';
  EXCEPTION WHEN SQLSTATE 'ZZ008' THEN NULL;
  END;
  PERFORM _utk_ok('old path control: the restated old writer has its unknown arm', v_old_has_arm);
  PERFORM _utk_ok('old path control: through the old writer a refunded ride is an unknown pulled row, and the guard sees it', v_caught);
  PERFORM _utk_ok('old path control: rolled back, the guard is clean and the ride is not stored',
    _utk_no_unknown() AND NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips WHERE uber_trip_uuid = '66666666-6666-4666-8666-666666666601'));
  PERFORM _utk_ok('old path control: the current functions are back',
    pg_get_functiondef('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'::regprocedure) NOT LIKE '%v_unknown%'
    AND pg_get_functiondef('app_private.uber_trip_valid(jsonb)'::regprocedure) LIKE '%uber_trip_contract_valid%'
    AND pg_get_functiondef('app_private.uber_trip_valid(jsonb)'::regprocedure) LIKE '%rider_cancelled%'
    AND _utk_try('service_role', NULL, v_sql) LIKE 'ERR 22023 unknown_status %');
END $$;

-- ─── 5. a suspect cancellation ──────────────────────────────────────────────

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

-- ─── 6. the reasons in canonical order ──────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  d  constant text := '2026-07-08';
  r jsonb;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-07-08', DATE '2026-07-08', ARRAY[DATE '2026-07-08'], jsonb_build_array(
    _utk_trip('33333333-3333-4333-8333-3333333333a1', 'rider_cancelled', d || ' 08:00:00', d || ' 08:05:00',
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('33333333-3333-4333-8333-3333333333a3', 'completed', d || ' 10:00:00', NULL,
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('33333333-3333-4333-8333-3333333333a4', 'completed', d || ' 11:00:00', d || ' 11:30:00',
              '{"arrived_at": "2026-07-08 11:10:00"}')));
  PERFORM _utk_ok('order: a suspect cancellation with no driver lists missing_driver, then status_suspect',
    (SELECT review_reasons FROM _utk_row('33333333-3333-4333-8333-3333333333a1')) = ARRAY['missing_driver', 'status_suspect']::text[]);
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

-- ─── 7. the run row ─────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_review date := v_today - 3;
  v_clean  date := v_today - 4;
  v_run uuid; v_run2 uuid; v_run3 uuid; r jsonb; v_n int; v_trips jsonb;
BEGIN
  v_trips := jsonb_build_array(
    _utk_trip('44444444-4444-4444-8444-4444444444a1', 'driver_cancelled', v_review || ' 10:00:00', v_review || ' 10:05:00'),
    _utk_trip('44444444-4444-4444-8444-4444444444a2', 'completed', v_review || ' 11:00:00', v_review || ' 11:05:00'),
    _utk_trip('44444444-4444-4444-8444-4444444444a3', 'completed', v_review || ' 12:00:00', v_review || ' 12:05:00',
              '{"driver_first_name": null, "driver_last_name": null}'),
    _utk_trip('44444444-4444-4444-8444-4444444444a4', 'rider_cancelled', v_review || ' 13:00:00', v_review || ' 13:05:00'));

  v_run := public.uber_trip_pull_claim(co, v_review, v_today - 1);
  r := public.fahrtenbuch_uber_trips_apply(co, v_review, v_review, ARRAY[v_review], v_trips);
  v_n := (r -> 'days' -> 0 ->> 'needs_review')::int;
  PERFORM _utk_ok('run row: the day entry counts the two suspect cancellations and the one with no driver', v_n = 3);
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
  v_run uuid; v_run2 uuid; v_def text;
BEGIN
  v_run := public.uber_trip_pull_claim(co, v_today - 5, v_today - 1);
  v_run2 := public.uber_trip_pull_claim(co, v_today - 6, v_today - 1);
  PERFORM _utk_ok('settle: a negative review count is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, NULL, -1)', v_run)) = '22023');
  PERFORM _utk_ok('settle: the refusal settled nothing', (SELECT outcome IS NULL FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('settle control: a call without the eighth argument works',
    public.uber_trip_pull_settle(p_run_id => v_run, p_outcome => 'failed', p_detail => NULL, p_inserted => 0,
                                 p_seen_changed => 0, p_unchanged => 0, p_held_back => NULL));
  PERFORM _utk_ok('settle control: and it stores 0',
    (SELECT rows_needs_review = 0 AND outcome = 'failed' FROM uber_trip_pull_runs WHERE id = v_run));
  -- The held day's detail round trip: what the edge writes is what the card reads.
  PERFORM public.uber_trip_pull_settle(v_run2, 'unknown_status', '3|Erstattet-äö', 0, 0, 0, NULL, 0);
  PERFORM _utk_ok('settle: unknown_status takes <count>|<word>, a non-ASCII word included, and stores it as sent',
    (SELECT outcome = 'unknown_status' AND detail = '3|Erstattet-äö' AND rows_inserted = 0
       FROM uber_trip_pull_runs WHERE id = v_run2));
  PERFORM _utk_ok('settle: the stored detail matches the card''s parser shape (a count, a bar, a word without a bar)',
    (SELECT detail ~ '^[1-9][0-9]{0,5}\|[^|]+$' AND char_length(split_part(detail, '|', 2)) <= 64
       FROM uber_trip_pull_runs WHERE id = v_run2));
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
  PERFORM _utk_ok('run table: the outcome list is the fifteen codes, unknown_status among them',
    (SELECT count(*) FROM regexp_matches(v_def, '''[a-z_]+''::text', 'g')) = 15 AND v_def LIKE '%unknown_status%'
    AND v_def NOT LIKE '%needs_review%');
  PERFORM _utk_ok('run table: the new column refuses a negative value',
    _utk_state(format('UPDATE uber_trip_pull_runs SET rows_needs_review = -1 WHERE id = %L', v_run)) = '23514');
  PERFORM _utk_ok('run table: the new column is a plain integer and no json column was added',
    (SELECT data_type = 'integer' AND is_nullable = 'NO' FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'uber_trip_pull_runs' AND column_name = 'rows_needs_review')
    AND (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'uber_trip_pull_runs' AND data_type IN ('json', 'jsonb')) = 1);
END $$;

-- ─── 8. the claim reopens a held day ────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_day date := v_today - 6;
  v_run uuid; v_again uuid; v_next uuid; v_other uuid;
BEGIN
  v_run := public.uber_trip_pull_claim(co, v_day, v_today - 1);
  PERFORM _utk_ok('claim: a day is claimed', v_run IS NOT NULL);
  PERFORM _utk_ok('claim: settling it unknown_status works',
    public.uber_trip_pull_settle(v_run, 'unknown_status', '2|reserved', 0, 0, 0, NULL, 4));
  PERFORM _utk_ok('claim: the held outcome and its detail are stored',
    (SELECT outcome = 'unknown_status' AND detail = '2|reserved' AND rows_needs_review = 4 FROM uber_trip_pull_runs WHERE id = v_run));
  v_again := public.uber_trip_pull_claim(co, v_day, v_today - 1);
  PERFORM _utk_ok('claim: the same morning claims the held day again, on the same row', v_again = v_run);
  PERFORM _utk_ok('claim: the reopened row is clean, the review count included',
    (SELECT outcome IS NULL AND settled_at IS NULL AND detail IS NULL AND held_back IS NULL
            AND rows_needs_review = 0 AND rows_inserted = 0 FROM uber_trip_pull_runs WHERE id = v_run));

  PERFORM public.uber_trip_pull_settle(v_run, 'imported', NULL, 3, 0, 0, NULL, 0);
  PERFORM _utk_ok('claim control: an imported day is not reopened the same morning',
    public.uber_trip_pull_claim(co, v_day, v_today - 1) IS NULL);

  v_next := public.uber_trip_pull_claim(co, v_day, v_today);
  PERFORM _utk_ok('claim: a later morning claims the day as a new row', v_next IS NOT NULL AND v_next <> v_run);

  v_other := public.uber_trip_pull_claim(co, v_today - 7, v_today);
  PERFORM _utk_ok('settle: unknown_status with a 201-character detail raises 22023',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''unknown_status'', %L, 0, 0, 0, NULL, 0)', v_other, repeat('x', 201))) = '22023');
  PERFORM _utk_ok('settle control: a 200-character detail is accepted',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''unknown_status'', %L, 0, 0, 0, NULL, 0)', v_other, repeat('x', 200))) = 'ok');
  PERFORM _utk_ok('claim: the claim function is service_role only',
    NOT has_function_privilege('authenticated', 'public.uber_trip_pull_claim(uuid, date, date)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.uber_trip_pull_claim(uuid, date, date)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.uber_trip_pull_claim(uuid, date, date)', 'EXECUTE'));
END $$;

-- ─── 9. the outcomes ────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_run uuid := public.uber_trip_pull_claim(co, v_today - 2, v_today);
  v_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.uber_trip_pull_runs'::regclass AND conname = 'uber_trip_pull_runs_outcome_check';
  PERFORM _utk_ok('outcomes: the CHECK holds exactly the fifteen values',
    (SELECT array_agg(m[1] ORDER BY m[1]) FROM regexp_matches(v_def, '''([a-z_]+)''::text', 'g') AS m)
      = (SELECT array_agg(o ORDER BY o) FROM unnest(ARRAY[
          'imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
          'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
          'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed',
          'unknown_status']) AS o));
  PERFORM _utk_ok('outcomes: settle refuses bogus with 22023',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''bogus'', NULL, 0, 0, 0, NULL, 0)', v_run)) = '22023');
  PERFORM _utk_ok('outcomes: the refusal settled nothing', (SELECT outcome IS NULL FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('outcomes: exactly one settle overload, with eight arguments',
    (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname = 'uber_trip_pull_settle') = 1
    AND to_regprocedure('public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)') IS NOT NULL);
  PERFORM _utk_ok('outcomes: the seven-positional-argument call of matrix.sql still resolves',
    public.uber_trip_pull_settle(v_run, 'unknown_status', '1|reserved', 0, 0, 0, NULL));
END $$;

-- ─── 10. append-only, unchanged ──────────────────────────────────────────────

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
    _utk_state('UPDATE fahrtenbuch_trips SET trip_status = ''completed'' WHERE trip_status = ''cancelled'' AND uber_trip_uuid IS NOT NULL') = 'P0001');
  PERFORM _utk_ok('append-only: a client updating the trip status changes no row (no update policy)',
    _utk_try('authenticated', adm, 'UPDATE fahrtenbuch_trips SET trip_status = ''completed'' WHERE trip_status = ''cancelled'' AND uber_trip_uuid IS NOT NULL') = 'rows 0');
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

-- ─── 11. the uploaded file's unknown row, unchanged ──────────────────────────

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
