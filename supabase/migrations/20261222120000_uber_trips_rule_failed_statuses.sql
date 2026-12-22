-- ─── Uber trips: a rule for delivery_failed, failed and fare_split ───────────
--
-- Until now the pull had a rule for three statuses only: completed,
-- rider_cancelled, driver_cancelled (20261209120000). Any other word was held
-- back fail-closed and the whole operating day was settled unknown_status, so a
-- single such ride anchored the backfill and that day's trips never arrived.
--
-- Evidence from Reidey's own uber_trip_activity_rows (read-only survey): across
-- all time only three further words occur, and each describes an order that
-- produced no completed ride —
--   delivery_failed, failed: dispatched, never started (started_at absent),
--                            zero distance, a fee charged;
--   fare_split:              started but no distance and no drop-off, a fee.
-- payment_failed and reserved are documented by Uber but do not occur in the
-- data, so this migration gives them no rule (no guessing).
--
-- The conservative, statutory-safe reading (the Fahrtenbuch goes to a
-- Steuerberater): never fabricate a completed ride from such a row. The three
-- words are added to the ruled vocabulary and each is stored exactly as the two
-- known cancellations are — Storniert, is_canceled true, trip_status cancelled,
-- plausibility canceled, the fee in Fahrpreis, cash and online zero, no clock
-- times — so the ride log's completed-ride kilometres and revenue are untouched.
-- The word itself is kept verbatim in raw_data_json.uber_trip_status, so these
-- rides stay findable for a later look; a stored trip is append-only.
--
-- A pulled cancellation is flagged needs_review only when its own data is
-- inconsistent (status_suspect), the same rule as rider_cancelled and
-- driver_cancelled; the three words' normal shapes do not trigger it, so they
-- store unflagged. They are never flagged unknown_status: that review reason,
-- and trip_status 'unknown', belong to the upload path alone, an invariant
-- tests/rls/uber-trips-status.sql section 4 pins. Ruling these words needs no
-- change to the trip_status or review CHECK constraints.
--
-- Two functions are restated: app_private.uber_trip_valid (the vocabulary) and
-- public.fahrtenbuch_uber_trips_apply (the writer). The writer's only change is
-- that is_canceled and the plausibility now follow NOT completed rather than the
-- two named cancellations, so a newly-ruled word is stored consistently with the
-- CHECK (trip_status = 'cancelled') = is_canceled. Nothing else changes:
-- uber_trip_raw already writes Storniert for every non-completed word.

-- ─── 1. The vocabulary: six ruled words ──────────────────────────────────────

-- The strict check: the contract and a status that has a rule. The match is
-- exact, so Completed, a padded word and any other spelling have none.
CREATE OR REPLACE FUNCTION app_private.uber_trip_valid(t jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  RETURN coalesce(
    app_private.uber_trip_contract_valid(t)
    AND (t ->> 'status') IN ('completed', 'rider_cancelled', 'driver_cancelled', 'delivery_failed', 'failed', 'fare_split'),
    false);
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_valid(jsonb) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION app_private.uber_trip_valid(jsonb) IS
  'The contract and a status with an explicit rule: completed and five cancellations (rider_cancelled, driver_cancelled, delivery_failed, failed, fare_split), compared exactly. 20261209120000, extended by 20261222120000 for the three failed/split words.';

-- ─── 2. The writer ───────────────────────────────────────────────────────────

-- fahrtenbuch_uber_trips_apply, restated from 20261209120000 with one change:
-- is_canceled and the plausibility follow NOT v_completed, not v_known_cancel,
-- so the three newly-ruled cancellations (delivery_failed, failed, fare_split)
-- are stored with is_canceled true and plausibility canceled beside their
-- trip_status cancelled. v_known_cancel keeps its meaning (the two named
-- cancellations) and still governs the status_suspect review flag. The three
-- words are never flagged unknown_status.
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
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_trips) e WHERE NOT app_private.uber_trip_contract_valid(e)) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;
  -- The second wall: a status without a rule is never stored. The edge holds
  -- such a day back before this call, so reaching here means the two parts
  -- fell out of step; the hint lets the edge settle the days as held.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_trips) e WHERE NOT app_private.uber_trip_valid(e)) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023', HINT = 'unknown_status';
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
        v_name := nullif(btrim(coalesce(v_t ->> 'driver_first_name', '') || ' '
                               || coalesce(v_t ->> 'driver_last_name', '')), '');

        -- A cancelled trip has no journey: no clock times, as the importer does.
        IF v_completed THEN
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
        IF v_completed THEN
          IF v_t ->> 'started_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_start'::text); END IF;
          IF v_times.time_source = 'ambiguous' THEN v_reasons := array_append(v_reasons, 'unreadable_start'::text); END IF;
          IF v_t ->> 'arrived_at' IS NULL THEN v_reasons := array_append(v_reasons, 'missing_end'::text); END IF;
          IF v_times.time_source = 'source_start_end' AND v_times.end_at < v_times.start_at THEN
            v_reasons := array_append(v_reasons, 'end_before_start'::text);
          END IF;
        END IF;
        IF v_name IS NULL THEN v_reasons := array_append(v_reasons, 'missing_driver'::text); END IF;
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
          CASE WHEN v_completed AND v_cash THEN v_price ELSE 0 END,
          CASE WHEN v_completed AND NOT v_cash THEN v_price ELSE 0 END,
          0, 0,
          v_raw, CASE WHEN v_completed THEN 'pending' ELSE 'canceled' END,
          v_raw ->> 'Fahrtstatus', NOT v_completed, v_row.idx::integer,
          v_times.start_at, v_times.end_at, v_times.time_zone, v_times.time_source,
          CASE WHEN v_completed THEN 'completed' ELSE 'cancelled' END,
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

