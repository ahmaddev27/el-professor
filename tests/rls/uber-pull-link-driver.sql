/*
  The Uber pull links the driver on a pulled Fahrtenbuch trip (migration
  20261222140000).

  Slice 1 of the trips pull writes original_driver_id = NULL on every pulled
  trip and keeps only the Uber name in original_driver_name, so the
  note_trip_proposals / protected-trip dialog (which matches BY original_driver_id)
  found nothing for a pulled month. The fix, in three parts:

    A. a BEFORE INSERT trigger fills original_driver_id (and assigned_driver_id
       when NULL) from the company's own drivers, by an EXACT single
       normalised-name match, for the pull writer only;
    B. the immutability trigger becomes fill-once for original_driver_id /
       original_driver_name (NULL -> value once; value -> value and value ->
       NULL stay refused), every other column unconditionally immutable;
    C. a re-runnable backfill of the existing pulled trips, skipping protected
       trips.

  Runs against the same throwaway database as the owner (supabase_admin, which
  owns app_private). Every check raises on failure; a silent run is a pass. One
  transaction, rolled back at the end. Every figure, name and address is invented.

    1. Part A fills the driver at insert, case- and punctuation-insensitively
    2. no match and an ambiguous name both leave the driver NULL
    3. Part B: the driver is fill-once (NULL -> value once; then frozen)
    4. Part B: every other column stays unconditionally immutable
    5. Part C: the backfill fills a driver created after the pull, and is idempotent
    6. Part C: the backfill leaves a protected trip untouched
*/

\set ON_ERROR_STOP on

BEGIN;

-- ─── helpers ─────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _upl_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'uber-pull-link-driver: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'uber-pull-link-driver: ok - %', p_desc;
END $$;

