-- Uber trips pull, brief 2c: only a status Uber really gave is stored, through
-- an explicit rule; a day that holds any other word is held and retried
-- (09.12.2026).
--
-- Why. 20261209110000 stored a status it had no rule for as trip_status
-- 'unknown', counted like a completed ride. The owner does not want an
-- invented status in the Fahrtenbuch: a pulled ride carries a status Uber
-- gave, through a rule written for that word. Three words have one:
-- completed, rider_cancelled and driver_cancelled. Uber's own documentation
-- lists five more (delivery_failed, fare_split, failed, payment_failed,
-- reserved) without saying what they mean for a Mietwagen, and a word that is
-- in neither list is simply new. None of them is guessed.
--
--   * Two layers. The contract (a status is a non-blank string of at most 64
--     code points) is app_private.uber_trip_contract_valid, the body of the
--     previous uber_trip_valid under its new name. The vocabulary (the status
--     is one of the three ruled words, compared exactly) is added by the new
--     app_private.uber_trip_valid, which is the contract AND the vocabulary.
--   * The edge holds a day with an unruled word back before it calls the
--     writer, and settles it with the new outcome unknown_status. The writer
--     is the second wall: a call whose trips pass the contract and fail the
--     vocabulary raises 22023 with the hint unknown_status and stores nothing;
--     a broken contract raises 22023 with no hint, as before.
--   * The writer no longer has an unknown arm: a pulled ride is completed or
--     cancelled, and "Fahrtstatus" is Abgeschlossen or Storniert.
--   * The claim reopens a day settled unknown_status, in the same morning, and
--     now also resets the review count (the previous release forgot it). So a
--     held day is asked again on every tick, and every next morning claims the
--     seven completed days again. A day older than seven days is not pulled
--     again: there is no backfill, so a new word needs its rule within a week.
--
-- status_suspect, the ten review reasons and rows_needs_review are unchanged.
-- Stored trips stay append-only: an unknown row written by 20261209110000
-- before this release stays as it is, nothing is migrated or edited.
-- deploy/SCHEMA_EPOCH stays, no table, json column or public function is new.
-- Backward compatible, with one acknowledged point: an edge rolled back to
-- 20261209110000's would still send a day with an unruled word to the writer,
-- which now refuses it with 22023; that day settles failed and is retried.
--
-- The restated functions are copied from their newest definitions, changed
-- only where this header says; the self-check re-asserts every load-bearing
-- fragment.

-- ─── 1. The outcome list: fifteen values ─────────────────────────────────────

ALTER TABLE public.uber_trip_pull_runs
  DROP CONSTRAINT IF EXISTS uber_trip_pull_runs_outcome_check;
ALTER TABLE public.uber_trip_pull_runs
  ADD CONSTRAINT uber_trip_pull_runs_outcome_check CHECK (outcome IS NULL OR outcome IN (
    'imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
    'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
    'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed',
    'unknown_status'));

-- ─── 2. The contract check and the vocabulary check ──────────────────────────