COMMENT ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) IS
  'Writes Reidey''s trips for a range as Fahrtenbuch trips of the month''s pull import, append-only by the trip''s own id; one entry per day. A completed ride is stored with its journey; every cancellation (rider_cancelled, driver_cancelled, delivery_failed, failed, fare_split) is stored as a cancellation, is_canceled following NOT completed. A cancellation is flagged needs_review only for status_suspect; no pulled row is flagged unknown_status. 22023 for a broken contract, with the hint unknown_status when only the status has no rule. service_role only. 20261209100000, restated by 20261209110000, 20261209120000 and 20261222120000.';

REVOKE ALL ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) TO service_role;

-- ─── 3. Self-check ───────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_role    text;
  v_frag    text;
  v_def     text;
  v_pos     integer;
  v_trip    jsonb := jsonb_build_object(
    'uber_trip_uuid', '11111111-1111-4111-8111-111111111111', 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123', 'service_type', 'UberX',
    'pickup_address', 'Musterstrasse 1', 'dropoff_address', 'Musterstrasse 2', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', '2026-12-01 23:50:00', 'arrived_at', '2026-12-02 00:20:00',
    'dispatched_at', '2026-12-01 23:51:00', 'started_at', '2026-12-02 00:00:00', 'distance_km', 7.5,
    'status', 'completed', 'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000);
BEGIN
  -- 1. The vocabulary accepts the six ruled words and refuses every other.
  IF NOT app_private.uber_trip_valid(v_trip)
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "rider_cancelled"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "driver_cancelled"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "delivery_failed"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "failed"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "fare_split"}') THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 1: the strict check refused a ruled word';
  END IF;
  FOREACH v_frag IN ARRAY ARRAY['refunded', 'reserved', 'payment_failed', 'Completed', 'canceled',
                                'delivery_failed ', ' x ', '', 'completed '] LOOP
    IF app_private.uber_trip_valid(v_trip || jsonb_build_object('status', v_frag)) THEN
      RAISE EXCEPTION 'uber trips failed-status self-check 1: the strict check accepted %', v_frag;
    END IF;
  END LOOP;
  IF app_private.uber_trip_valid(v_trip || '{"status": null}')
     OR app_private.uber_trip_valid(v_trip || '{"status": 3}')
     OR app_private.uber_trip_valid(v_trip || jsonb_build_object('status', repeat('x', 65))) THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 1: the strict check accepted a broken status';
  END IF;

  -- 2. The two functions keep their callers: the vocabulary reachable by no API
  -- role, the writer a service_role definer.
  IF to_regprocedure('app_private.uber_trip_valid(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 2: uber_trip_valid is missing';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(v_role, to_regprocedure('app_private.uber_trip_valid(jsonb)'), 'EXECUTE') THEN
      RAISE EXCEPTION 'uber trips failed-status self-check 2: % may call uber_trip_valid', v_role;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure('app_private.uber_trip_valid(jsonb)')
                   AND p.proconfig @> ARRAY['search_path=pg_catalog, public']) THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 2: uber_trip_valid has no fixed search_path';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_function_privilege(v_role, to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'), 'EXECUTE') THEN
      RAISE EXCEPTION 'uber trips failed-status self-check 2: % may call the writer', v_role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'), 'EXECUTE')
     OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)')) THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 2: the writer is not a service_role definer';
  END IF;

  -- 3. The writer's fragments: is_canceled and the plausibility keyed on
  --    v_completed, the binary trip_status, the status_suspect flag still on the
  --    two named cancellations, the two walls in order, and no arm that writes a
  --    trip_status of 'unknown' or flags a pulled row unknown_status.
  SELECT pg_get_functiondef(to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)')) INTO v_def;
  FOREACH v_frag IN ARRAY ARRAY[
    $q$CASE WHEN v_completed THEN 'pending' ELSE 'canceled' END$q$,
    'v_raw ->> ''Fahrtstatus'', NOT v_completed, v_row.idx::integer',
    $q$CASE WHEN v_completed THEN 'completed' ELSE 'cancelled' END$q$,
    'IF v_known_cancel AND app_private.uber_trip_status_suspect(v_t) THEN',
    'HINT = ''unknown_status''', 'IF v_completed THEN', 'uber_trip_contract_valid',
    'SECURITY DEFINER', 'search_path TO ''pg_catalog'', ''public'''] LOOP
    IF position(v_frag IN v_def) = 0 THEN
      RAISE EXCEPTION 'uber trips failed-status self-check 3: the writer lost %', v_frag;
    END IF;
  END LOOP;
  -- trip_status is only ever 'completed' or 'cancelled': no 'unknown' arm.
  IF position('v_unknown' IN v_def) > 0 OR position('''unknown''' IN v_def) > 0 THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 3: the writer has an unknown trip_status arm';
  END IF;
  -- A pulled row is never flagged unknown_status: that belongs to the upload path.
  IF position($q$array_append(v_reasons, 'unknown_status'$q$ IN v_def) > 0 THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 3: the writer flags a pulled row unknown_status';
  END IF;
  -- The review reasons are appended in the importer's canonical order, with no
  -- unknown_status among them (the pulled path never writes it).
  v_pos := 0;
  FOREACH v_frag IN ARRAY ARRAY['missing_start', 'unreadable_start', 'missing_end', 'end_before_start',
                                'missing_driver', 'status_suspect'] LOOP
    IF position(format('array_append(v_reasons, ''%s''::text)', v_frag) IN v_def) <= v_pos THEN
      RAISE EXCEPTION 'uber trips failed-status self-check 3: the writer appends % out of order or not at all', v_frag;
    END IF;
    v_pos := position(format('array_append(v_reasons, ''%s''::text)', v_frag) IN v_def);
  END LOOP;
  -- The contract wall comes first and carries no hint; the vocabulary wall
  -- comes second and carries the hint, once.
  IF position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def) = 0
     OR position('uber_trip_contract_valid(e)' IN v_def) = 0
     OR position('uber_trip_contract_valid(e)' IN v_def) > position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def)
     OR position('HINT = ''unknown_status''' IN v_def) < position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def) THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 3: the two walls of the writer are out of order';
  END IF;
  IF (SELECT count(*) FROM regexp_matches(v_def, 'HINT = ''unknown_status''', 'g')) <> 1 THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 3: the hint is raised in more than one place';
  END IF;

  -- 4. The review-reason CHECK is untouched: its ten reasons, unknown_status
  --    among them, are unchanged (the upload path still writes it).
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.fahrtenbuch_trips'::regclass AND conname = 'fahrtenbuch_trips_review_check';
  IF position('''unknown_status''::text' IN v_def) = 0 THEN
    RAISE EXCEPTION 'uber trips failed-status self-check 4: the review check no longer allows unknown_status';
  END IF;
END
$check$;