-- Runs one statement as the owner in a rolled-back subtransaction; returns
-- `rows N` or `ERR <sqlstate> <message>`. Used for the refusal probes so a
-- failed UPDATE never persists.
CREATE OR REPLACE FUNCTION _upl_probe(p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_rows bigint; v_state text; v_msg text;
BEGIN
  BEGIN
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RAISE EXCEPTION USING ERRCODE = 'ZZ042', MESSAGE = 'rows ' || v_rows;
  EXCEPTION
    WHEN SQLSTATE 'ZZ042' THEN RETURN SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      RETURN 'ERR ' || v_state || ' ' || v_msg;
  END;
END $$;

-- One trip of Reidey's answer, with the 20 contract keys; the driver name is
-- the caller's, the status always completed.
CREATE OR REPLACE FUNCTION _upl_trip(p_uuid text, p_first text, p_last text, p_day text)
RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'uber_trip_uuid', p_uuid, 'uber_driver_uuid', NULL, 'uber_vehicle_uuid', NULL,
    'driver_first_name', p_first, 'driver_last_name', p_last, 'plate', 'XX-AB 123',
    'service_type', 'UberX', 'pickup_address', 'Musterstrasse 1, 12345 Musterstadt',
    'dropoff_address', 'Musterstrasse 2, 12345 Musterstadt', 'product_type', 'Taxi',
    'payment_method', 'cash', 'ordered_at', p_day || ' 10:00:00',
    'arrived_at', p_day || ' 10:25:00', 'dispatched_at', p_day || ' 10:01:00',
    'started_at', p_day || ' 10:05:00', 'distance_km', 7.5, 'status', 'completed',
    'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000);
$$;

-- Applies one pulled trip for the company, as the owner (the real writer runs
-- SECURITY DEFINER as supabase_admin, which is current_user here too).
CREATE OR REPLACE FUNCTION _upl_apply(p_co uuid, p_uuid text, p_first text, p_last text, p_day text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.fahrtenbuch_uber_trips_apply(
    p_co, p_day::date, p_day::date, ARRAY[p_day::date],
    jsonb_build_array(_upl_trip(p_uuid, p_first, p_last, p_day)));
END $$;

-- One stored trip, by its uber_trip_uuid.
CREATE OR REPLACE FUNCTION _upl_row(p_uuid text) RETURNS public.fahrtenbuch_trips
LANGUAGE sql AS $$ SELECT t FROM public.fahrtenbuch_trips t WHERE t.uber_trip_uuid = p_uuid::uuid $$;

DO $$
DECLARE
  co       CONSTANT uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin    CONSTANT uuid := 'a0000000-0000-4000-8000-000000000001';
  d_solo   CONSTANT uuid := 'd1000000-0000-4000-8000-0000000000a1';
  d_twin1  CONSTANT uuid := 'd1000000-0000-4000-8000-0000000000a2';
  d_twin2  CONSTANT uuid := 'd1000000-0000-4000-8000-0000000000a3';
  d_late   CONSTANT uuid := 'd1000000-0000-4000-8000-0000000000a4';
  d_ghost  CONSTANT uuid := 'd1000000-0000-4000-8000-0000000000a5';
  t_solo   CONSTANT text := 'a0000000-0000-4000-8000-00000000f001';
  t_norm   CONSTANT text := 'a0000000-0000-4000-8000-00000000f002';
  t_none   CONSTANT text := 'a0000000-0000-4000-8000-00000000f003';
  t_amb    CONSTANT text := 'a0000000-0000-4000-8000-00000000f004';
  t_late   CONSTANT text := 'a0000000-0000-4000-8000-00000000f005';
  t_ghost  CONSTANT text := 'a0000000-0000-4000-8000-00000000f006';
  note_id  CONSTANT uuid := 'e0000000-0000-4000-8000-00000000e001';
  link_id  CONSTANT uuid := 'e0000000-0000-4000-8000-00000000e002';
  v_rows bigint; v_n bigint; v_r text;
BEGIN
  -- Drivers that exist up front. 'Twin Name' twice makes that name ambiguous.
  INSERT INTO public.drivers (id, company_id, name, status) VALUES
    (d_solo,  co, 'Ahmed Hemaid', 'active'),
    (d_twin1, co, 'Twin Name',    'active'),
    (d_twin2, co, 'Twin Name',    'active');

  -- ─── 1. Part A fills the driver at insert ──────────────────────────────────
  PERFORM _upl_apply(co, t_solo, 'Ahmed', 'Hemaid', '2026-10-15');
  PERFORM _upl_ok('A: an exact name fills original_driver_id and assigned_driver_id',
    (SELECT original_driver_id = d_solo AND assigned_driver_id = d_solo
            AND original_driver_name = 'Ahmed Hemaid' FROM _upl_row(t_solo)));

  -- Case and punctuation are stripped before the match (the parser's rule).
  PERFORM _upl_apply(co, t_norm, 'AHMED', 'HEMAID.', '2026-10-16');
  PERFORM _upl_ok('A: the match ignores case and punctuation',
    (SELECT original_driver_id = d_solo AND assigned_driver_id = d_solo FROM _upl_row(t_norm)));

  -- ─── 2. no match and ambiguous both leave the driver NULL ──────────────────
  PERFORM _upl_apply(co, t_none, 'Nobody', 'Here', '2026-10-17');
  PERFORM _upl_ok('A: a name no driver carries leaves original and assigned NULL',
    (SELECT original_driver_id IS NULL AND assigned_driver_id IS NULL FROM _upl_row(t_none)));

  PERFORM _upl_apply(co, t_amb, 'Twin', 'Name', '2026-10-18');
  PERFORM _upl_ok('A: an ambiguous name (two drivers) leaves original and assigned NULL',
    (SELECT original_driver_id IS NULL AND assigned_driver_id IS NULL FROM _upl_row(t_amb)));

  -- ─── 3. Part B: the driver is fill-once ────────────────────────────────────
  -- NULL -> value is allowed once (this is what makes the dialog work for an
  -- older pulled trip). It must persist, so it runs outside the probe helper.
  UPDATE public.fahrtenbuch_trips SET original_driver_id = d_solo
   WHERE uber_trip_uuid = t_none::uuid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM _upl_ok('B: original_driver_id NULL -> value is allowed once',
    v_rows = 1 AND (SELECT original_driver_id = d_solo FROM _upl_row(t_none)));

  -- value -> a different value is refused.
  PERFORM _upl_ok('B: original_driver_id value -> value is refused',
    _upl_probe(format('UPDATE public.fahrtenbuch_trips SET original_driver_id = %L WHERE uber_trip_uuid = %L', d_twin1, t_none))
      LIKE '%immutable%');
  -- value -> NULL is refused.
  PERFORM _upl_ok('B: original_driver_id value -> NULL is refused',
    _upl_probe(format('UPDATE public.fahrtenbuch_trips SET original_driver_id = NULL WHERE uber_trip_uuid = %L', t_none))
      LIKE '%immutable%');
  -- original_driver_name was written non-null by the pull, so it is frozen.
  PERFORM _upl_ok('B: original_driver_name value -> value is refused',
    _upl_probe(format('UPDATE public.fahrtenbuch_trips SET original_driver_name = %L WHERE uber_trip_uuid = %L', 'Someone Else', t_solo))
      LIKE '%immutable%');

  -- ─── 4. Part B: every other column stays unconditionally immutable ─────────
  PERFORM _upl_ok('B control: trip_date is still immutable',
    _upl_probe(format('UPDATE public.fahrtenbuch_trips SET trip_date = trip_date + 1 WHERE uber_trip_uuid = %L', t_solo))
      LIKE '%immutable%');
  PERFORM _upl_ok('B control: price_amount is still immutable',
    _upl_probe(format('UPDATE public.fahrtenbuch_trips SET price_amount = 999 WHERE uber_trip_uuid = %L', t_solo))
      LIKE '%immutable%');

  -- ─── 5 & 6 setup: a later driver, and a protected ghost trip ───────────────
  -- 'Later Linked' has no driver when pulled, so Part A leaves it NULL.
  PERFORM _upl_apply(co, t_late, 'Later', 'Linked', '2026-10-19');
  PERFORM _upl_ok('setup: the later-driver trip starts with NULL original_driver_id',
    (SELECT original_driver_id IS NULL FROM _upl_row(t_late)));

  -- 'Protected Ghost' likewise starts NULL, then gets a live protection link.
  PERFORM _upl_apply(co, t_ghost, 'Protected', 'Ghost', '2026-10-20');
  INSERT INTO public.driver_notes (id, created_by, driver_id, note_text, company_id)
  VALUES (note_id, admin, d_solo, 'UPL protect', co);
  INSERT INTO public.driver_note_trips (id, company_id, note_id, trip_id, created_by)
  VALUES (link_id, co, note_id, (SELECT id FROM _upl_row(t_ghost)), admin);
  PERFORM _upl_ok('setup: the ghost trip is protected and still has NULL original_driver_id',
    app_private.trip_is_protected((SELECT id FROM _upl_row(t_ghost)))
    AND (SELECT original_driver_id IS NULL FROM _upl_row(t_ghost)));

  -- Now the drivers for both exist.
  INSERT INTO public.drivers (id, company_id, name, status) VALUES
    (d_late,  co, 'Later Linked',    'active'),
    (d_ghost, co, 'Protected Ghost', 'active');

  -- ─── 5. the backfill fills a later-created driver, and is idempotent ───────
  v_n := app_private.fahrtenbuch_backfill_pull_driver(co);
  PERFORM _upl_ok('C: the backfill reports at least one trip linked', v_n >= 1);
  PERFORM _upl_ok('C: the later-created driver''s pulled trip is now linked (original and assigned)',
    (SELECT original_driver_id = d_late AND assigned_driver_id = d_late FROM _upl_row(t_late)));

  -- A second run links nothing: filled trips are skipped, the ambiguous one has
  -- no single match, the protected one is excluded.
  PERFORM _upl_ok('C: a second backfill is idempotent (links nothing)',
    app_private.fahrtenbuch_backfill_pull_driver(co) = 0);

  -- ─── 6. the backfill leaves a protected trip untouched ─────────────────────
  PERFORM _upl_ok('C: the protected ghost trip keeps its NULL original_driver_id (skipped)',
    (SELECT original_driver_id IS NULL AND assigned_driver_id IS NULL FROM _upl_row(t_ghost)));
  -- Removing the protection lets the next backfill adopt it (one-way guarantee aside).
  UPDATE public.driver_note_trips SET removed_at = now(), removed_reason = 'UPL test'
   WHERE id = link_id;
  PERFORM _upl_ok('C: once un-protected, the backfill links the ghost trip',
    app_private.fahrtenbuch_backfill_pull_driver(co) = 1
    AND (SELECT original_driver_id = d_ghost FROM _upl_row(t_ghost)));
END $$;

ROLLBACK;