-- The previous uber_trip_valid, character for character, under its new name:
-- the shape of a trip, with any bounded non-blank status.
CREATE OR REPLACE FUNCTION app_private.uber_trip_contract_valid(t jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_uuid CONSTANT text := '^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$';
  k text;
  v numeric;
BEGIN
  IF jsonb_typeof(t) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['uber_trip_uuid', 'uber_driver_uuid', 'uber_vehicle_uuid',
      'driver_first_name', 'driver_last_name', 'plate', 'service_type', 'pickup_address',
      'dropoff_address', 'product_type', 'payment_method', 'ordered_at', 'arrived_at',
      'dispatched_at', 'started_at', 'distance_km', 'status', 'vehicle_position_at_dispatch',
      'fare_cents', 'rider_total_cents'] LOOP
    IF NOT (t ? k) THEN RETURN false; END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'uber_trip_uuid') IS DISTINCT FROM 'string'
     OR (t ->> 'uber_trip_uuid') !~ c_uuid THEN RETURN false; END IF;
  FOREACH k IN ARRAY ARRAY['uber_driver_uuid', 'uber_vehicle_uuid'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR (t ->> k) !~ c_uuid) THEN RETURN false; END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['driver_first_name', 'driver_last_name', 'plate', 'service_type',
      'pickup_address', 'dropoff_address', 'product_type', 'payment_method'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR (t ->> k) !~ '[^ \t\n\r\f\v]') THEN RETURN false; END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['ordered_at', 'arrived_at', 'dispatched_at', 'started_at'] LOOP
    IF jsonb_typeof(t -> k) <> 'null'
       AND (jsonb_typeof(t -> k) <> 'string' OR NOT app_private.uber_trip_wall_ok(t ->> k)) THEN
      RETURN false;
    END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'status') IS DISTINCT FROM 'string'
     OR (t ->> 'status') !~ '[^ \t\n\r\f\v]'
     OR char_length(t ->> 'status') > 64 THEN
    RETURN false;
  END IF;

  FOREACH k IN ARRAY ARRAY['fare_cents', 'rider_total_cents'] LOOP
    IF jsonb_typeof(t -> k) <> 'null' THEN
      IF jsonb_typeof(t -> k) <> 'number' THEN RETURN false; END IF;
      v := (t ->> k)::numeric;
      IF v < 0 OR v > 999999999 OR v <> trunc(v) THEN RETURN false; END IF;
    END IF;
  END LOOP;

  IF jsonb_typeof(t -> 'distance_km') <> 'null' THEN
    IF jsonb_typeof(t -> 'distance_km') <> 'number' THEN RETURN false; END IF;
    v := (t ->> 'distance_km')::numeric;
    IF v < 0 OR v >= 10000000 OR v <> round(v, 6) THEN RETURN false; END IF;
  END IF;

  IF jsonb_typeof(t -> 'vehicle_position_at_dispatch') <> 'null' THEN
    IF jsonb_typeof(t -> 'vehicle_position_at_dispatch') <> 'object'
       OR jsonb_typeof(t -> 'vehicle_position_at_dispatch' -> 'lat') IS DISTINCT FROM 'number'
       OR jsonb_typeof(t -> 'vehicle_position_at_dispatch' -> 'lon') IS DISTINCT FROM 'number'
       OR abs((t -> 'vehicle_position_at_dispatch' ->> 'lat')::numeric) > 90
       OR abs((t -> 'vehicle_position_at_dispatch' ->> 'lon')::numeric) > 180 THEN RETURN false; END IF;
  END IF;

  RETURN app_private.uber_trip_day(t ->> 'dispatched_at', t ->> 'ordered_at') IS NOT NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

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
    AND (t ->> 'status') IN ('completed', 'rider_cancelled', 'driver_cancelled'),
    false);
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION app_private.uber_trip_contract_valid(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_valid(jsonb) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION app_private.uber_trip_contract_valid(jsonb) IS
  'The shape of one pulled trip, with any bounded non-blank status. 20261209120000, the body of the earlier uber_trip_valid.';
COMMENT ON FUNCTION app_private.uber_trip_valid(jsonb) IS
  'The contract and a status with an explicit rule: completed, rider_cancelled or driver_cancelled, compared exactly. 20261209120000.';

-- ─── 3. The raw object: Abgeschlossen or Storniert ───────────────────────────

-- app_private.uber_trip_raw, restated from 20261209110000 with one change:
-- "Fahrtstatus" is Abgeschlossen for completed and Storniert otherwise. It
-- is only called for a trip app_private.uber_trip_valid accepted, so
-- otherwise means one of the two cancellations. The key count stays 26.
CREATE OR REPLACE FUNCTION app_private.uber_trip_raw(t jsonb, p_day date)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT jsonb_build_object(
    'Datum/Uhrzeit Auftragseingang', t -> 'ordered_at',
    'Uhrzeit der Auftragsuebermittlung', t -> 'dispatched_at',
    'Geplante Abholzeit', 'null'::jsonb,
    'Datum der Fahrt', to_jsonb(p_day::text),
    'Fahrtstatus', to_jsonb(CASE WHEN t ->> 'status' = 'completed' THEN 'Abgeschlossen'
                                 ELSE 'Storniert' END),
    'Standort des Fahrzeugs bei Auftragsuebermittlung',
      CASE WHEN jsonb_typeof(t -> 'vehicle_position_at_dispatch') = 'object'
           THEN to_jsonb((t -> 'vehicle_position_at_dispatch' ->> 'lat') || ' '
                         || (t -> 'vehicle_position_at_dispatch' ->> 'lon'))
           ELSE 'null'::jsonb END,
    'Uhrzeit des Fahrtbeginns', t -> 'started_at',
    'Uhrzeit des Fahrtendes', t -> 'arrived_at',
    'Kennzeichen', t -> 'plate',
    'Fahrzeugtyp', t -> 'product_type',
    'Fahrername',
      coalesce(to_jsonb(nullif(btrim(coalesce(t ->> 'driver_first_name', '') || ' '
                                     || coalesce(t ->> 'driver_last_name', '')), '')), 'null'::jsonb),
    'Fahrpreis',
      coalesce(to_jsonb(app_private.uber_trip_cents_text((t ->> 'fare_cents')::numeric::bigint)), 'null'::jsonb),
    'Trinkgeld', 'null'::jsonb,
    'Kilometer', CASE WHEN jsonb_typeof(t -> 'distance_km') = 'number'
                      THEN to_jsonb(t ->> 'distance_km') ELSE 'null'::jsonb END,
    'Zahlungsart', to_jsonb(CASE WHEN lower(coalesce(t ->> 'payment_method', '')) = 'cash'
                                 THEN 'Bargeld' ELSE 'Uber App' END),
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

-- ─── 4. The claim: a held day is asked again ─────────────────────────────────

-- Restated from 20261209100000 with two changes: unknown_status joins the
-- outcomes a settled day is reopened from, and the reopen resets
-- rows_needs_review like every other count.
CREATE OR REPLACE FUNCTION public.uber_trip_pull_claim(
  p_company_id uuid,
  p_day        date,
  p_occurrence date
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_id    uuid;
  v_today date;
BEGIN
  IF p_company_id IS NULL OR p_day IS NULL OR p_occurrence IS NULL THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: company, day and morning are required' USING ERRCODE = '22023';
  END IF;

  v_today := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;

  IF p_occurrence NOT IN (v_today, v_today - 1) THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: the morning must be today or yesterday' USING ERRCODE = '22023';
  END IF;
  IF p_day >= v_today OR p_day > p_occurrence - 1 OR p_day < p_occurrence - 7 THEN
    RAISE EXCEPTION 'uber_trip_pull_claim: the day must be one of the seven before the morning' USING ERRCODE = '22023';
  END IF;

  -- uber_pull_daily_candidates' terms, the live subscription included: the
  -- list already holds only such companies, and this is the second wall.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.uber_trip_pull_runs AS r (company_id, day_key, occurrence_day)
  VALUES (p_company_id, p_day, p_occurrence)
  ON CONFLICT ON CONSTRAINT uber_trip_pull_runs_once DO UPDATE
     SET claimed_at = now(), settled_at = NULL, outcome = NULL, detail = NULL,
         rows_inserted = 0, rows_seen_changed = 0, rows_unchanged = 0, rows_needs_review = 0,
         held_back = NULL
   WHERE r.outcome IN ('partner_not_ready', 'partner_unavailable', 'unknown_status')
      OR (r.outcome IS NULL AND r.claimed_at < now() - app_private.uber_trip_open_run_stale_after())
  RETURNING r.id INTO v_id;

  RETURN v_id;
END $fn$;

COMMENT ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) IS
  'Claims one day of the seven before the morning for the Uber trips pull; NULL when the company may not be pulled or the day is held. A day settled partner_not_ready, partner_unavailable or unknown_status is reopened, and so is a run left open for over ten minutes. service_role only. 20261209100000, restated by 20261209120000.';

-- ─── 5. The settle: the fifteenth outcome ────────────────────────────────────

-- Restated from 20261209110000 with one change: unknown_status is a valid
-- outcome. Same eight-argument signature.
CREATE OR REPLACE FUNCTION public.uber_trip_pull_settle(
  p_run_id       uuid,
  p_outcome      text,
  p_detail       text,
  p_inserted     integer,
  p_seen_changed integer,
  p_unchanged    integer,
  p_held_back    jsonb,
  p_needs_review integer DEFAULT 0
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_rows integer;
BEGIN
  IF p_run_id IS NULL OR p_outcome IS NULL THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: run and outcome are required' USING ERRCODE = '22023';
  END IF;

  IF p_outcome NOT IN ('imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
       'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
       'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed',
       'unknown_status')
     OR length(p_detail) > 200
     OR least(coalesce(p_inserted, 0), coalesce(p_seen_changed, 0), coalesce(p_unchanged, 0),
              coalesce(p_needs_review, 0)) < 0
     OR NOT app_private.uber_trip_held_back_ok(p_held_back) THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: the outcome, detail, counts or held_back are not valid'
      USING ERRCODE = '22023';
  END IF;

  BEGIN
    UPDATE public.uber_trip_pull_runs
       SET settled_at = now(), outcome = p_outcome, detail = p_detail,
           rows_inserted = coalesce(p_inserted, 0),
           rows_seen_changed = coalesce(p_seen_changed, 0),
           rows_unchanged = coalesce(p_unchanged, 0),
           rows_needs_review = coalesce(p_needs_review, 0),
           held_back = p_held_back
     WHERE id = p_run_id AND settled_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
  EXCEPTION WHEN check_violation THEN
    RAISE EXCEPTION 'uber_trip_pull_settle: the outcome, detail, counts or held_back are not valid'
      USING ERRCODE = '22023';
  END;

  RETURN v_rows > 0;
END $fn$;

COMMENT ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer) IS
  'Settles an open Uber trips pull run once; false when already settled or unknown; 22023 for a value the table refuses. p_needs_review (default 0) is the day''s count of stored pulled trips that wait for a look. service_role only. 20261209110000, restated by 20261209120000 for the outcome unknown_status.';

-- ─── 6. The writer ───────────────────────────────────────────────────────────

-- fahrtenbuch_uber_trips_apply, restated from 20261209110000 with these
-- changes only: the contract check and the vocabulary check are two steps, the
-- second raising the hint unknown_status; the unknown arm is gone, so a trip
-- is completed or cancelled and the journey, the times, the money and the
-- review reasons follow v_completed.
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
          v_raw, CASE WHEN v_known_cancel THEN 'canceled' ELSE 'pending' END,
          v_raw ->> 'Fahrtstatus', v_known_cancel, v_row.idx::integer,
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
  'Writes Reidey''s trips for a range as Fahrtenbuch trips of the month''s pull import, append-only by the trip''s own id; one entry per day. 22023 for a broken contract, with the hint unknown_status when only the status has no rule. service_role only. 20261209100000, restated by 20261209110000 and 20261209120000.';

REVOKE ALL ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_pull_claim(uuid, date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb) TO service_role;

-- ─── 7. Self-check ───────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_fn      text;
  v_role    text;
  v_frag    text;
  v_def     text;
  v_refused boolean;
  v_pos     integer;
  v_expected text[];
  v_trip    jsonb := jsonb_build_object(
    'uber_trip_uuid', '11111111-1111-4111-8111-111111111111', 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123', 'service_type', 'UberX',
    'pickup_address', 'Musterstrasse 1', 'dropoff_address', 'Musterstrasse 2', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', '2026-12-01 23:50:00', 'arrived_at', '2026-12-02 00:20:00',
    'dispatched_at', '2026-12-01 23:51:00', 'started_at', '2026-12-02 00:00:00', 'distance_km', 7.5,
    'status', 'completed', 'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000);
BEGIN
  -- 1. The outcome list is the fifteen, and the settle's own list is the same.
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.uber_trip_pull_runs'::regclass AND conname = 'uber_trip_pull_runs_outcome_check';
  v_expected := ARRAY[
    'imported', 'unchanged', 'nothing_to_import', 'day_uploaded', 'partner_not_ready',
    'not_connected', 'seal_unreadable', 'token_rejected', 'partner_refused',
    'partner_unavailable', 'partner_malformed', 'company_blocked', 'refused', 'failed',
    'unknown_status'];
  IF (SELECT array_agg(m[1] ORDER BY m[1]) FROM regexp_matches(v_def, '''([a-z_]+)''::text', 'g') AS m)
     IS DISTINCT FROM (SELECT array_agg(o ORDER BY o) FROM unnest(v_expected) AS o) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 1: the outcome list is not the fifteen';
  END IF;
  CREATE TEMP TABLE _uv_probe_runs (LIKE public.uber_trip_pull_runs INCLUDING DEFAULTS INCLUDING CONSTRAINTS);
  INSERT INTO _uv_probe_runs (company_id, day_key, occurrence_day, settled_at, outcome)
  VALUES (gen_random_uuid(), DATE '2026-12-01', DATE '2026-12-02', now(), 'unknown_status');
  v_refused := false;
  BEGIN
    INSERT INTO _uv_probe_runs (company_id, day_key, occurrence_day, settled_at, outcome)
    VALUES (gen_random_uuid(), DATE '2026-12-01', DATE '2026-12-02', now(), 'bogus');
  EXCEPTION WHEN check_violation THEN v_refused := true;
  END;
  DROP TABLE _uv_probe_runs;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 1: the outcome check accepted bogus';
  END IF;
  SELECT pg_get_functiondef(to_regprocedure('public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)')) INTO v_def;
  IF (SELECT array_agg(m[1] ORDER BY m[1]) FROM regexp_matches(
        (regexp_match(v_def, 'p_outcome NOT IN \(([^)]*)\)'))[1], '''([a-z_]+)''', 'g') AS m)
     IS DISTINCT FROM (SELECT array_agg(o ORDER BY o) FROM unnest(v_expected) AS o) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 1: the settle''s outcome list differs from the check''s';
  END IF;

  -- 2. The two checks: who may call them, and what each accepts and refuses.
  FOREACH v_fn IN ARRAY ARRAY['app_private.uber_trip_contract_valid(jsonb)', 'app_private.uber_trip_valid(jsonb)',
                              'app_private.uber_trip_raw(jsonb, date)'] LOOP
    IF to_regprocedure(v_fn) IS NULL THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 2: % is missing', v_fn;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, to_regprocedure(v_fn), 'EXECUTE') THEN
        RAISE EXCEPTION 'uber trips vocabulary self-check 2: % may call %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = to_regprocedure(v_fn)
                     AND p.proconfig @> ARRAY['search_path=pg_catalog, public']) THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 2: % has no fixed search_path', v_fn;
    END IF;
  END LOOP;
  IF NOT app_private.uber_trip_contract_valid(v_trip || '{"status": "refunded"}')
     OR NOT app_private.uber_trip_contract_valid(v_trip || '{"status": "reserved"}')
     OR NOT app_private.uber_trip_contract_valid(v_trip || '{"status": "Completed"}')
     OR NOT app_private.uber_trip_contract_valid(v_trip || jsonb_build_object('status', repeat('x', 64)))
     OR NOT app_private.uber_trip_contract_valid(v_trip) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 2: the contract refused a bounded status';
  END IF;
  IF app_private.uber_trip_contract_valid(v_trip || '{"status": ""}')
     OR app_private.uber_trip_contract_valid(v_trip || '{"status": "   "}')
     OR app_private.uber_trip_contract_valid(v_trip || jsonb_build_object('status', repeat('x', 65)))
     OR app_private.uber_trip_contract_valid(v_trip || '{"status": null}')
     OR app_private.uber_trip_contract_valid(v_trip || '{"status": 3}')
     OR app_private.uber_trip_contract_valid(v_trip - 'status') THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 2: the contract accepted a broken status';
  END IF;
  IF NOT app_private.uber_trip_valid(v_trip)
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "rider_cancelled"}')
     OR NOT app_private.uber_trip_valid(v_trip || '{"status": "driver_cancelled"}') THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 2: the strict check refused a ruled word';
  END IF;
  FOREACH v_frag IN ARRAY ARRAY['refunded', 'reserved', 'failed', 'fare_split', 'delivery_failed',
                                'payment_failed', 'Completed', 'canceled', ' x ', '', 'completed '] LOOP
    IF app_private.uber_trip_valid(v_trip || jsonb_build_object('status', v_frag)) THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 2: the strict check accepted %', v_frag;
    END IF;
  END LOOP;
  IF app_private.uber_trip_valid(v_trip || '{"status": null}')
     OR app_private.uber_trip_valid(v_trip || '{"status": 3}') THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 2: the strict check accepted a broken status';
  END IF;

  -- 3. The raw object: Abgeschlossen or Storniert, 26 keys, the word verbatim.
  IF app_private.uber_trip_raw(v_trip || '{"status": "rider_cancelled"}', DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'Storniert'
     OR app_private.uber_trip_raw(v_trip || '{"status": "driver_cancelled"}', DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'Storniert'
     OR app_private.uber_trip_raw(v_trip, DATE '2026-12-02') ->> 'Fahrtstatus' IS DISTINCT FROM 'Abgeschlossen'
     OR app_private.uber_trip_raw(v_trip || '{"status": "rider_cancelled"}', DATE '2026-12-02') ->> 'uber_trip_status' IS DISTINCT FROM 'rider_cancelled'
     OR (SELECT count(*) FROM jsonb_object_keys(app_private.uber_trip_raw(v_trip, DATE '2026-12-02'))) <> 26 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 3: the raw construction is not the documented one';
  END IF;

  -- 4. The claim: the reopen list, the reset, every load-bearing fragment.
  SELECT pg_get_functiondef(to_regprocedure('public.uber_trip_pull_claim(uuid, date, date)')) INTO v_def;
  FOREACH v_frag IN ARRAY ARRAY[
    $q$r.outcome IN ('partner_not_ready', 'partner_unavailable', 'unknown_status')$q$,
    'rows_needs_review = 0', 'company, day and morning are required',
    'p_occurrence NOT IN (v_today, v_today - 1)', 'p_day < p_occurrence - 7',
    $q$approval_status = 'approved'$q$, $q$c.status = 'active'$q$, $q$subscription_status = 'active'$q$,
    'subscription_expires_at', 'ON CONFLICT ON CONSTRAINT uber_trip_pull_runs_once DO UPDATE',
    'r.claimed_at < now() - app_private.uber_trip_open_run_stale_after()',
    'SECURITY DEFINER', 'search_path TO ''pg_catalog'', ''public'''] LOOP
    IF position(v_frag IN v_def) = 0 THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 4: the claim lost %', v_frag;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'uber_trip_pull_claim') <> 1 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 4: uber_trip_pull_claim is not exactly one function';
  END IF;

  -- 5. The settle: one eight-argument overload and its fragments.
  SELECT pg_get_functiondef(to_regprocedure('public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)')) INTO v_def;
  FOREACH v_frag IN ARRAY ARRAY[
    'run and outcome are required', 'the outcome, detail, counts or held_back are not valid',
    'uber_trip_held_back_ok', 'EXCEPTION WHEN check_violation',
    'WHERE id = p_run_id AND settled_at IS NULL', 'RETURN v_rows > 0',
    'rows_needs_review = coalesce(p_needs_review, 0)', 'coalesce(p_needs_review, 0)) < 0',
    'SECURITY DEFINER'] LOOP
    IF position(v_frag IN v_def) = 0 THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 5: the settle lost %', v_frag;
    END IF;
  END LOOP;
  -- A negative review count is refused with 22023, a zero is not (the run is
  -- unknown, so the call answers false).
  v_refused := false;
  BEGIN
    PERFORM public.uber_trip_pull_settle(gen_random_uuid(), 'imported', NULL, 0, 0, 0, NULL, -1);
  EXCEPTION WHEN SQLSTATE '22023' THEN
    v_refused := true;
  END;
  IF NOT v_refused THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 5: the settle accepts a negative review count';
  END IF;
  IF public.uber_trip_pull_settle(gen_random_uuid(), 'imported', NULL, 0, 0, 0, NULL, 0) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 5: the settle does not answer false for an unknown run';
  END IF;
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'uber_trip_pull_settle') <> 1 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 5: uber_trip_pull_settle is not exactly one function';
  END IF;
  FOREACH v_fn IN ARRAY ARRAY[
    'public.uber_trip_pull_claim(uuid, date, date)',
    'public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)',
    'public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      IF has_function_privilege(v_role, to_regprocedure(v_fn), 'EXECUTE') THEN
        RAISE EXCEPTION 'uber trips vocabulary self-check 5: % may call %', v_role, v_fn;
      END IF;
    END LOOP;
    IF NOT has_function_privilege('service_role', to_regprocedure(v_fn), 'EXECUTE')
       OR NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_fn)) THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 5: % is not a service_role definer', v_fn;
    END IF;
  END LOOP;

  -- 6. The writer: its fragments, no unknown arm, the contract and the hint.
  SELECT pg_get_functiondef(to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)')) INTO v_def;
  FOREACH v_frag IN ARRAY ARRAY[
    $q$approval_status = 'approved'$q$, '''company_blocked''', 'simulated_double_count_refused',
    'ON CONFLICT (company_id, uber_trip_uuid)', 'uber_trip_import_for', 'note_trip_autolink',
    'day_uploaded', 'partner_not_ready', 'simulated_week', 'SECURITY DEFINER',
    'search_path TO ''pg_catalog'', ''public''', 'uber_trip_status_suspect', 'missing_driver',
    'status_suspect', '''needs_review'', v_needs', 'uber_trip_contract_valid',
    'HINT = ''unknown_status''', 'IF v_completed THEN',
    $q$CASE WHEN v_completed THEN 'completed' ELSE 'cancelled' END$q$] LOOP
    IF position(v_frag IN v_def) = 0 THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 6: the apply lost %', v_frag;
    END IF;
  END LOOP;
  -- The day's entry names the apply's own spelling of the changed count
  -- (the settle's column is rows_seen_changed).
  IF position($q$'changed_seen'$q$ IN v_def) = 0 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 6: the apply lost changed_seen';
  END IF;
  -- The review reasons are appended in the importer's canonical order.
  v_pos := 0;
  FOREACH v_frag IN ARRAY ARRAY['missing_start', 'unreadable_start', 'missing_end', 'end_before_start',
                                'missing_driver', 'status_suspect'] LOOP
    IF position(format('array_append(v_reasons, ''%s''::text)', v_frag) IN v_def) <= v_pos THEN
      RAISE EXCEPTION 'uber trips vocabulary self-check 6: the apply writes % out of order or not at all', v_frag;
    END IF;
    v_pos := position(format('array_append(v_reasons, ''%s''::text)', v_frag) IN v_def);
  END LOOP;
  IF position('v_unknown' IN v_def) > 0 OR position('''unknown''' IN v_def) > 0
     OR position($q$'unknown_status'::text$q$ IN v_def) > 0 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 6: the apply still has an unknown arm';
  END IF;

  -- 6b. The order of the two walls: the contract check comes first and carries
  -- no hint; the vocabulary check comes second and carries the hint.
  IF position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def) = 0
     OR position('uber_trip_contract_valid(e)' IN v_def) = 0
     OR position('uber_trip_contract_valid(e)' IN v_def) > position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def)
     OR position('HINT = ''unknown_status''' IN v_def) < position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 6: the two walls of the apply are out of order';
  END IF;
  IF position('HINT' IN substr(v_def, position('uber_trip_contract_valid(e)' IN v_def),
       position($q$NOT app_private.uber_trip_valid(e)$q$ IN v_def) - position('uber_trip_contract_valid(e)' IN v_def))) > 0 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 6: the contract wall of the apply carries a hint';
  END IF;
  IF (SELECT count(*) FROM regexp_matches(v_def, 'HINT = ''unknown_status''', 'g')) <> 1 THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 6: the hint is raised in more than one place';
  END IF;

  -- 7. The review reasons are the ten of 20261209110000.
  SELECT pg_get_constraintdef(oid) INTO v_def FROM pg_constraint
   WHERE conrelid = 'public.fahrtenbuch_trips'::regclass AND conname = 'fahrtenbuch_trips_review_check';
  IF (SELECT array_agg(m[1] ORDER BY m[1]) FROM regexp_matches(v_def, '''([a-z_]+)''::text', 'g') AS m)
     IS DISTINCT FROM (SELECT array_agg(o ORDER BY o) FROM unnest(ARRAY[
          'missing_trip_date', 'missing_start', 'unreadable_start', 'missing_end',
          'unreadable_end', 'end_before_start', 'missing_driver', 'unknown_status',
          'unreadable_order_transmission', 'status_suspect']) AS o) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 7: the review reasons are not the ten';
  END IF;

  -- 8. The driver delete guard's json exclusions are 20261209100000's: this
  --    migration adds no json column.
  IF EXISTS (
       (SELECT e.tbl::text, e.col::text, e.reason FROM app_private.driver_reference_json_exclusions() e
        EXCEPT
        SELECT * FROM (VALUES
        ('fahrtenbuch_trips', 'raw_data_json',
         'the imported file''s own content; the trip names its drivers in columns, which are searched'),
        ('fahrtenbuch_imports', 'source_columns_json',
         'the file''s header names'),
        ('import_column_mappings', 'field_map',
         'a mapping of header names to fields'),
        ('documents', 'content',
         'authored document text; holds no driver id'),
        ('document_blocks', 'content',
         'authored document text; holds no driver id'),
        ('subscription_plans', 'features_json',
         'the platform''s plan catalogue; no company, no driver'),
        ('partner_note_submissions', 'raw_payload',
         'the partner''s own payload; the submission names our driver in its driver_id column'),
        ('partner_receipt_submissions', 'raw_payload',
         'the partner''s own payload; the submission names our driver in its driver_id column'),
        ('uber_pull_runs', 'placed_drivers',
         'the names and the action taken, never an id (20261126110000)'),
        ('uber_pull_runs', 'held_back',
         'the names of the drivers or earners a daily sync left untouched and why, never an id; a CHECK closes its shape (20261202100000)'),
        ('uber_pull_runs', 'unlinked',
         'the names of the earners a daily sync could not attribute to a driver and why, never an id; a CHECK closes its shape (20261130110000)'),
        ('vehicle_day_plans', 'summary',
         'a closed object of fourteen numeric keys (20261022140000); it cannot name a driver'),
        ('historical_reconciliation_results', 'rows_json',
         'no company column and large; the row owns its driver in driver_id, which is a foreign key'),
        ('historical_reconciliation_results', 'corrections_json',
         'as rows_json'),
        ('historical_reconciliation_results', 'totals_json',
         'as rows_json'),
        ('uber_trip_pull_runs', 'held_back',
         'a closed list of reasons (day_uploaded, partner_not_ready, simulated_week), never a name or an id; a CHECK closes its shape (20261209100000)')
  
        ) AS x(tbl, col, reason))
       UNION ALL
       (SELECT * FROM (VALUES
        ('fahrtenbuch_trips', 'raw_data_json',
         'the imported file''s own content; the trip names its drivers in columns, which are searched'),
        ('fahrtenbuch_imports', 'source_columns_json',
         'the file''s header names'),
        ('import_column_mappings', 'field_map',
         'a mapping of header names to fields'),
        ('documents', 'content',
         'authored document text; holds no driver id'),
        ('document_blocks', 'content',
         'authored document text; holds no driver id'),
        ('subscription_plans', 'features_json',
         'the platform''s plan catalogue; no company, no driver'),
        ('partner_note_submissions', 'raw_payload',
         'the partner''s own payload; the submission names our driver in its driver_id column'),
        ('partner_receipt_submissions', 'raw_payload',
         'the partner''s own payload; the submission names our driver in its driver_id column'),
        ('uber_pull_runs', 'placed_drivers',
         'the names and the action taken, never an id (20261126110000)'),
        ('uber_pull_runs', 'held_back',
         'the names of the drivers or earners a daily sync left untouched and why, never an id; a CHECK closes its shape (20261202100000)'),
        ('uber_pull_runs', 'unlinked',
         'the names of the earners a daily sync could not attribute to a driver and why, never an id; a CHECK closes its shape (20261130110000)'),
        ('vehicle_day_plans', 'summary',
         'a closed object of fourteen numeric keys (20261022140000); it cannot name a driver'),
        ('historical_reconciliation_results', 'rows_json',
         'no company column and large; the row owns its driver in driver_id, which is a foreign key'),
        ('historical_reconciliation_results', 'corrections_json',
         'as rows_json'),
        ('historical_reconciliation_results', 'totals_json',
         'as rows_json'),
        ('uber_trip_pull_runs', 'held_back',
         'a closed list of reasons (day_uploaded, partner_not_ready, simulated_week), never a name or an id; a CHECK closes its shape (20261209100000)')
  
        ) AS x(tbl, col, reason)
        EXCEPT
        SELECT e.tbl::text, e.col::text, e.reason FROM app_private.driver_reference_json_exclusions() e)
     ) THEN
    RAISE EXCEPTION 'uber trips status self-check 8: the driver reference exclusions changed';
  END IF;

  -- 9. A stored trip stays append-only: no UPDATE policy.
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'fahrtenbuch_trips'
               AND cmd IN ('UPDATE', 'ALL')) THEN
    RAISE EXCEPTION 'uber trips vocabulary self-check 9: fahrtenbuch_trips has an UPDATE policy';
  END IF;
END
$check$;
