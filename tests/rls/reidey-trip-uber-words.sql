/*
  A trip from Reidey in the words of Uber's own file (migration 20261227180000).

  Runs after the files before it, against the same throwaway database, as
  supabase_admin. Every check raises on failure; a silent run is a pass. One
  transaction, rolled back at the end. Every plate, name and address below is
  invented.

    1. words      through the writer: abgeschlossen and storniert, Bar and App,
                  the fare and the distance as JSON numbers, the four clock
                  times with milliseconds, source_status the same word, the
                  order instant still read, 26 keys, unknown values JSON null
    2. car type   Fahrzeugtyp is the type of the company's own car of that plate;
                  null for a car without one, a plate two cars share, a plate of
                  no car, and a plate only another company's car carries
    3. stored     a stored trip is never changed: the same trip sent again with
                  other figures leaves its row as it was and counts as changed_seen
    4. controls   the same car spelled otherwise still gives its type, so each
                  null of 2 has a case beside it that is not null; and the old
                  words and the old text figures are gone from every row of the
                  day

  matrix.sql is unchanged: the migration adds no table, policy or grant, and the
  writer stays a service_role definer (the migration's own self-check).
*/

\set ON_ERROR_STOP on

BEGIN;

\set company_a '''c0000000-0000-4000-8000-00000000000a'''
\set company_b '''c0000000-0000-4000-8000-00000000000b'''
\set admin_a   '''a0000000-0000-4000-8000-000000000001'''
\set admin_b   '''b0000000-0000-4000-8000-000000000001'''

CREATE OR REPLACE FUNCTION _rtw_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'reidey-trip-uber-words: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'reidey-trip-uber-words: ok - %', p_desc;
END $$;

-- One trip of Reidey's answer on 17.11.2026, as the contract has it.
CREATE OR REPLACE FUNCTION _rtw_trip(p_uuid text, p_plate text, p_extra jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'uber_trip_uuid', p_uuid, 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', 'Erika', 'driver_last_name', 'Beispiel', 'plate', p_plate,
    'service_type', 'UberX', 'pickup_address', 'Beispielweg 1, 12345 Beispielstadt',
    'dropoff_address', 'Beispielweg 9, 12345 Beispielstadt', 'product_type', 'UberX',
    'payment_method', 'cash', 'ordered_at', '2026-11-17 10:00:00', 'dispatched_at', '2026-11-17 10:01:00',
    'started_at', '2026-11-17 10:08:00', 'arrived_at', '2026-11-17 10:31:00', 'distance_km', 12.40,
    'status', 'completed', 'vehicle_position_at_dispatch', jsonb_build_object('lat', 50.12345, 'lon', 8.6543),
    'fare_cents', 2390, 'rider_total_cents', 2600) || p_extra;
$$;

INSERT INTO cars (id, company_id, kennzeichen, created_by, fahrzeugtyp) VALUES
  ('ca000000-0000-4000-8000-0000000000e1', :company_a, 'RT-WA 101', :admin_a, 'Testmodell Kombi'),
  ('ca000000-0000-4000-8000-0000000000e2', :company_a, 'RT-WA 102', :admin_a, NULL),
  ('ca000000-0000-4000-8000-0000000000e3', :company_a, 'RT-WA 103', :admin_a, 'Erster Typ'),
  ('ca000000-0000-4000-8000-0000000000e4', :company_a, 'RT WA 103', :admin_a, 'Zweiter Typ'),
  ('ca000000-0000-4000-8000-0000000000e5', :company_b, 'RT-WB 104', :admin_b, 'Fremder Typ');

