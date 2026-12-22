/*
  The Uber trips pull (migration 20261209100000).

  Runs after assertions.sql against the same throwaway database, as the owner.
  Every check raises on failure; a silent run is a pass. One transaction, rolled
  back at the end, so the files after it see only the migrations and the seeds.
  Every figure, name and address below is invented.

    1. shape      the three RPCs, the helpers and the trigger functions
    2. claim      window, company state and subscription, the held day, D6's re-claim
    3. validate   the contract refusals of the writer (22023)
    3b. one rule  the fixture list both readers of a trip are held to
    4. apply      days, outcomes, the raw construction, the month import, D1
    5. forgery    only the writer makes a pull; a pulled day takes no upload
    6. settle     once, and only values the table accepts
    7. run table  tenant reading, no client write, both context triggers
    8. controls   each refusal above has a case beside it that must pass

  DISCARD PLANS runs before every principal, as matrix.sql's guard does.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _utk_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'uber-trips-pull: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'uber-trips-pull: ok - %', p_desc;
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

-- ─── 1. shape ───────────────────────────────────────────────────────────────

DO $$
DECLARE v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'public.uber_trip_pull_claim(uuid, date, date)',
    'public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)',
    'public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'] LOOP
    PERFORM _utk_ok('shape: ' || v_fn || ' is a definer for service_role only',
      to_regprocedure(v_fn) IS NOT NULL
      AND (SELECT prosecdef FROM pg_proc WHERE oid = to_regprocedure(v_fn))
      AND has_function_privilege('service_role', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('anon', to_regprocedure(v_fn), 'EXECUTE')
      AND NOT has_function_privilege('authenticated', to_regprocedure(v_fn), 'EXECUTE'));
  END LOOP;
  PERFORM _utk_ok('shape: the forgery triggers are enabled ALWAYS and sort first',
    (SELECT count(*) FROM pg_trigger WHERE tgenabled = 'A' AND tgname IN
       ('fahrtenbuch_imports_a_refuse_pull_forgery', 'fahrtenbuch_trips_a_refuse_pull_forgery')) = 2);
  PERFORM _utk_ok('shape: the immutability trigger names uber_trip_uuid',
    (SELECT prosrc FROM pg_proc WHERE oid = 'public.protect_fahrtenbuch_immutable_fields()'::regprocedure)
      LIKE '%uber_trip_uuid%');
END $$;

-- ─── 2. claim ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_run uuid; v_again uuid;
BEGIN
  PERFORM _utk_ok('claim: authenticated may not call it',
    _utk_try('authenticated', 'a0000000-0000-4000-8000-000000000001',
      format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 1, v_today)) LIKE 'ERR 42501%');
  PERFORM _utk_ok('claim: anon may not call it',
    _utk_try('anon', NULL, format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 1, v_today)) LIKE 'ERR 42501%');
  PERFORM _utk_ok('claim: service_role may',
    _utk_try('service_role', NULL, format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 2, v_today)) = 'rows 1');

  PERFORM _utk_ok('claim: today as the day is refused',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today, v_today)) = '22023');
  PERFORM _utk_ok('claim: a day eight mornings back is refused',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 8, v_today)) = '22023');
  PERFORM _utk_ok('claim: a morning two days back is refused',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 3, v_today - 2)) = '22023');
  PERFORM _utk_ok('claim: a NULL argument is refused',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, NULL, %L)', co, v_today)) = '22023');
  PERFORM _utk_ok('claim control: the seventh day back is accepted',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 7, v_today)) = 'ok');

  v_run := public.uber_trip_pull_claim(co, v_today - 1, v_today);
  PERFORM _utk_ok('claim: a new day returns an id', v_run IS NOT NULL);
  PERFORM _utk_ok('claim: the same day again the same morning is held (NULL)',
    public.uber_trip_pull_claim(co, v_today - 1, v_today) IS NULL);

  PERFORM public.uber_trip_pull_settle(v_run, 'partner_not_ready', NULL, 0, 0, 0, '[{"reason": "partner_not_ready"}]');
  v_again := public.uber_trip_pull_claim(co, v_today - 1, v_today);
  PERFORM _utk_ok('claim D6: a day settled partner_not_ready is claimed again, on the same row', v_again = v_run);
  PERFORM _utk_ok('claim D6: the reopened row is clean',
    (SELECT outcome IS NULL AND settled_at IS NULL AND held_back IS NULL FROM uber_trip_pull_runs WHERE id = v_run));

  PERFORM public.uber_trip_pull_settle(v_run, 'partner_unavailable', 'x', 0, 0, 0, NULL);
  PERFORM _utk_ok('claim D6: partner_unavailable is reopened too', public.uber_trip_pull_claim(co, v_today - 1, v_today) = v_run);

  PERFORM public.uber_trip_pull_settle(v_run, 'imported', NULL, 3, 0, 0, NULL);
  PERFORM _utk_ok('claim control: an imported day is final for the morning',
    public.uber_trip_pull_claim(co, v_today - 1, v_today) IS NULL);
  PERFORM public.uber_trip_pull_settle(public.uber_trip_pull_claim(co, v_today - 2, v_today), 'failed', NULL, 0, 0, 0, NULL);
  PERFORM _utk_ok('claim control: a failed day is final for the morning',
    public.uber_trip_pull_claim(co, v_today - 2, v_today) IS NULL);
  PERFORM _utk_ok('claim: tomorrow is not a morning',
    _utk_state(format('SELECT public.uber_trip_pull_claim(%L, %L, %L)', co, v_today - 1, v_today + 1)) = '22023');

  UPDATE companies SET status = 'inactive' WHERE id = 'c0000000-0000-4000-8000-00000000000b';
  PERFORM _utk_ok('claim: a company that is not active is not claimed',
    public.uber_trip_pull_claim('c0000000-0000-4000-8000-00000000000b', v_today - 1, v_today) IS NULL);
  UPDATE companies SET status = 'active' WHERE id = 'c0000000-0000-4000-8000-00000000000b';

  -- a lapsed subscription: uber_pull_daily_candidates' own terms, a second wall here
  UPDATE companies SET subscription_expires_at = now() - interval '1 day' WHERE id = 'c0000000-0000-4000-8000-00000000000b';
  PERFORM _utk_ok('claim: a company whose subscription has expired is not claimed',
    public.uber_trip_pull_claim('c0000000-0000-4000-8000-00000000000b', v_today - 1, v_today) IS NULL);
  UPDATE companies SET subscription_expires_at = NULL, subscription_status = 'inactive'
   WHERE id = 'c0000000-0000-4000-8000-00000000000b';
  PERFORM _utk_ok('claim: a company whose subscription is not active is not claimed',
    public.uber_trip_pull_claim('c0000000-0000-4000-8000-00000000000b', v_today - 1, v_today) IS NULL);
  UPDATE companies SET subscription_status = 'active', subscription_expires_at = now() + interval '30 days'
   WHERE id = 'c0000000-0000-4000-8000-00000000000b';
  PERFORM _utk_ok('claim: neither lapse left a run behind',
    NOT EXISTS (SELECT 1 FROM uber_trip_pull_runs WHERE company_id = 'c0000000-0000-4000-8000-00000000000b'));
  PERFORM _utk_ok('claim control: the same company active, with a live subscription, is claimed',
    public.uber_trip_pull_claim('c0000000-0000-4000-8000-00000000000b', v_today - 1, v_today) IS NOT NULL);
END $$;

-- ─── 2b. an open run a crashed worker left behind ───────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_run uuid; v_open uuid; v_done uuid;
BEGIN
  v_open := public.uber_trip_pull_claim(co, v_today - 4, v_today);
  PERFORM _utk_ok('stale claim: a fresh open run is claimed once', v_open IS NOT NULL);

  UPDATE uber_trip_pull_runs SET claimed_at = now() - interval '9 minutes' WHERE id = v_open;
  PERFORM _utk_ok('stale claim control: a run open for 9 minutes may still be live and is not claimed again',
    public.uber_trip_pull_claim(co, v_today - 4, v_today) IS NULL);

  UPDATE uber_trip_pull_runs SET claimed_at = now() - interval '11 minutes' WHERE id = v_open;
  v_run := public.uber_trip_pull_claim(co, v_today - 4, v_today);
  PERFORM _utk_ok('stale claim: a run open for 11 minutes is claimed again, on the same row', v_run = v_open);
  PERFORM _utk_ok('stale claim: the reopened row is clean and freshly claimed',
    (SELECT outcome IS NULL AND settled_at IS NULL AND held_back IS NULL AND claimed_at >= now() - interval '1 minute'
       FROM uber_trip_pull_runs WHERE id = v_open));
  PERFORM _utk_ok('stale claim: and then it is held again',
    public.uber_trip_pull_claim(co, v_today - 4, v_today) IS NULL);

  v_done := public.uber_trip_pull_claim(co, v_today - 5, v_today);
  PERFORM public.uber_trip_pull_settle(v_done, 'imported', NULL, 1, 0, 0, NULL);
  UPDATE uber_trip_pull_runs SET claimed_at = now() - interval '3 hours' WHERE id = v_done;
  PERFORM _utk_ok('stale claim control: an old settled run stays final for the morning',
    public.uber_trip_pull_claim(co, v_today - 5, v_today) IS NULL);
  PERFORM _utk_ok('stale claim: the constant is ten minutes',
    app_private.uber_trip_open_run_stale_after() = interval '10 minutes');
END $$;

-- ─── 3. validate ────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  good jsonb := _utk_trip('11111111-1111-4111-8111-111111111101', 'completed', '2026-12-01 10:00:00', '2026-12-01 10:05:00');
  v_k text;
  v_sql text := 'SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-12-01'', DATE ''2026-12-01'', ARRAY[DATE ''2026-12-01''], %L::jsonb)';
BEGIN
  PERFORM _utk_ok('validate control: a good trip is accepted', _utk_state(format(v_sql, co, jsonb_build_array(good))) = 'ok');
  FOR v_k IN SELECT jsonb_object_keys(good) LOOP
    PERFORM _utk_ok('validate: a trip without ' || v_k || ' is refused',
      _utk_state(format(v_sql, co, jsonb_build_array(good - v_k))) = '22023');
  END LOOP;
  PERFORM _utk_ok('validate: a status without a rule is refused, with the hint unknown_status (20261209120000)',
    _utk_try('service_role', NULL, format(v_sql, co, jsonb_build_array(good || '{"status": "refunded"}')))
      LIKE 'ERR 22023 unknown_status %');
  PERFORM _utk_ok('validate: a blank status is still refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"status": "  "}'))) = '22023');
  PERFORM _utk_ok('validate: a negative fare is refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"fare_cents": -1}'))) = '22023');
  PERFORM _utk_ok('validate: a fractional fare is refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"fare_cents": 18.5}'))) = '22023');
  PERFORM _utk_ok('validate: an impossible date is refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"started_at": "2026-02-31 10:00:00"}'))) = '22023');
  PERFORM _utk_ok('validate: a completed trip with no start is accepted (the start does not date it)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"started_at": null}'))) = 'ok');
  PERFORM _utk_ok('validate: a trip cancelled before dispatch is dated by its order (accepted)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"status": "rider_cancelled", "dispatched_at": null, "started_at": null}'))) = 'ok');
  PERFORM _utk_ok('validate: a trip with neither dispatch nor order is refused (no day)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"status": "rider_cancelled", "ordered_at": null, "dispatched_at": null}'))) = '22023');
  PERFORM _utk_ok('validate: dispatched on the last day and started after midnight is in range (accepted)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"ordered_at": "2026-12-01 23:54:00", "dispatched_at": "2026-12-01 23:55:00", "started_at": "2026-12-02 00:05:00"}'))) = 'ok');
  PERFORM _utk_ok('validate: a trip that is not an object is refused',
    _utk_state(format(v_sql, co, '["x"]')) = '22023');
  PERFORM _utk_ok('validate: the trips argument must be an array',
    _utk_state(format(v_sql, co, '{}')) = '22023');
  PERFORM _utk_ok('validate: a trip dated outside the range is refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"ordered_at": "2026-12-05 10:00:00", "dispatched_at": "2026-12-05 10:01:00", "started_at": "2026-12-05 10:05:00"}'))) = '22023');
  PERFORM _utk_ok('validate: ordered on the last day, dispatched after midnight: outside the range (refused)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"ordered_at": "2026-12-01 23:58:00", "dispatched_at": "2026-12-02 00:01:00", "started_at": "2026-12-02 00:05:00"}'))) = '22023');
  PERFORM _utk_ok('validate: two spellings of one trip id are the same trip (refused)',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"uber_trip_uuid": "aaaaaaaa-1111-4111-8111-111111111101"}',
                                                   good || '{"uber_trip_uuid": "AAAAAAAA-1111-4111-8111-111111111101"}'))) = '22023');
  PERFORM _utk_ok('validate control: an upper-case trip id alone is accepted',
    _utk_state(format(v_sql, co, jsonb_build_array(good || '{"uber_trip_uuid": "AAAAAAAA-1111-4111-8111-111111111101"}'))) = 'ok');
  PERFORM _utk_ok('validate: the same trip id twice is refused',
    _utk_state(format(v_sql, co, jsonb_build_array(good, good))) = '22023');
  PERFORM _utk_ok('validate: a ready day outside the range is refused',
    _utk_state(format('SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-12-01'', DATE ''2026-12-01'', ARRAY[DATE ''2026-12-09''], ''[]''::jsonb)', co)) = '22023');
  PERFORM _utk_ok('validate: a range of 31 days is refused',
    _utk_state(format('SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-12-01'', DATE ''2027-01-01'', ARRAY[]::date[], ''[]''::jsonb)', co)) = '22023');
  PERFORM _utk_ok('validate: an inverted range is refused',
    _utk_state(format('SELECT public.fahrtenbuch_uber_trips_apply(%L, DATE ''2026-12-02'', DATE ''2026-12-01'', ARRAY[]::date[], ''[]''::jsonb)', co)) = '22023');
  PERFORM _utk_ok('validate: authenticated may not call the writer',
    _utk_try('authenticated', 'a0000000-0000-4000-8000-000000000001', format(v_sql, co, '[]')) LIKE 'ERR 42501%');
END $$;

-- ─── 3b. one rule, two readers ──────────────────────────────────────────────
-- The edge job (tripProblem in supabase/functions/_shared/uber-trips-core.ts)
-- and the writer (app_private.uber_trip_valid) must accept and refuse the same
-- trips, or a body the job passes is refused by the writer for the company's
-- whole call, every morning. This list is the one both are held to:
-- src/utils/uberTripsValidationParity.test.ts reads the block between the two
-- marker lines and runs every row through tripProblem, expecting the same
-- answer and, for a refusal, the rule named in the first column.
--
-- A row is (rule, accept, patch, drop). An object patch is merged into the base
-- trip and the key named in drop, if any, removed; any other patch replaces
-- the whole trip. One row per line, no quote inside a value.
--
-- No row here carries U+0000 or a surrogate without its pair: jsonb cannot
-- hold either, so neither can this list. tripProblem refuses them as
-- trip_text, and those cases live in uber-trips-core.test.ts alone.

DO $$
DECLARE
  f record;
  v_trip jsonb;
  v_rules text[] := ARRAY[]::text[];
-- uber trip fixtures: begin
  v_base constant jsonb := '{"uber_trip_uuid": "11111111-1111-4111-8111-111111111111", "uber_driver_uuid": null, "uber_vehicle_uuid": null, "driver_first_name": "Max", "driver_last_name": "Muster", "plate": "XX-AB 123", "service_type": "UberX", "pickup_address": "Musterstrasse 1, 12345 Musterstadt", "dropoff_address": "Musterstrasse 2, 12345 Musterstadt", "product_type": "Taxi", "payment_method": "cash", "ordered_at": "2026-12-01 10:00:00", "arrived_at": "2026-12-01 10:25:00", "dispatched_at": "2026-12-01 10:01:00", "started_at": "2026-12-01 10:05:00", "distance_km": 7.5, "status": "completed", "vehicle_position_at_dispatch": {"lat": 51.5, "lon": 7.1}, "fare_cents": 1850, "rider_total_cents": 2000}';
BEGIN
  FOR f IN SELECT * FROM (VALUES
    ('trip_shape', false, '"x"', NULL),
    ('trip_shape', false, '[]', NULL),
    ('trip_shape', false, 'null', NULL),
    ('trip_key_missing', false, '{}', 'plate'),
    ('trip_key_missing', false, '{}', 'rider_total_cents'),
    ('trip_key_missing', false, '{}', 'dispatched_at'),
    ('trip_key_missing', true, '{"a_key_the_contract_does_not_name": 1}', NULL),
    ('trip_uuid', true, '{"uber_trip_uuid": "AAAAAAAA-1111-4111-8111-11111111111A"}', NULL),
    ('trip_uuid', false, '{"uber_trip_uuid": "11111111-1111-4111-8111-11111111111"}', NULL),
    ('trip_uuid', false, '{"uber_trip_uuid": "11111111111141118111111111111111"}', NULL),
    ('trip_uuid', false, '{"uber_trip_uuid": "11111111-1111-4111-8111-11111111111g"}', NULL),
    ('trip_uuid', false, '{"uber_trip_uuid": null}', NULL),
    ('trip_uuid', false, '{"uber_trip_uuid": 11111111}', NULL),
    ('trip_ref_uuid', true, '{"uber_driver_uuid": "22222222-2222-4222-8222-22222222222B"}', NULL),
    ('trip_ref_uuid', true, '{"uber_vehicle_uuid": "44444444-4444-4444-8444-444444444444"}', NULL),
    ('trip_ref_uuid', false, '{"uber_driver_uuid": "22222222"}', NULL),
    ('trip_ref_uuid', false, '{"uber_vehicle_uuid": ""}', NULL),
    ('trip_ref_uuid', false, '{"uber_driver_uuid": 2}', NULL),
    ('trip_text', true, '{"plate": " x "}', NULL),
    ('trip_text', true, '{"plate": " "}', NULL),
    ('trip_text', true, '{"pickup_address": null}', NULL),
    ('trip_text', false, '{"plate": ""}', NULL),
    ('trip_text', false, '{"plate": "   "}', NULL),
    ('trip_text', false, '{"driver_last_name": "\t\n\r"}', NULL),
    ('trip_text', false, '{"payment_method": "\u000b\f"}', NULL),
    ('trip_text', false, '{"service_type": 3}', NULL),
    ('trip_time', true, '{"started_at": "2028-02-29 10:05:00"}', NULL),
    ('trip_time', true, '{"arrived_at": "2000-02-29 23:59:59"}', NULL),
    ('trip_time', true, '{"arrived_at": "0001-01-01 00:00:00"}', NULL),
    ('trip_time', true, '{"started_at": null}', NULL),
    ('trip_time', false, '{"started_at": "2026-02-29 10:05:00"}', NULL),
    ('trip_time', false, '{"started_at": "2100-02-29 10:05:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-04-31 10:05:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01 24:00:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01 23:60:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01 23:59:60"}', NULL),
    ('trip_time', false, '{"arrived_at": "0000-01-01 10:25:00"}', NULL),
    ('trip_time', false, '{"arrived_at": "2026-13-01 10:25:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01T10:05:00"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01 10:05"}', NULL),
    ('trip_time', false, '{"started_at": "2026-12-01 10:05:00.000"}', NULL),
    ('trip_time', false, '{"ordered_at": "2026-02-30 10:00:00"}', NULL),
    ('trip_time', false, '{"started_at": 1}', NULL),
    ('trip_distance', true, '{"distance_km": 0}', NULL),
    ('trip_distance', true, '{"distance_km": -0}', NULL),
    ('trip_distance', true, '{"distance_km": 12.5}', NULL),
    ('trip_distance', true, '{"distance_km": 12.123456}', NULL),
    ('trip_distance', true, '{"distance_km": 999999.999999}', NULL),
    ('trip_distance', true, '{"distance_km": 1234567}', NULL),
    ('trip_distance', true, '{"distance_km": 1000000}', NULL),
    ('trip_distance', true, '{"distance_km": 9999999.999}', NULL),
    ('trip_distance', true, '{"distance_km": 9999999.999999}', NULL),
    ('trip_distance', true, '{"distance_km": null}', NULL),
    ('trip_distance', false, '{"distance_km": 1e-7}', NULL),
    ('trip_distance', false, '{"distance_km": 12.1234567}', NULL),
    ('trip_distance', false, '{"distance_km": 10000000}', NULL),
    ('trip_distance', false, '{"distance_km": 10000000.5}', NULL),
    ('trip_distance', false, '{"distance_km": -1}', NULL),
    ('trip_distance', false, '{"distance_km": "7.5"}', NULL),
    ('trip_status', true, '{"status": "rider_cancelled"}', NULL),
    ('trip_status', true, '{"status": "driver_cancelled"}', NULL),
    ('trip_status', true, '{"status": "completed"}', NULL),
    ('trip_status', true, '{"status": "delivery_failed"}', NULL),
    ('trip_status', true, '{"status": "failed"}', NULL),
    ('trip_status', true, '{"status": "fare_split"}', NULL),
    ('trip_status_word', false, '{"status": "refunded"}', NULL),
    ('trip_status_word', false, '{"status": "payment_failed"}', NULL),
    ('trip_status_word', false, '{"status": "reserved"}', NULL),
    ('trip_status_word', false, '{"status": "no_show"}', NULL),
    ('trip_status_word', false, '{"status": "rider_canceled"}', NULL),
    ('trip_status_word', false, '{"status": "offered"}', NULL),
    ('trip_status_word', false, '{"status": "scheduled"}', NULL),
    ('trip_status_word', false, '{"status": "Completed"}', NULL),
    ('trip_status_word', false, '{"status": "canceled"}', NULL),
    ('trip_status_word', false, '{"status": " x "}', NULL),
    ('trip_status_word', false, '{"status": "completed "}', NULL),
    ('trip_status_word', false, '{"status": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}', NULL),
    ('trip_status_word', false, '{"status": "😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀"}', NULL),
    ('trip_status', false, '{"status": "😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀😀"}', NULL),
    ('trip_status', false, '{"status": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}', NULL),
    ('trip_status', false, '{"status": ""}', NULL),
    ('trip_status', false, '{"status": "   "}', NULL),
    ('trip_status', false, '{"status": "\t\n"}', NULL),
    ('trip_status', false, '{"status": 3}', NULL),
    ('trip_status', false, '{"status": true}', NULL),
    ('trip_status', false, '{"status": ["completed"]}', NULL),
    ('trip_status', false, '{"status": null}', NULL),
    ('trip_position', true, '{"vehicle_position_at_dispatch": {"lat": 90, "lon": -180}}', NULL),
    ('trip_position', true, '{"vehicle_position_at_dispatch": {"lat": -90, "lon": 180}}', NULL),
    ('trip_position', true, '{"vehicle_position_at_dispatch": null}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": {"lat": 90.5, "lon": 7.1}}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": {"lat": 51.5, "lon": 180.0001}}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": {"lat": -91, "lon": 7.1}}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": {"lat": "51.5", "lon": 7.1}}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": {"lat": 51.5}}', NULL),
    ('trip_position', false, '{"vehicle_position_at_dispatch": [51.5, 7.1]}', NULL),
    ('trip_cents', true, '{"fare_cents": 0}', NULL),
    ('trip_cents', true, '{"fare_cents": 18.0}', NULL),
    ('trip_cents', true, '{"rider_total_cents": 999999999}', NULL),
    ('trip_cents', true, '{"fare_cents": null}', NULL),
    ('trip_cents', false, '{"fare_cents": -1}', NULL),
    ('trip_cents', false, '{"fare_cents": 18.5}', NULL),
    ('trip_cents', false, '{"rider_total_cents": 1000000000}', NULL),
    ('trip_cents', false, '{"fare_cents": "1850"}', NULL),
    ('trip_day', true, '{"dispatched_at": null}', NULL),
    ('trip_day', true, '{"ordered_at": null}', NULL),
    ('trip_day', true, '{"ordered_at": "2026-12-01 23:54:00", "dispatched_at": "2026-12-01 23:55:00", "started_at": "2026-12-02 00:05:00"}', NULL),
    ('trip_day', false, '{"dispatched_at": null, "ordered_at": null}', NULL)
  ) AS x(rule, accept, patch, drop_key)
-- uber trip fixtures: end
  LOOP
    v_trip := CASE WHEN jsonb_typeof(f.patch::jsonb) = 'object'
                   THEN (v_base || f.patch::jsonb) - coalesce(f.drop_key, '')
                   ELSE f.patch::jsonb END;
    PERFORM _utk_ok(format('one rule: %s %s %s is %s', f.rule, f.patch, coalesce('without ' || f.drop_key, ''),
                           CASE WHEN f.accept THEN 'accepted' ELSE 'refused' END),
      app_private.uber_trip_valid(v_trip) IS NOT DISTINCT FROM f.accept);
    IF NOT f.accept THEN v_rules := array_append(v_rules, f.rule); END IF;
  END LOOP;
  PERFORM _utk_ok('one rule control: the base trip is accepted', app_private.uber_trip_valid(v_base));
  PERFORM _utk_ok('one rule control: every rule has a refused row',
    (SELECT count(DISTINCT r) FROM unnest(v_rules) r) = 12);
END $$;

-- ─── 4. apply ───────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  -- ordered on the 1st, dispatched and started after midnight: D1 dates it by the dispatch, the 2nd
  t1 jsonb := _utk_trip('22222222-2222-4222-8222-222222222201', 'completed', '2026-12-01 23:58:00', '2026-12-02 00:05:00',
                        '{"dispatched_at": "2026-12-02 00:01:00"}');
  -- cancelled: the day it was ordered
  t2 jsonb := _utk_trip('22222222-2222-4222-8222-222222222202', 'rider_cancelled', '2026-12-02 09:00:00', NULL,
                        '{"payment_method": null, "distance_km": null, "vehicle_position_at_dispatch": null}');
  t3 jsonb := _utk_trip('22222222-2222-4222-8222-222222222203', 'completed', '2026-12-03 08:00:00', '2026-12-03 08:10:00',
                        '{"payment_method": "card"}');
  r jsonb; v_imp uuid; v_raw jsonb; v_t record;
  c_headers constant jsonb := '["Datum/Uhrzeit Auftragseingang", "Uhrzeit der Auftragsuebermittlung", "Geplante Abholzeit", "Datum der Fahrt", "Fahrtstatus", "Standort des Fahrzeugs bei Auftragsuebermittlung", "Uhrzeit des Fahrtbeginns", "Uhrzeit des Fahrtendes", "Kennzeichen", "Fahrzeugtyp", "Fahrername", "Fahrpreis", "Trinkgeld", "Kilometer", "Zahlungsart", "Abholort", "Zielort", "Vorreservierte Fahrt"]';
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-01', DATE '2026-12-05',
         ARRAY[DATE '2026-12-02', DATE '2026-12-03', DATE '2026-12-04'], jsonb_build_array(t1, t2, t3));
  PERFORM _utk_ok('apply: ok with five entries, one per day',
    (r ->> 'ok')::boolean AND jsonb_array_length(r -> 'days') = 5);
  PERFORM _utk_ok('apply: the 1st was not ready, nothing written, held back as partner_not_ready',
    r -> 'days' -> 0 ->> 'outcome' = 'partner_not_ready' AND r -> 'days' -> 0 -> 'held_back' = '[{"reason": "partner_not_ready"}]');
  PERFORM _utk_ok('apply D1: the 2nd holds the ride dispatched after midnight and the cancelled one, both inserted',
    r -> 'days' -> 1 ->> 'outcome' = 'imported' AND (r -> 'days' -> 1 ->> 'inserted')::int = 2);
  PERFORM _utk_ok('apply: the 3rd holds one', (r -> 'days' -> 2 ->> 'inserted')::int = 1);
  PERFORM _utk_ok('apply: a ready day with no trip is nothing_to_import', r -> 'days' -> 3 ->> 'outcome' = 'nothing_to_import');
  PERFORM _utk_ok('apply: the 5th was not ready', r -> 'days' -> 4 ->> 'outcome' = 'partner_not_ready');
  PERFORM _utk_ok('apply: no trip of the unready 1st or 5th exists',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE company_id = co AND trip_date IN ('2026-12-01', '2026-12-05')));

  SELECT id INTO v_imp FROM fahrtenbuch_imports WHERE company_id = co AND year = 2026 AND month = 12 AND source = 'uber_pull';
  PERFORM _utk_ok('apply: one pull import for the month', v_imp IS NOT NULL
    AND (SELECT count(*) FROM fahrtenbuch_imports WHERE company_id = co AND source = 'uber_pull') = 1);
  PERFORM _utk_ok('apply: the import has no uploader, is confirmed and counts three rows',
    (SELECT imported_by IS NULL AND status = 'confirmed' AND row_count = 3 AND NOT is_simulated
       FROM fahrtenbuch_imports WHERE id = v_imp));
  PERFORM _utk_ok('apply: the import carries the importer''s 18 headers in order',
    (SELECT source_columns_json FROM fahrtenbuch_imports WHERE id = v_imp) = c_headers);

  SELECT * INTO v_t FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222201';
  v_raw := v_t.raw_data_json;
  PERFORM _utk_ok('apply D1: the ride dispatched after midnight is dated the 2nd', v_t.trip_date = DATE '2026-12-02');
  PERFORM _utk_ok('apply: the ride''s facts', v_t.import_id = v_imp AND v_t.trip_status = 'completed' AND NOT v_t.is_canceled
    AND v_t.original_driver_name = 'Max Muster' AND v_t.assigned_driver_name = 'Max Muster'
    AND v_t.price_amount = 18.50 AND v_t.cash_amount = 18.50 AND v_t.online_amount = 0
    AND v_t.source_row_key = 'uber_trip:22222222-2222-4222-8222-222222222201'
    AND v_t.source_row_key_basis = 'uber_trip_uuid' AND v_t.currency = 'EUR'
    AND v_t.route_start LIKE 'Musterstrasse 1%' AND v_t.duration_minutes = 20);
  PERFORM _utk_ok('apply: start and end instants are the wall times in Berlin',
    v_t.start_at = '2026-12-02 00:05:00+01'::timestamptz AND v_t.end_at = '2026-12-02 00:25:00+01'::timestamptz
    AND v_t.time_source = 'source_start_end');
  PERFORM _utk_ok('apply D4: the order instant is read from the raw cells', v_t.order_transmitted_at IS NOT NULL);
  PERFORM _utk_ok('apply D3: the raw object holds the 18 importer columns and the eight uber keys',
    (SELECT count(*) FROM jsonb_object_keys(v_raw)) = 26
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(c_headers) h WHERE NOT v_raw ? h));
  PERFORM _utk_ok('apply D3: the importer''s words',
    v_raw ->> 'Fahrtstatus' = 'Abgeschlossen' AND v_raw ->> 'Zahlungsart' = 'Bargeld' AND v_raw ->> 'Fahrpreis' = '18.50'
    AND v_raw ->> 'Kilometer' = '7.5' AND v_raw ->> 'Datum der Fahrt' = '2026-12-02'
    AND v_raw ->> 'Standort des Fahrzeugs bei Auftragsuebermittlung' = '51.5 7.1'
    AND v_raw ->> 'uber_rider_total' = '20.00' AND v_raw ->> 'uber_trip_uuid' = '22222222-2222-4222-8222-222222222201');
  PERFORM _utk_ok('apply D2: Trinkgeld, Geplante Abholzeit and Vorreservierte Fahrt are JSON null',
    jsonb_typeof(v_raw -> 'Trinkgeld') = 'null' AND jsonb_typeof(v_raw -> 'Geplante Abholzeit') = 'null'
    AND jsonb_typeof(v_raw -> 'Vorreservierte Fahrt') = 'null');

  SELECT * INTO v_t FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222202';
  PERFORM _utk_ok('apply: a cancelled ride is Storniert, cancelled, with no clock times',
    v_t.raw_data_json ->> 'Fahrtstatus' = 'Storniert' AND v_t.is_canceled AND v_t.trip_status = 'cancelled'
    AND v_t.trip_date = DATE '2026-12-02' AND v_t.start_at IS NULL AND v_t.start_time IS NULL
    AND v_t.cash_amount = 0 AND v_t.online_amount = 0
    AND v_t.raw_data_json ->> 'Zahlungsart' = 'Uber App' AND jsonb_typeof(v_t.raw_data_json -> 'Kilometer') = 'null'
    AND jsonb_typeof(v_t.raw_data_json -> 'Standort des Fahrzeugs bei Auftragsuebermittlung') = 'null');
  PERFORM _utk_ok('apply: a card ride is Uber App and online money',
    (SELECT raw_data_json ->> 'Zahlungsart' = 'Uber App' AND online_amount = 18.50 AND cash_amount = 0
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222203'));

  -- the same answer again changes nothing
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-01', DATE '2026-12-05',
         ARRAY[DATE '2026-12-02', DATE '2026-12-03', DATE '2026-12-04'], jsonb_build_array(t1, t2, t3));
  PERFORM _utk_ok('apply: a repeat inserts nothing and reports the days unchanged',
    r -> 'days' -> 1 ->> 'outcome' = 'unchanged' AND (r -> 'days' -> 1 ->> 'unchanged')::int = 2
    AND (SELECT count(*) FROM fahrtenbuch_trips WHERE company_id = co AND uber_trip_uuid IS NOT NULL) = 3
    AND (SELECT row_count FROM fahrtenbuch_imports WHERE id = v_imp) = 3);

  -- Uber now describes a stored trip differently: counted, never written
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-02', DATE '2026-12-02', ARRAY[DATE '2026-12-02'],
         jsonb_build_array(t1 || '{"fare_cents": 1900}', t2));
  PERFORM _utk_ok('apply: a changed trip is counted as changed_seen',
    (r -> 'days' -> 0 ->> 'changed_seen')::int = 1 AND (r -> 'days' -> 0 ->> 'unchanged')::int = 1
    AND r -> 'days' -> 0 ->> 'outcome' = 'unchanged');
  PERFORM _utk_ok('apply: and the stored trip keeps its fare',
    (SELECT price_amount = 18.50 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222201'));

  -- a new trip on a day already pulled is added
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-02', DATE '2026-12-02', ARRAY[DATE '2026-12-02'],
         jsonb_build_array(t1, t2, _utk_trip('22222222-2222-4222-8222-222222222204', 'completed', '2026-12-02 12:00:00', '2026-12-02 12:05:00')));
  PERFORM _utk_ok('apply: a later trip of a pulled day is inserted',
    (r -> 'days' -> 0 ->> 'inserted')::int = 1 AND (SELECT row_count FROM fahrtenbuch_imports WHERE id = v_imp) = 4);

  -- the measured case: dispatched on the 3rd at 23:55, started on the 4th at 00:05, belongs to the 3rd
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-03', DATE '2026-12-04', ARRAY[DATE '2026-12-03', DATE '2026-12-04'],
         jsonb_build_array(t3, _utk_trip('22222222-2222-4222-8222-222222222206', 'completed', '2026-12-03 23:54:00', '2026-12-04 00:05:00')));
  PERFORM _utk_ok('apply D1: a ride dispatched before midnight and started after is written to its dispatch day',
    (r -> 'days' -> 0 ->> 'inserted')::int = 1 AND (r -> 'days' -> 0 ->> 'unchanged')::int = 1
    AND r -> 'days' -> 1 ->> 'outcome' = 'nothing_to_import'
    AND (SELECT trip_date = DATE '2026-12-03' AND raw_data_json ->> 'Datum der Fahrt' = '2026-12-03'
           AND start_at = '2026-12-04 00:05:00+01'::timestamptz
           FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222206'));
  PERFORM _utk_ok('apply D1 control: the start day holds no trip of that ride',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE company_id = co AND uber_trip_uuid IS NOT NULL AND trip_date = DATE '2026-12-04'));

  -- a range over a month boundary writes into two imports
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-11-30', DATE '2026-12-01', ARRAY[DATE '2026-11-30', DATE '2026-12-01'],
         jsonb_build_array(_utk_trip('22222222-2222-4222-8222-222222222205', 'completed', '2026-11-30 10:00:00', '2026-11-30 10:05:00')));
  PERFORM _utk_ok('apply: a November trip goes to the November pull import',
    (SELECT i.month = 11 AND i.source = 'uber_pull' FROM fahrtenbuch_trips t JOIN fahrtenbuch_imports i ON i.id = t.import_id
       WHERE t.uber_trip_uuid = '22222222-2222-4222-8222-222222222205'));

  PERFORM _utk_ok('apply: a company that is not active gets company_blocked and nothing',
    (SELECT public.fahrtenbuch_uber_trips_apply(gen_random_uuid(), DATE '2026-12-01', DATE '2026-12-01', ARRAY[]::date[], '[]') ->> 'reason') = 'company_blocked');

  -- a lapsed subscription: refused like an inactive company, nothing written
  UPDATE companies SET subscription_expires_at = now() - interval '1 day' WHERE id = co;
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-06', DATE '2026-12-06', ARRAY[DATE '2026-12-06'],
         jsonb_build_array(_utk_trip('22222222-2222-4222-8222-222222222207', 'completed', '2026-12-06 10:00:00', '2026-12-06 10:05:00')));
  PERFORM _utk_ok('apply: a company whose subscription has expired gets company_blocked and nothing',
    r ->> 'reason' = 'company_blocked' AND NOT (r ->> 'ok')::boolean
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222207'));
  UPDATE companies SET subscription_expires_at = NULL, subscription_status = 'inactive' WHERE id = co;
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-06', DATE '2026-12-06', ARRAY[DATE '2026-12-06'],
         jsonb_build_array(_utk_trip('22222222-2222-4222-8222-222222222207', 'completed', '2026-12-06 10:00:00', '2026-12-06 10:05:00')));
  PERFORM _utk_ok('apply: a company whose subscription is not active gets company_blocked and nothing',
    r ->> 'reason' = 'company_blocked'
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222207'));
  UPDATE companies SET subscription_status = 'active' WHERE id = co;
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-12-06', DATE '2026-12-06', ARRAY[DATE '2026-12-06'],
         jsonb_build_array(_utk_trip('22222222-2222-4222-8222-222222222207', 'completed', '2026-12-06 10:00:00', '2026-12-06 10:05:00')));
  PERFORM _utk_ok('apply control: the same company with a live subscription is written',
    (r ->> 'ok')::boolean AND r -> 'days' -> 0 ->> 'outcome' = 'imported'
    AND EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '22222222-2222-4222-8222-222222222207'));
END $$;

-- ─── the uploaded day, and a pulled day taking an upload ────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_up uuid; r jsonb; v_hint text;
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status)
  VALUES (co, 10, 2026, 'upload.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed') RETURNING id INTO v_up;
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
  VALUES (co, v_up, DATE '2026-10-05', 'Max Muster', 'Max Muster');

  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-10-05', DATE '2026-10-05', ARRAY[DATE '2026-10-05'],
         jsonb_build_array(_utk_trip('33333333-3333-4333-8333-333333333301', 'completed', '2026-10-05 10:00:00', '2026-10-05 10:05:00')));
  PERFORM _utk_ok('upload: a ready day that holds an uploaded trip is day_uploaded and writes nothing',
    r -> 'days' -> 0 ->> 'outcome' = 'day_uploaded' AND r -> 'days' -> 0 -> 'held_back' = '[{"reason": "day_uploaded"}]'
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333301'));

  BEGIN
    INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
    VALUES (co, v_up, DATE '2026-12-02', 'Max Muster', 'Max Muster');
    RAISE EXCEPTION 'day_pulled did not fire';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM _utk_ok('day_pulled: an upload may not add a trip to a pulled day (HINT day_pulled)', v_hint = 'day_pulled');
  END;
  PERFORM _utk_ok('day_pulled control: an upload trip on an unpulled day is fine',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-10-06'', ''x'', ''x'')', co, v_up)) = 'ok');
  PERFORM _utk_ok('day_pulled control: another company''s upload on that date is fine',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-12-02'', ''x'', ''x'')',
                      'c0000000-0000-4000-8000-00000000000b',
                      (SELECT id FROM fahrtenbuch_imports LIMIT 1))) IN ('ok', '23503'));
END $$;

-- ─── the after-midnight ride: the label decides on both sides ───────────────
-- An upload's "Datum der Fahrt" and a pulled trip's day are both the dispatch
-- day, so an upload labelled D and a pull of D collide, and a ride labelled D-1
-- that started on D is a D-1 ride for the pull too: it holds nothing on D back.

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_up uuid; r jsonb; v_hint text;
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status)
  VALUES (co, 9, 2026, 'upload-sept.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed') RETURNING id INTO v_up;

  -- upload first: labelled the 13th (dispatched 23:58), started the 14th at 00:15 Berlin
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, start_at, end_at, time_zone, time_source)
  VALUES (co, v_up, DATE '2026-09-13', 'Max Muster', 'Max Muster', TIMESTAMPTZ '2026-09-14 00:15:00 Europe/Berlin',
          TIMESTAMPTZ '2026-09-14 00:35:00 Europe/Berlin', 'Europe/Berlin', 'source_start_end');
  PERFORM _utk_ok('after midnight: the upload keeps its real start',
    (SELECT start_at FROM fahrtenbuch_trips WHERE import_id = v_up AND trip_date = DATE '2026-09-13')
      = TIMESTAMPTZ '2026-09-14 00:15:00 Europe/Berlin');
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-14', DATE '2026-09-14', ARRAY[DATE '2026-09-14'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444401', 'completed', '2026-09-14 10:00:00', '2026-09-14 10:05:00')));
  PERFORM _utk_ok('after midnight: an upload labelled D-1 that started on D does not hold D back',
    r -> 'days' -> 0 ->> 'outcome' = 'imported'
    AND EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '44444444-4444-4444-8444-444444444401'));
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-13', DATE '2026-09-13', ARRAY[DATE '2026-09-13'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444402', 'completed', '2026-09-13 23:57:00', '2026-09-14 00:15:00')));
  PERFORM _utk_ok('after midnight: an upload labelled D and a pull of D collide: day_uploaded, nothing written',
    r -> 'days' -> 0 ->> 'outcome' = 'day_uploaded' AND r -> 'days' -> 0 -> 'held_back' = '[{"reason": "day_uploaded"}]'
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '44444444-4444-4444-8444-444444444402'));

  -- control: no upload on the 28th, and the upload labelled the 27th sits beside it
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, start_at, end_at, time_zone, time_source)
  VALUES (co, v_up, DATE '2026-09-27', 'Max Muster', 'Max Muster', TIMESTAMPTZ '2026-09-27 22:00:00 Europe/Berlin',
          TIMESTAMPTZ '2026-09-27 22:20:00 Europe/Berlin', 'Europe/Berlin', 'source_start_end');
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-28', DATE '2026-09-28', ARRAY[DATE '2026-09-28'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444403', 'completed', '2026-09-28 10:00:00', '2026-09-28 10:05:00')));
  PERFORM _utk_ok('after midnight control: an upload labelled D-1 that started on D-1 does not hold D back',
    r -> 'days' -> 0 ->> 'outcome' = 'imported');

  -- NULL start_at: the label is all there is, and all that is read
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
  VALUES (co, v_up, DATE '2026-09-03', 'Max Muster', 'Max Muster');
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-04', DATE '2026-09-04', ARRAY[DATE '2026-09-04'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444404', 'completed', '2026-09-04 10:00:00', '2026-09-04 10:05:00')));
  PERFORM _utk_ok('after midnight: an upload with no start_at labelled D-1 does not hold D back',
    r -> 'days' -> 0 ->> 'outcome' = 'imported');
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
  VALUES (co, v_up, DATE '2026-09-05', 'Max Muster', 'Max Muster');
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-05', DATE '2026-09-05', ARRAY[DATE '2026-09-05'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444405', 'completed', '2026-09-05 10:00:00', '2026-09-05 10:05:00')));
  PERFORM _utk_ok('after midnight: an upload with no start_at labelled D holds D back',
    r -> 'days' -> 0 ->> 'outcome' = 'day_uploaded');

  -- the other order: pull the 21st first (dispatched 00:01, started 00:20), then uploads around it
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-09-21', DATE '2026-09-21', ARRAY[DATE '2026-09-21'],
         jsonb_build_array(_utk_trip('44444444-4444-4444-8444-444444444406', 'completed', '2026-09-21 00:00:00', '2026-09-21 00:20:00')));
  PERFORM _utk_ok('after midnight: the 21st was pulled', r -> 'days' -> 0 ->> 'outcome' = 'imported');
  PERFORM _utk_ok('after midnight: an upload labelled D-1 that started on a pulled D is accepted (it is a D-1 ride)',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, start_at, end_at, time_zone, time_source) VALUES (%L, %L, DATE ''2026-09-20'', ''x'', ''x'', TIMESTAMPTZ ''2026-09-21 00:15:00 Europe/Berlin'', TIMESTAMPTZ ''2026-09-21 00:35:00 Europe/Berlin'', ''Europe/Berlin'', ''source_start_end'')', co, v_up)) = 'ok');
  BEGIN
    INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, start_at, end_at, time_zone, time_source)
    VALUES (co, v_up, DATE '2026-09-21', 'Max Muster', 'Max Muster', TIMESTAMPTZ '2026-09-21 09:15:00 Europe/Berlin',
            TIMESTAMPTZ '2026-09-21 09:35:00 Europe/Berlin', 'Europe/Berlin', 'source_start_end');
    RAISE EXCEPTION 'day_pulled did not fire';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM _utk_ok('after midnight: an upload labelled the pulled day is refused (HINT day_pulled)',
      v_hint = 'day_pulled');
  END;
  PERFORM _utk_ok('after midnight: an upload with no start_at labelled the pulled day is refused',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-09-21'', ''x'', ''x'')', co, v_up)) = 'P0001');
  PERFORM _utk_ok('after midnight control: an upload labelled the 19th, before the pulled day, is fine',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-09-19'', ''x'', ''x'')', co, v_up)) = 'ok');
END $$;

-- ─── a simulated driver-week holds back its day, never the call ─────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_sim uuid; r jsonb; v_hint text;
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status, is_simulated)
  VALUES (co, 8, 2026, 'SIMULIERT-august.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed', true) RETURNING id INTO v_sim;
  -- Wednesday 5 August 2026: the week of 3 to 9 August holds a simulated trip of Max Muster
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, is_simulated)
  VALUES (co, v_sim, DATE '2026-08-05', 'Max Muster', 'Max Muster', true);

  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-08-04', DATE '2026-08-12',
         ARRAY[DATE '2026-08-04', DATE '2026-08-12'],
         jsonb_build_array(
           _utk_trip('55555555-5555-4555-8555-555555555501', 'completed', '2026-08-04 10:00:00', '2026-08-04 10:05:00'),
           _utk_trip('55555555-5555-4555-8555-555555555502', 'completed', '2026-08-12 10:00:00', '2026-08-12 10:05:00')));
  PERFORM _utk_ok('simulated week: the call does not fail', (r ->> 'ok')::boolean AND jsonb_array_length(r -> 'days') = 9);
  PERFORM _utk_ok('simulated week: the day is refused with the reason simulated_week',
    r -> 'days' -> 0 ->> 'outcome' = 'refused' AND r -> 'days' -> 0 -> 'held_back' = '[{"reason": "simulated_week"}]'
    AND (r -> 'days' -> 0 ->> 'inserted')::int = 0);
  PERFORM _utk_ok('simulated week: nothing of that day was written',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '55555555-5555-4555-8555-555555555501'));
  PERFORM _utk_ok('simulated week: another day of the same call, in a free week, is imported',
    r -> 'days' -> 8 ->> 'outcome' = 'imported' AND (r -> 'days' -> 8 ->> 'inserted')::int = 1
    AND EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = '55555555-5555-4555-8555-555555555502'));
  PERFORM _utk_ok('simulated week: the pull import counts only the imported trip',
    (SELECT row_count FROM fahrtenbuch_imports WHERE company_id = co AND source = 'uber_pull' AND year = 2026 AND month = 8) = 1);
  PERFORM _utk_ok('simulated week: the day entry is storable on the run',
    (SELECT public.uber_trip_pull_settle(
       public.uber_trip_pull_claim(co, ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date - 6,
                                       ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date),
       'refused', NULL, 0, 0, 0, '[{"reason": "simulated_week"}]')));
  PERFORM _utk_ok('simulated week: held_back still refuses an unknown reason',
    _utk_state('SELECT app_private.uber_trip_held_back_ok(''[{"reason": "other"}]'')::int / 0') = '22012'
    AND NOT app_private.uber_trip_held_back_ok('[{"reason": "other"}]'));

  -- control: any other exception still propagates, it is not turned into a held day
  CREATE FUNCTION pg_temp._utk_boom() RETURNS trigger LANGUAGE plpgsql AS $f$
  BEGIN
    IF NEW.original_driver_name = 'Probe Fehler' THEN
      RAISE EXCEPTION 'another refusal' USING ERRCODE = 'P0001', HINT = 'something_else';
    END IF;
    RETURN NEW;
  END $f$;
  CREATE TRIGGER _utk_boom BEFORE INSERT ON fahrtenbuch_trips FOR EACH ROW EXECUTE FUNCTION pg_temp._utk_boom();
  BEGIN
    PERFORM public.fahrtenbuch_uber_trips_apply(co, DATE '2026-08-18', DATE '2026-08-18', ARRAY[DATE '2026-08-18'],
      jsonb_build_array(_utk_trip('55555555-5555-4555-8555-555555555503', 'completed', '2026-08-18 10:00:00', '2026-08-18 10:05:00',
                                  '{"driver_first_name": "Probe", "driver_last_name": "Fehler"}')));
    RAISE EXCEPTION 'the other refusal was swallowed';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    PERFORM _utk_ok('simulated week control: a refusal with another hint still aborts the call', v_hint = 'something_else');
  END;
  DROP TRIGGER _utk_boom ON fahrtenbuch_trips;
END $$;

-- ─── 5. forgery ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co  constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_pull uuid := (SELECT id FROM fahrtenbuch_imports WHERE company_id = co AND source = 'uber_pull' AND month = 12);
  v_up   uuid := (SELECT id FROM fahrtenbuch_imports WHERE company_id = co AND source = 'upload' LIMIT 1);
  ins_imp text := 'INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source) VALUES (%L, 9, 2026, ''f.xlsx'', %L, %L)';
  ins_trip text := 'INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, uber_trip_uuid) VALUES (%L, %L, DATE ''2026-09-01'', ''x'', ''x'', %L)';
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['authenticated', 'service_role'] LOOP
    PERFORM _utk_ok('forgery: ' || v_role || ' cannot file a pull import',
      _utk_try(v_role, CASE WHEN v_role = 'authenticated' THEN adm END, format(ins_imp, co, adm, 'uber_pull')) LIKE 'ERR 42501 pull_import_refused %');
    PERFORM _utk_ok('forgery: ' || v_role || ' cannot write a pulled trip',
      _utk_try(v_role, CASE WHEN v_role = 'authenticated' THEN adm END, format(ins_trip, co, v_up, gen_random_uuid())) LIKE 'ERR 42501 pull_trip_refused %');
    PERFORM _utk_ok('forgery: ' || v_role || ' cannot add a trip to a pull import',
      _utk_try(v_role, CASE WHEN v_role = 'authenticated' THEN adm END,
        format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-09-01'', ''x'', ''x'')', co, v_pull))
        LIKE 'ERR 42501 pull_trip_refused %');
  END LOOP;
  PERFORM _utk_ok('forgery: anon is refused', _utk_try('anon', NULL, format(ins_imp, co, adm, 'uber_pull')) LIKE 'ERR 42501%');
  PERFORM _utk_ok('forgery control: an administrator''s ordinary upload import still works',
    _utk_try('authenticated', adm, format(ins_imp, co, adm, 'upload')) = 'rows 1');
  PERFORM _utk_ok('forgery control: an ordinary upload trip on an unpulled day still works',
    _utk_try('authenticated', adm,
      format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-09-02'', ''x'', ''x'')', co, v_up)) = 'rows 1');

  PERFORM _utk_ok('source: it never changes, even for the owner',
    _utk_state(format('UPDATE fahrtenbuch_imports SET source = %L WHERE id = %L', 'upload', v_pull)) = '42501');
  PERFORM _utk_ok('source: an upload import cannot become a pull import either',
    _utk_state(format('UPDATE fahrtenbuch_imports SET source = %L WHERE id = %L', 'uber_pull', v_up)) = '42501');
  PERFORM _utk_ok('source control: another column of a pull import can change',
    _utk_state(format('UPDATE fahrtenbuch_imports SET file_name = %L WHERE id = %L', 'renamed', v_pull)) = 'ok');
  PERFORM _utk_ok('imported_by: an upload import with no uploader is refused',
    _utk_state(format('INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by) VALUES (%L, 8, 2026, ''n.xlsx'', NULL)', co)) = '23514');
  PERFORM _utk_ok('source: a third value is refused',
    _utk_state(format('INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source) VALUES (%L, 8, 2026, ''n.xlsx'', %L, ''other'')', co, adm)) = '23514');
  PERFORM _utk_ok('one pull import per company and month',
    _utk_state(format('INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, source) VALUES (%L, 12, 2026, ''n.xlsx'', NULL, ''uber_pull'')', co)) = '23505');

  PERFORM _utk_ok('append-only: uber_trip_uuid cannot be changed',
    _utk_state('UPDATE fahrtenbuch_trips SET uber_trip_uuid = gen_random_uuid() WHERE uber_trip_uuid IS NOT NULL') = 'P0001'
    OR _utk_state('UPDATE fahrtenbuch_trips SET uber_trip_uuid = gen_random_uuid() WHERE uber_trip_uuid IS NOT NULL') <> 'ok');
  PERFORM _utk_ok('append-only: the raw record cannot be changed',
    _utk_state('UPDATE fahrtenbuch_trips SET raw_data_json = ''{}'' WHERE uber_trip_uuid IS NOT NULL') <> 'ok');
  PERFORM _utk_ok('append-only control: the assignment note can',
    _utk_state('UPDATE fahrtenbuch_trips SET assignment_note = ''n'' WHERE uber_trip_uuid IS NOT NULL') = 'ok');
  PERFORM _utk_ok('row key: a pulled key with the wrong basis is refused',
    _utk_state(format('INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, source_row_key, source_row_key_basis, uber_trip_uuid) VALUES (%L, %L, DATE ''2026-09-09'', ''x'', ''x'', ''uber_trip:44444444-4444-4444-8444-444444444444'', ''derived_order_transmission'', gen_random_uuid())', co, v_pull)) = '23514');
END $$;

-- ─── 6. settle ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_today date := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_run uuid := public.uber_trip_pull_claim(co, v_today - 3, v_today);
BEGIN
  PERFORM _utk_ok('settle: a claimed run exists', v_run IS NOT NULL);
  PERFORM _utk_ok('settle: authenticated may not call it',
    _utk_try('authenticated', 'a0000000-0000-4000-8000-000000000001',
      format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, NULL)', v_run)) LIKE 'ERR 42501%');
  PERFORM _utk_ok('settle: an unknown outcome is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''bogus'', NULL, 0, 0, 0, NULL)', v_run)) = '22023');
  PERFORM _utk_ok('settle: a long detail is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''failed'', repeat(''x'', 201), 0, 0, 0, NULL)', v_run)) = '22023');
  PERFORM _utk_ok('settle: a negative count is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, -1, 0, 0, NULL)', v_run)) = '22023');
  PERFORM _utk_ok('settle: held_back with a name is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, ''[{"reason": "day_uploaded", "name": "Max Muster"}]'')', v_run)) = '22023');
  PERFORM _utk_ok('settle: held_back with another reason is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, ''[{"reason": "other"}]'')', v_run)) = '22023');
  PERFORM _utk_ok('settle: held_back that is not an array is refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, ''{"reason": "day_uploaded"}'')', v_run)) = '22023');
  PERFORM _utk_ok('settle: six held_back entries are refused',
    _utk_state(format('SELECT public.uber_trip_pull_settle(%L, ''imported'', NULL, 0, 0, 0, %L)', v_run,
      (SELECT jsonb_agg('{"reason": "day_uploaded"}'::jsonb) FROM generate_series(1, 6)))) = '22023');
  PERFORM _utk_ok('settle: nothing was settled by the refusals', (SELECT outcome IS NULL FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('settle control: a valid settle returns true',
    public.uber_trip_pull_settle(v_run, 'day_uploaded', 'detail', 0, 0, 0, '[{"reason": "day_uploaded"}]'));
  PERFORM _utk_ok('settle: a second settle returns false and changes nothing',
    NOT public.uber_trip_pull_settle(v_run, 'failed', NULL, 9, 9, 9, NULL)
    AND (SELECT outcome = 'day_uploaded' AND rows_inserted = 0 FROM uber_trip_pull_runs WHERE id = v_run));
  PERFORM _utk_ok('settle: an unknown run returns false', NOT public.uber_trip_pull_settle(gen_random_uuid(), 'failed', NULL, 0, 0, 0, NULL));
  PERFORM _utk_ok('settle: a NULL run is refused',
    _utk_state('SELECT public.uber_trip_pull_settle(NULL, ''failed'', NULL, 0, 0, 0, NULL)') = '22023');
END $$;

-- ─── 7. the run table ───────────────────────────────────────────────────────

DO $$
DECLARE
  adm constant uuid := 'a0000000-0000-4000-8000-000000000001';
  vw  constant uuid := 'a0000000-0000-4000-8000-000000000003';
  bdm constant uuid := 'b0000000-0000-4000-8000-000000000001';
  stf constant uuid := '50000000-0000-4000-8000-000000000001';
  v_a bigint := (SELECT count(*) FROM uber_trip_pull_runs WHERE company_id = 'c0000000-0000-4000-8000-00000000000a');
  v_b bigint := (SELECT count(*) FROM uber_trip_pull_runs WHERE company_id = 'c0000000-0000-4000-8000-00000000000b');
BEGIN
  PERFORM _utk_ok('run table: both companies have rows to see', v_a > 0 AND v_b > 0);
  PERFORM _utk_ok('run table: an administrator of A sees A''s rows and none of B''s',
    _utk_try('authenticated', adm, 'SELECT 1 FROM uber_trip_pull_runs') = 'rows ' || v_a);
  PERFORM _utk_ok('run table: a viewer of A reads the same rows',
    _utk_try('authenticated', vw, 'SELECT 1 FROM uber_trip_pull_runs') = 'rows ' || v_a);
  PERFORM _utk_ok('run table: an administrator of B sees B''s rows only',
    _utk_try('authenticated', bdm, 'SELECT 1 FROM uber_trip_pull_runs') = 'rows ' || v_b);
  PERFORM _utk_ok('run table: platform staff with no context sees none',
    _utk_try('authenticated', stf, 'SELECT 1 FROM uber_trip_pull_runs') = 'rows 0');
  PERFORM _utk_ok('run table: anon is refused', _utk_try('anon', NULL, 'SELECT 1 FROM uber_trip_pull_runs') LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: service_role holds no SELECT (it reads through the functions)',
    _utk_try('service_role', NULL, 'SELECT 1 FROM uber_trip_pull_runs') LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: no client inserts',
    _utk_try('authenticated', adm, format('INSERT INTO uber_trip_pull_runs (company_id, day_key, occurrence_day) VALUES (%L, DATE ''2026-01-01'', DATE ''2026-01-02'')', 'c0000000-0000-4000-8000-00000000000a')) LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: no client updates',
    _utk_try('authenticated', adm, 'UPDATE uber_trip_pull_runs SET detail = ''x''') LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: no client deletes',
    _utk_try('authenticated', adm, 'DELETE FROM uber_trip_pull_runs') LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: service_role cannot write it directly either',
    _utk_try('service_role', NULL, 'DELETE FROM uber_trip_pull_runs') LIKE 'ERR 42501%');
  PERFORM _utk_ok('run table: it carries both context triggers',
    (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.uber_trip_pull_runs'::regclass
       AND tgname IN ('refuse_read_only_context_write', 'record_support_write') AND tgenabled = 'O') = 2);
  PERFORM _utk_ok('run table: deleting its company removes its runs',
    _utk_state('DELETE FROM uber_trip_pull_runs WHERE company_id = ''c0000000-0000-4000-8000-00000000000b''') = 'ok');
END $$;

-- ─── 8. the driver delete guard ─────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _utk_ok('guard: held_back is excluded from the driver delete guard, with a reason',
    EXISTS (SELECT 1 FROM app_private.driver_reference_json_exclusions()
             WHERE tbl = 'uber_trip_pull_runs' AND col = 'held_back' AND length(reason) > 20));
  PERFORM _utk_ok('guard control: the older exclusions are still there',
    (SELECT count(*) FROM app_private.driver_reference_json_exclusions()) >= 16);
END $$;

ROLLBACK;
