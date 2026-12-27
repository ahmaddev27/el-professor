-- ─── A trip from Reidey is stored in the words of Uber's own file ─────────────
--
-- A trip a fleet manager exports in Reidey is written into the Fahrtenbuch by
-- public.fahrtenbuch_uber_trips_apply, whose raw row comes from
-- app_private.uber_trip_raw. That row used words of its own where Uber's file
-- has others (measured on production over the 13,959 rides from Uber's files):
--
--   column                    Uber's file                 the Reidey row until now
--   the four clock times      YYYY-MM-DD HH:MM:SS.mmm     YYYY-MM-DD HH:MM:SS
--   Fahrtstatus               abgeschlossen, storniert    Abgeschlossen, Storniert
--   Zahlungsart               App, Bar                    Uber App, Bargeld
--   Fahrpreis, Kilometer      a JSON number               the text 12.34
--   Fahrzeugtyp               the car's model             the product, UberX
--
-- Every export in the columns of Uber's file writes the stored cells verbatim
-- (only the driver changes), so the accountant's sum left out the price of
-- every ride from Reidey. The fix belongs to the writer; no exporter changes.
--
-- What this changes
--   1. app_private.uber_trip_wall_millis(jsonb): a wall time without a fraction
--      gets .000, as Uber's file writes it; anything else is returned as it is.
--   2. app_private.uber_trip_raw, restated from 20261209120000: the four clock
--      times through (1), Fahrtstatus abgeschlossen or storniert, Zahlungsart
--      Bar or App, Fahrpreis and Kilometer JSON numbers, Fahrzeugtyp null. Same
--      signature, still IMMUTABLE, the key count stays 26. Trinkgeld,
--      Vorreservierte Fahrt and Geplante Abholzeit stay JSON null: not known is
--      not 0 and not Nein. uber_rider_total and uber_product_type are unchanged.
--   3. public.fahrtenbuch_uber_trips_apply, restated from 20261222120000 with
--      one change: Fahrzeugtyp is the type of the company's own car of that
--      plate (cars.fahrzeugtyp), the car the writer already finds; else null.
--
-- What it does not touch
--   - No stored row. The writer stays append-only (ON CONFLICT DO NOTHING), and
--     a row stored in the old words keeps them; the simulated book reads such a
--     row into this form itself (realBookRows.ts). A trip stored in the old
--     words and sent again counts once as changed_seen, because its stored raw
--     row is compared with the new words; nothing reads that counter for a
--     decision.
--   - source_status copies Fahrtstatus as before, so a new row says
--     abgeschlossen or storniert there, the word an uploaded row has. The trip
--     analysis lowercases it (tripAnalysis/adapter.ts); the trip list export
--     (fahrtenbuchExport.ts) copies it as it is, so a new row from Reidey shows
--     abgeschlossen there, as an uploaded row does.
--   - Policies, grants and the schema epoch: compatible with the release before
--     it, which reads either form.
--
-- Comment rule of this repository: PostgreSQL block comments nest, so this file
-- uses line comments only.

-- ─── 1. A wall time with milliseconds ────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.uber_trip_wall_millis(p_wall jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE WHEN jsonb_typeof(p_wall) = 'string' AND (p_wall #>> '{}') !~ '[.][0-9]+$'
              THEN to_jsonb((p_wall #>> '{}') || '.000')
              ELSE p_wall END;
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_wall_millis(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 2. The raw object in Uber's words ───────────────────────────────────────

-- app_private.uber_trip_raw, restated from 20261209120000. It is only called
-- for a trip app_private.uber_trip_valid accepted, so the other branch of the
-- status is one of the five cancellations. The key count stays 26.
CREATE OR REPLACE FUNCTION app_private.uber_trip_raw(t jsonb, p_day date)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'Datum/Uhrzeit Auftragseingang', app_private.uber_trip_wall_millis(t -> 'ordered_at'),
    'Uhrzeit der Auftragsuebermittlung', app_private.uber_trip_wall_millis(t -> 'dispatched_at'),
    'Geplante Abholzeit', 'null'::jsonb,
    'Datum der Fahrt', to_jsonb(p_day::text),
    'Fahrtstatus', to_jsonb(CASE WHEN t ->> 'status' = 'completed' THEN 'abgeschlossen'
                                 ELSE 'storniert' END),
    'Standort des Fahrzeugs bei Auftragsuebermittlung',
      CASE WHEN jsonb_typeof(t -> 'vehicle_position_at_dispatch') = 'object'
           THEN to_jsonb((t -> 'vehicle_position_at_dispatch' ->> 'lat') || ' '
                         || (t -> 'vehicle_position_at_dispatch' ->> 'lon'))
           ELSE 'null'::jsonb END,
    'Uhrzeit des Fahrtbeginns', app_private.uber_trip_wall_millis(t -> 'started_at'),
    'Uhrzeit des Fahrtendes', app_private.uber_trip_wall_millis(t -> 'arrived_at'),
    'Kennzeichen', t -> 'plate',
    'Fahrzeugtyp', 'null'::jsonb,
    'Fahrername',
      coalesce(to_jsonb(nullif(btrim(coalesce(t ->> 'driver_first_name', '') || ' '
                                     || coalesce(t ->> 'driver_last_name', '')), '')), 'null'::jsonb),
    'Fahrpreis',
      coalesce(to_jsonb(trim_scale((t ->> 'fare_cents')::numeric::bigint / 100.0)), 'null'::jsonb),
    'Trinkgeld', 'null'::jsonb,
    'Kilometer', CASE WHEN jsonb_typeof(t -> 'distance_km') = 'number'
                      THEN to_jsonb(trim_scale((t ->> 'distance_km')::numeric)) ELSE 'null'::jsonb END,
    'Zahlungsart', to_jsonb(CASE WHEN lower(coalesce(t ->> 'payment_method', '')) = 'cash'
                                 THEN 'Bar' ELSE 'App' END),
    'Abholort', t -> 'pickup_address',
    'Zielort', t -> 'dropoff_address',
    'Vorreservierte Fahrt', 'null'::jsonb,
    'uber_trip_uuid', to_jsonb(lower(t ->> 'uber_trip_uuid')),
    'uber_driver_uuid', coalesce(to_jsonb(lower(t ->> 'uber_driver_uuid')), 'null'::jsonb),
    'uber_vehicle_uuid', coalesce(to_jsonb(lower(t ->> 'uber_vehicle_uuid')), 'null'::jsonb),
    'uber_service_type', t -> 'service_type',
    'uber_trip_status', t -> 'status',
    'uber_product_type', t -> 'product_type',
    'uber_rider_total',
      coalesce(to_jsonb(app_private.uber_trip_cents_text((t ->> 'rider_total_cents')::numeric::bigint)), 'null'::jsonb),
    'uber_payment_method', t -> 'payment_method');
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_raw(jsonb, date) FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. The writer: Fahrzeugtyp from the company's own car ───────────────────

-- fahrtenbuch_uber_trips_apply, restated from 20261222120000 with one change:
-- after the car of the trip's plate is found, Fahrzeugtyp is that car's type
-- (cars.fahrzeugtyp), or null. Everything else is the body of 20261222120000.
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
        -- Uber's file names the car's model in Fahrzeugtyp; the trip's is the company's
        -- own car of that plate (cars.fahrzeugtyp). No such car, two of them, or no
        -- type recorded: null, never the product and never a guess.
        v_raw := jsonb_set(v_raw, '{Fahrzeugtyp}',
                           coalesce((SELECT to_jsonb(c.fahrzeugtyp) FROM public.cars c WHERE c.id = v_car), 'null'::jsonb));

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
  'Writes Reidey''s trips for a range as Fahrtenbuch trips of the month''s pull import, append-only by the trip''s own id; one entry per day. A completed ride is stored with its journey; every cancellation (rider_cancelled, driver_cancelled, delivery_failed, failed, fare_split) is stored as a cancellation, is_canceled following NOT completed. A cancellation is flagged needs_review only for status_suspect; no pulled row is flagged unknown_status. The raw row is in the words of Uber''s own file, Fahrzeugtyp the type of the company''s own car of that plate or null. 22023 for a broken contract, with the hint unknown_status when only the status has no rule. service_role only. 20261209100000, restated by 20261209110000, 20261209120000, 20261222120000 and 20261227180000.';

REVOKE ALL ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) TO service_role;

-- ─── 4. Self-check ───────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_role  text;
  v_frag  text;
  v_def   text;
  v_raw   jsonb;
  v_trip  jsonb := jsonb_build_object(
    'uber_trip_uuid', '11111111-1111-4111-8111-111111111111', 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123', 'service_type', 'UberX',
    'pickup_address', 'Musterstrasse 1', 'dropoff_address', 'Musterstrasse 2', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', '2026-12-01 23:50:00', 'arrived_at', '2026-12-02 00:20:00',
    'dispatched_at', '2026-12-01 23:51:00', 'started_at', '2026-12-02 00:00:00', 'distance_km', 7.50,
    'status', 'completed', 'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000);
BEGIN
  -- 1. The words and the numbers of Uber's file.
  v_raw := app_private.uber_trip_raw(v_trip, DATE '2026-12-02');
  IF v_raw ->> 'Fahrtstatus' IS DISTINCT FROM 'abgeschlossen'
     OR app_private.uber_trip_raw(v_trip || '{"status": "rider_cancelled"}', DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'storniert'
     OR app_private.uber_trip_raw(v_trip || '{"status": "fare_split"}', DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'storniert' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: Fahrtstatus is not abgeschlossen or storniert';
  END IF;
  IF v_raw ->> 'Zahlungsart' IS DISTINCT FROM 'Bar'
     OR app_private.uber_trip_raw(v_trip || '{"payment_method": "card"}', DATE '2026-12-02') ->> 'Zahlungsart' IS DISTINCT FROM 'App'
     OR app_private.uber_trip_raw(v_trip || '{"payment_method": null}', DATE '2026-12-02') ->> 'Zahlungsart' IS DISTINCT FROM 'App' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: Zahlungsart is not Bar or App';
  END IF;
  IF v_raw -> 'Fahrpreis' IS DISTINCT FROM '18.5'::jsonb OR (v_raw -> 'Fahrpreis')::text IS DISTINCT FROM '18.5'
     OR v_raw -> 'Kilometer' IS DISTINCT FROM '7.5'::jsonb OR (v_raw -> 'Kilometer')::text IS DISTINCT FROM '7.5'
     OR (app_private.uber_trip_raw(v_trip || '{"fare_cents": 1200}', DATE '2026-12-02') -> 'Fahrpreis')::text IS DISTINCT FROM '12'
     OR (app_private.uber_trip_raw(v_trip || '{"fare_cents": 1234}', DATE '2026-12-02') -> 'Fahrpreis')::text IS DISTINCT FROM '12.34' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: Fahrpreis or Kilometer is not the JSON number';
  END IF;
  IF jsonb_typeof(app_private.uber_trip_raw(v_trip || '{"fare_cents": null, "distance_km": null}', DATE '2026-12-02') -> 'Fahrpreis') IS DISTINCT FROM 'null'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip || '{"fare_cents": null, "distance_km": null}', DATE '2026-12-02') -> 'Kilometer') IS DISTINCT FROM 'null' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: an unknown fare or distance is not JSON null';
  END IF;
  IF v_raw ->> 'Datum/Uhrzeit Auftragseingang' IS DISTINCT FROM '2026-12-01 23:50:00.000'
     OR v_raw ->> 'Uhrzeit der Auftragsuebermittlung' IS DISTINCT FROM '2026-12-01 23:51:00.000'
     OR v_raw ->> 'Uhrzeit des Fahrtbeginns' IS DISTINCT FROM '2026-12-02 00:00:00.000'
     OR v_raw ->> 'Uhrzeit des Fahrtendes' IS DISTINCT FROM '2026-12-02 00:20:00.000'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip || '{"started_at": null, "arrived_at": null}', DATE '2026-12-02') -> 'Uhrzeit des Fahrtbeginns') IS DISTINCT FROM 'null'
     OR jsonb_typeof(app_private.uber_trip_raw(v_trip || '{"started_at": null, "arrived_at": null}', DATE '2026-12-02') -> 'Uhrzeit des Fahrtendes') IS DISTINCT FROM 'null' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: a clock time is not Uber''s stamp with milliseconds, or null';
  END IF;
  IF app_private.uber_trip_wall_millis('"2026-12-01 23:50:00.123"') IS DISTINCT FROM '"2026-12-01 23:50:00.123"'::jsonb
     OR app_private.uber_trip_wall_millis('null') IS DISTINCT FROM 'null'::jsonb
     OR app_private.uber_trip_wall_millis(NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'uber trip words self-check 1: a stamp with a fraction, or a null, was changed';
  END IF;
  IF jsonb_typeof(v_raw -> 'Fahrzeugtyp') IS DISTINCT FROM 'null'
     OR jsonb_typeof(v_raw -> 'Trinkgeld') IS DISTINCT FROM 'null'
     OR jsonb_typeof(v_raw -> 'Vorreservierte Fahrt') IS DISTINCT FROM 'null'
     OR jsonb_typeof(v_raw -> 'Geplante Abholzeit') IS DISTINCT FROM 'null' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: a value that is not known is not JSON null';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(v_raw)) <> 26
     OR v_raw ->> 'uber_rider_total' IS DISTINCT FROM '20.00'
     OR v_raw ->> 'uber_product_type' IS DISTINCT FROM 'Taxi'
     OR v_raw ->> 'Kennzeichen' IS DISTINCT FROM 'XX-AB 123'
     OR v_raw ->> 'Datum der Fahrt' IS DISTINCT FROM '2026-12-02'
     OR v_raw ->> 'Standort des Fahrzeugs bei Auftragsuebermittlung' IS DISTINCT FROM '51.5 7.1' THEN
    RAISE EXCEPTION 'uber trip words self-check 1: a cell that stays as it was has moved, or the key count is not 26';
  END IF;
  -- The order instant is still read from the raw cells, now with milliseconds.
  IF app_private.fahrtenbuch_order_instant(v_raw) IS DISTINCT FROM '2026-12-01 23:51:00+01'::timestamptz THEN
    RAISE EXCEPTION 'uber trip words self-check 1: the order instant is not read from the new stamp';
  END IF;

  -- 2. No API role reaches the two app_private functions; each pins its search_path.
  FOREACH v_frag IN ARRAY ARRAY['app_private.uber_trip_raw(jsonb, date)', 'app_private.uber_trip_wall_millis(jsonb)'] LOOP
    IF to_regprocedure(v_frag) IS NULL THEN
      RAISE EXCEPTION 'uber trip words self-check 2: % is missing', v_frag;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, to_regprocedure(v_frag), 'EXECUTE') THEN
        RAISE EXCEPTION 'uber trip words self-check 2: % may call %', v_role, v_frag;
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_frag)
                     AND p.provolatile = 'i' AND p.proconfig IS NOT NULL
                     AND array_to_string(p.proconfig, ',') LIKE 'search_path=pg_catalog%') THEN
      RAISE EXCEPTION 'uber trip words self-check 2: % is not IMMUTABLE with a fixed search_path', v_frag;
    END IF;
  END LOOP;

  -- 3. The writer stays a service_role definer and keeps the fragments of
  --    20261222120000, with the car's type in Fahrzeugtyp after the car is found.
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_function_privilege(v_role, to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'), 'EXECUTE') THEN
      RAISE EXCEPTION 'uber trip words self-check 3: % may call the writer', v_role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'), 'EXECUTE')
     OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)')) THEN
    RAISE EXCEPTION 'uber trip words self-check 3: the writer is not a service_role definer';
  END IF;
  SELECT pg_get_functiondef(to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)')) INTO v_def;
  FOREACH v_frag IN ARRAY ARRAY[
    $q$CASE WHEN v_completed THEN 'pending' ELSE 'canceled' END$q$,
    'v_raw ->> ''Fahrtstatus'', NOT v_completed, v_row.idx::integer',
    $q$CASE WHEN v_completed THEN 'completed' ELSE 'cancelled' END$q$,
    'IF v_known_cancel AND app_private.uber_trip_status_suspect(v_t) THEN',
    'HINT = ''unknown_status''', 'uber_trip_contract_valid',
    'ON CONFLICT (company_id, uber_trip_uuid) WHERE uber_trip_uuid IS NOT NULL DO NOTHING',
    $q$v_raw := jsonb_set(v_raw, '{Fahrzeugtyp}',$q$,
    'SECURITY DEFINER', 'search_path TO ''pg_catalog'', ''public'''] LOOP
    IF position(v_frag IN v_def) = 0 THEN
      RAISE EXCEPTION 'uber trip words self-check 3: the writer lost %', v_frag;
    END IF;
  END LOOP;
  IF position('IF v_car_n <> 1 THEN v_car := NULL; END IF;' IN v_def) = 0
     OR position($q$v_raw := jsonb_set(v_raw, '{Fahrzeugtyp}',$q$ IN v_def) < position('IF v_car_n <> 1 THEN v_car := NULL; END IF;' IN v_def)
     OR position($q$v_raw := jsonb_set(v_raw, '{Fahrzeugtyp}',$q$ IN v_def) > position('INSERT INTO public.fahrtenbuch_trips' IN v_def) THEN
    RAISE EXCEPTION 'uber trip words self-check 3: Fahrzeugtyp is not set between the car lookup and the insert';
  END IF;
  -- The writer never updates a stored trip: a row in the old words keeps them.
  IF position('UPDATE public.fahrtenbuch_trips' IN v_def) > 0 THEN
    RAISE EXCEPTION 'uber trip words self-check 3: the writer updates a stored trip';
  END IF;
END
$check$;