DO $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  r jsonb; v_t record; v_raw jsonb; v_before jsonb;
BEGIN
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-11-17', DATE '2026-11-17', ARRAY[DATE '2026-11-17'],
    jsonb_build_array(
      _rtw_trip('33333333-3333-4333-8333-333333333301', 'RT-WA 101'),
      _rtw_trip('33333333-3333-4333-8333-333333333302', 'RT-WA 101',
                '{"status": "rider_cancelled", "payment_method": "card", "started_at": null, "arrived_at": null,
                  "distance_km": null, "fare_cents": 500, "ordered_at": "2026-11-17 11:00:00", "dispatched_at": "2026-11-17 11:01:00"}'),
      _rtw_trip('33333333-3333-4333-8333-333333333303', 'RT-WA 102', '{"ordered_at": "2026-11-17 12:00:00", "dispatched_at": "2026-11-17 12:01:00", "fare_cents": 1200}'),
      _rtw_trip('33333333-3333-4333-8333-333333333304', 'rt wa-103', '{"ordered_at": "2026-11-17 13:00:00", "dispatched_at": "2026-11-17 13:01:00"}'),
      _rtw_trip('33333333-3333-4333-8333-333333333305', 'RT-ZZ 999', '{"ordered_at": "2026-11-17 14:00:00", "dispatched_at": "2026-11-17 14:01:00"}'),
      _rtw_trip('33333333-3333-4333-8333-333333333306', 'RT-WB 104', '{"ordered_at": "2026-11-17 15:00:00", "dispatched_at": "2026-11-17 15:01:00"}'),
      _rtw_trip('33333333-3333-4333-8333-333333333307', 'rt-wa101', '{"ordered_at": "2026-11-17 16:00:00", "dispatched_at": "2026-11-17 16:01:00"}')));
  PERFORM _rtw_ok('the writer took the day: seven trips inserted',
    (r ->> 'ok')::boolean AND r -> 'days' -> 0 ->> 'outcome' = 'imported' AND (r -> 'days' -> 0 ->> 'inserted')::int = 7);

  -- 1. words
  SELECT * INTO v_t FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333301';
  v_raw := v_t.raw_data_json;
  PERFORM _rtw_ok('1: a completed ride is abgeschlossen, in the column and in source_status',
    v_raw ->> 'Fahrtstatus' = 'abgeschlossen' AND v_t.source_status = 'abgeschlossen' AND v_t.trip_status = 'completed');
  PERFORM _rtw_ok('1: cash is Bar', v_raw ->> 'Zahlungsart' = 'Bar');
  PERFORM _rtw_ok('1: the fare is the JSON number 23.9, the distance the JSON number 12.4',
    jsonb_typeof(v_raw -> 'Fahrpreis') = 'number' AND (v_raw -> 'Fahrpreis')::text = '23.9'
    AND jsonb_typeof(v_raw -> 'Kilometer') = 'number' AND (v_raw -> 'Kilometer')::text = '12.4');
  PERFORM _rtw_ok('1: the four clock times carry milliseconds, as Uber''s file writes them',
    v_raw ->> 'Datum/Uhrzeit Auftragseingang' = '2026-11-17 10:00:00.000'
    AND v_raw ->> 'Uhrzeit der Auftragsuebermittlung' = '2026-11-17 10:01:00.000'
    AND v_raw ->> 'Uhrzeit des Fahrtbeginns' = '2026-11-17 10:08:00.000'
    AND v_raw ->> 'Uhrzeit des Fahrtendes' = '2026-11-17 10:31:00.000');
  PERFORM _rtw_ok('1: the order instant is still read from the stamp',
    v_t.order_transmitted_at = '2026-11-17 10:01:00+01'::timestamptz);
  PERFORM _rtw_ok('1: plate, driver, date, position and both addresses as sent',
    v_raw ->> 'Kennzeichen' = 'RT-WA 101' AND v_raw ->> 'Fahrername' = 'Erika Beispiel'
    AND v_raw ->> 'Datum der Fahrt' = '2026-11-17'
    AND v_raw ->> 'Standort des Fahrzeugs bei Auftragsuebermittlung' = '50.12345 8.6543'
    AND v_raw ->> 'Abholort' = 'Beispielweg 1, 12345 Beispielstadt' AND v_raw ->> 'Zielort' = 'Beispielweg 9, 12345 Beispielstadt');
  PERFORM _rtw_ok('1: what is not known stays JSON null, never 0 and never Nein',
    jsonb_typeof(v_raw -> 'Trinkgeld') = 'null' AND jsonb_typeof(v_raw -> 'Vorreservierte Fahrt') = 'null'
    AND jsonb_typeof(v_raw -> 'Geplante Abholzeit') = 'null');
  PERFORM _rtw_ok('1: 26 keys, the product and the rider total kept beside the 18 columns',
    (SELECT count(*) FROM jsonb_object_keys(v_raw)) = 26
    AND v_raw ->> 'uber_product_type' = 'UberX' AND v_raw ->> 'uber_rider_total' = '26.00');

  SELECT * INTO v_t FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333302';
  PERFORM _rtw_ok('1: a cancellation is storniert, paid in App, its fee a JSON number, no clock times, no distance',
    v_t.raw_data_json ->> 'Fahrtstatus' = 'storniert' AND v_t.source_status = 'storniert'
    AND v_t.raw_data_json ->> 'Zahlungsart' = 'App' AND (v_t.raw_data_json -> 'Fahrpreis')::text = '5'
    AND jsonb_typeof(v_t.raw_data_json -> 'Uhrzeit des Fahrtbeginns') = 'null'
    AND jsonb_typeof(v_t.raw_data_json -> 'Uhrzeit des Fahrtendes') = 'null'
    AND jsonb_typeof(v_t.raw_data_json -> 'Kilometer') = 'null');
  PERFORM _rtw_ok('1: whole euros are a whole JSON number',
    (SELECT (raw_data_json -> 'Fahrpreis')::text = '12' FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333303'));

  -- 2. car type
  PERFORM _rtw_ok('2: the company''s own car of the plate gives its type',
    (SELECT raw_data_json ->> 'Fahrzeugtyp' = 'Testmodell Kombi' AND car_id = 'ca000000-0000-4000-8000-0000000000e1'
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333301'));
  PERFORM _rtw_ok('2: a car with no type gives JSON null, not the product',
    (SELECT jsonb_typeof(raw_data_json -> 'Fahrzeugtyp') = 'null' AND car_id = 'ca000000-0000-4000-8000-0000000000e2'
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333303'));
  PERFORM _rtw_ok('2: a plate two cars share gives no car and JSON null',
    (SELECT jsonb_typeof(raw_data_json -> 'Fahrzeugtyp') = 'null' AND car_id IS NULL
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333304'));
  PERFORM _rtw_ok('2: a plate of no car gives JSON null',
    (SELECT jsonb_typeof(raw_data_json -> 'Fahrzeugtyp') = 'null' AND car_id IS NULL
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333305'));
  PERFORM _rtw_ok('2: another company''s car of that plate is never read',
    (SELECT jsonb_typeof(raw_data_json -> 'Fahrzeugtyp') = 'null' AND car_id IS NULL
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333306'));

  -- 4. controls: the plate key, not the spelling, finds the car; the old words are gone.
  PERFORM _rtw_ok('4: control: the same car spelled otherwise gives its type',
    (SELECT raw_data_json ->> 'Fahrzeugtyp' = 'Testmodell Kombi' AND raw_data_json ->> 'Kennzeichen' = 'rt-wa101'
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333307'));
  PERFORM _rtw_ok('4: control: the old words and the old text figures are gone from every row of the day',
    NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips
                 WHERE company_id = co AND trip_date = DATE '2026-11-17'
                   AND (raw_data_json ->> 'Fahrtstatus' IN ('Abgeschlossen', 'Storniert')
                        OR raw_data_json ->> 'Zahlungsart' IN ('Bargeld', 'Uber App')
                        OR jsonb_typeof(raw_data_json -> 'Fahrpreis') = 'string'
                        OR raw_data_json ->> 'Fahrzeugtyp' = 'UberX')));

  -- 3. stored
  SELECT raw_data_json INTO v_before FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333301';
  UPDATE cars SET fahrzeugtyp = 'Neues Modell' WHERE id = 'ca000000-0000-4000-8000-0000000000e1';
  r := public.fahrtenbuch_uber_trips_apply(co, DATE '2026-11-17', DATE '2026-11-17', ARRAY[DATE '2026-11-17'],
    jsonb_build_array(_rtw_trip('33333333-3333-4333-8333-333333333301', 'RT-WA 101', '{"fare_cents": 9990}')));
  PERFORM _rtw_ok('3: the same trip sent again with other figures inserts nothing and counts as changed_seen',
    (r -> 'days' -> 0 ->> 'inserted')::int = 0 AND (r -> 'days' -> 0 ->> 'changed_seen')::int = 1);
  PERFORM _rtw_ok('3: its stored row is the row it was, the car''s new type included',
    (SELECT raw_data_json = v_before AND price_amount = 23.90
       FROM fahrtenbuch_trips WHERE uber_trip_uuid = '33333333-3333-4333-8333-333333333301'));
END $$;

DROP FUNCTION _rtw_trip(text, text, jsonb);
DROP FUNCTION _rtw_ok(text, boolean);

ROLLBACK;
