/*
  The trips a fleet manager exports from Reidey (20261225100000).

  One rule per probe function: _pte_p_<rule>() builds its own export and answers
  whether the rule holds. Each is run once as written, and the ones the design
  asks a mutation control for are run again with the rule removed from the
  function body, inside a subtransaction that is thrown away. A control that
  still answers true fails the file: the probe would not have noticed.

  The link-against-withdrawal race needs two sessions and lives in
  partner-trip-exports-two-sessions.sql.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE TEMP TABLE _pte_results (ord serial, what text, ok boolean, note text);
CREATE TEMP TABLE _pte_seen (outcome text);

CREATE OR REPLACE FUNCTION _pte_ok(p_what text, p_ok boolean, p_note text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO _pte_results (what, ok, note) VALUES (p_what, p_ok IS TRUE, p_note);
END $$;

CREATE OR REPLACE FUNCTION _pte_co(p text DEFAULT 'a') RETURNS uuid
LANGUAGE sql AS $$ SELECT ('c0000000-0000-4000-8000-00000000000' || p)::uuid $$;

-- What a statement does as a role: 'ok', or the SQLSTATE and HINT it raised.
CREATE OR REPLACE FUNCTION _pte_as(p_role text, p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text := 'ok';
  v_hint text;
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', p_role);
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    v_out := SQLSTATE || ' ' || coalesce(v_hint, '');
  END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION _pte_trip(p_uuid uuid, p_day date, p_status text DEFAULT 'completed') RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'uber_trip_uuid', p_uuid, 'uber_driver_uuid', '99999999-9999-4999-8999-999999999901',
    'uber_vehicle_uuid', '99999999-9999-4999-8999-999999999902',
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123',
    'service_type', 'UberX', 'pickup_address', 'Musterstr. 1, Musterstadt',
    'dropoff_address', 'Beispielweg 2, Musterstadt', 'product_type', 'UberX', 'payment_method', 'cash',
    'ordered_at', p_day || ' 10:00:00', 'arrived_at', p_day || ' 10:20:00',
    'dispatched_at', p_day || ' 10:01:00', 'started_at', p_day || ' 10:25:00',
    'distance_km', 7.5, 'status', p_status,
    'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000)
$$;

CREATE OR REPLACE FUNCTION _pte_exported(p_uuid uuid, p_day date, p_status text DEFAULT 'completed') RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('state', 'exported', 'uber_trip_uuid', p_uuid,
    'exported_at', '2026-12-20T10:00:00Z', 'trip', _pte_trip(p_uuid, p_day, p_status))
$$;

CREATE OR REPLACE FUNCTION _pte_withdrawn(p_uuid uuid) RETURNS jsonb
LANGUAGE sql AS $$ SELECT jsonb_build_object('state', 'withdrawn', 'uber_trip_uuid', p_uuid) $$;

CREATE OR REPLACE FUNCTION _pte_after(p_co uuid) RETURNS bigint
LANGUAGE sql AS $$
  SELECT coalesce((SELECT last_seq FROM partner_trip_export_cursors WHERE company_id = p_co), 0)
$$;

CREATE OR REPLACE FUNCTION _pte_ledger(p_co uuid) RETURNS uuid
LANGUAGE sql AS $$
  SELECT coalesce((SELECT ledger_uuid FROM partner_trip_export_cursors WHERE company_id = p_co), _pte_co('e'))
$$;

-- One call as the service role, the way the edge job makes it.
CREATE OR REPLACE FUNCTION _pte_call(p_co uuid, p_ledger uuid, p_after bigint, p_entries jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_out jsonb;
BEGIN
  DISCARD PLANS;
  SET LOCAL ROLE service_role;
  v_out := public.partner_trip_exports_apply(p_co, p_ledger, p_after, p_entries);
  RESET ROLE;
  RETURN v_out;
END $$;

-- The next page after the stored cursor, numbered here.
CREATE OR REPLACE FUNCTION _pte_send(p_co uuid, VARIADIC p_entries jsonb[]) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_after bigint := _pte_after(p_co);
  v_page jsonb;
BEGIN
  SELECT jsonb_agg(e || jsonb_build_object('seq', v_after + n) ORDER BY n) INTO v_page
    FROM unnest(p_entries) WITH ORDINALITY AS x(e, n);
  RETURN _pte_call(p_co, _pte_ledger(p_co), v_after, v_page);
END $$;

CREATE OR REPLACE FUNCTION _pte_outcome(p_co uuid, p_uuid uuid) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  SELECT outcome INTO v FROM partner_trip_exports WHERE company_id = p_co AND uber_trip_uuid = p_uuid;
  INSERT INTO _pte_seen VALUES (v);
  RETURN v;
END $$;

CREATE OR REPLACE FUNCTION _pte_trips(p_co uuid, p_uuid uuid) RETURNS int
LANGUAGE sql AS $$
  SELECT count(*)::int FROM fahrtenbuch_trips WHERE company_id = p_co AND uber_trip_uuid = p_uuid
$$;

CREATE OR REPLACE FUNCTION _pte_link(p_uuid uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE v_note uuid; v_link uuid;
BEGIN
  INSERT INTO driver_notes (created_by, driver_id, note_text, company_id)
  VALUES ('a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-00000000000a', 'PTE', _pte_co())
  RETURNING id INTO v_note;
  INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
  SELECT _pte_co(), v_note, t.id, 'a0000000-0000-4000-8000-000000000001'
    FROM fahrtenbuch_trips t WHERE t.company_id = _pte_co() AND t.uber_trip_uuid = p_uuid
  RETURNING id INTO v_link;
  RETURN v_link;
END $$;

-- ─── fixtures ────────────────────────────────────────────────────────────────

INSERT INTO drivers (id, company_id, name) VALUES
  ('d0000000-0000-4000-8000-0000000000e1', _pte_co(), 'Max Muster'),
  ('d0000000-0000-4000-8000-0000000000e2', _pte_co(), 'Erika Probe');
INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  ('e0000000-0000-4000-8000-0000000000e1', _pte_co(), 'XX-AB 123', 'a0000000-0000-4000-8000-000000000001');

-- ─── the written trip and the doors ──────────────────────────────────────────

DO $$
DECLARE
  u constant uuid := '11111111-1111-4111-8111-000000000001';
  r jsonb; t record; v_before bigint; v_up uuid; v_call text;
BEGIN
  r := _pte_send(_pte_co(), _pte_exported(u, '2026-10-01'));
  PERFORM _pte_ok('an export is applied', (r ->> 'ok')::boolean AND r -> 'outcomes' ->> 'written' = '1', r::text);
  PERFORM _pte_ok('the outcome is written', _pte_outcome(_pte_co(), u) = 'written');
  SELECT x.original_driver_id, x.car_id, i.source INTO t
    FROM fahrtenbuch_trips x JOIN fahrtenbuch_imports i ON i.id = x.import_id
   WHERE x.company_id = _pte_co() AND x.uber_trip_uuid = u;
  PERFORM _pte_ok('the trip has its driver', t.original_driver_id = 'd0000000-0000-4000-8000-0000000000e1');
  PERFORM _pte_ok('the trip has its car', t.car_id = 'e0000000-0000-4000-8000-0000000000e1');
  PERFORM _pte_ok('the trip is in the month''s uber_pull import', t.source = 'uber_pull');

  v_before := _pte_after(_pte_co());
  r := _pte_call(_pte_co(), _pte_co('e'), v_before, '[]'::jsonb);
  PERFORM _pte_ok('an empty page changes nothing', (r ->> 'ok')::boolean AND r -> 'outcomes' = '{}'::jsonb
    AND _pte_after(_pte_co()) = v_before AND _pte_trips(_pte_co(), u) = 1, r::text);

  v_call := format('SELECT public.partner_trip_exports_apply(%L, %L, 0, %L)', _pte_co(), _pte_co('e'), '[]');
  PERFORM _pte_ok('a company admin may not apply',
    _pte_as('authenticated', 'a0000000-0000-4000-8000-000000000001', v_call) LIKE '42501%');
  PERFORM _pte_ok('anon may not apply', _pte_as('anon', NULL, v_call) LIKE '42501%');
  PERFORM _pte_ok('a company admin may not record a failure', _pte_as('authenticated',
    'a0000000-0000-4000-8000-000000000001',
    format('SELECT public.partner_trip_exports_fetch_failed(%L, %L)', _pte_co(), 'partner_refused')) LIKE '42501%');
  PERFORM _pte_ok('a company admin may not write the table', _pte_as('authenticated',
    'a0000000-0000-4000-8000-000000000001', format('DELETE FROM partner_trip_exports WHERE company_id = %L', _pte_co())) LIKE '42501%');
  PERFORM _pte_ok('a company admin reads its own rows', _pte_as('authenticated',
    'a0000000-0000-4000-8000-000000000001',
    'DO $q$ BEGIN IF NOT EXISTS (SELECT 1 FROM partner_trip_exports) THEN RAISE EXCEPTION ''none''; END IF; END $q$') = 'ok');
  PERFORM _pte_ok('another company reads none of them', _pte_as('authenticated',
    'b0000000-0000-4000-8000-000000000001',
    'DO $q$ BEGIN IF EXISTS (SELECT 1 FROM partner_trip_exports) THEN RAISE EXCEPTION ''seen''; END IF; END $q$') = 'ok');

  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status)
  VALUES (_pte_co(), 10, 2026, 'upload.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed') RETURNING id INTO v_up;
  PERFORM _pte_ok('an upload may not add to an exported day', _pte_as('authenticated',
    'a0000000-0000-4000-8000-000000000001', format(
      'INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name) VALUES (%L, %L, DATE ''2026-10-01'', ''x'', ''x'')',
      _pte_co(), v_up)) LIKE '% day_pulled');
END $$;

-- ─── the outcomes of a write that does not happen ────────────────────────────

CREATE OR REPLACE FUNCTION _pte_raise_probe() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trip_date = DATE '2026-10-05' THEN RAISE EXCEPTION 'probe'; END IF;
  RETURN NEW;
END $$;

DO $$
DECLARE
  v_sim uuid; r jsonb;
  u_null constant uuid := '11111111-1111-4111-8111-000000000002';
  u_word constant uuid := '11111111-1111-4111-8111-000000000003';
  u_ok   constant uuid := '11111111-1111-4111-8111-000000000004';
  u_sim  constant uuid := '11111111-1111-4111-8111-000000000005';
  u_fail constant uuid := '11111111-1111-4111-8111-000000000006';
  u_next constant uuid := '11111111-1111-4111-8111-000000000007';
BEGIN
  r := _pte_send(_pte_co(), _pte_exported(u_null, '2026-10-02') || '{"trip": null}'::jsonb,
         _pte_exported(u_word, '2026-10-02', 'delivery_done'), _pte_exported(u_ok, '2026-10-02'));
  PERFORM _pte_ok('a trip the feed sends as null is not storable', _pte_outcome(_pte_co(), u_null) = 'not_storable', r::text);
  PERFORM _pte_ok('a status word without a rule is not storable', _pte_outcome(_pte_co(), u_word) = 'not_storable');
  PERFORM _pte_ok('one bad trip does not hold back its neighbour', _pte_outcome(_pte_co(), u_ok) = 'written');

  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status, is_simulated)
  VALUES (_pte_co(), 8, 2026, 'SIMULIERT-august.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed', true) RETURNING id INTO v_sim;
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name, is_simulated)
  VALUES (_pte_co(), v_sim, DATE '2026-08-05', 'Max Muster', 'Max Muster', true);
  PERFORM _pte_send(_pte_co(), _pte_exported(u_sim, '2026-08-04'));
  PERFORM _pte_ok('a day in a simulated week is refused', _pte_outcome(_pte_co(), u_sim) = 'refused_simulated_week'
    AND _pte_trips(_pte_co(), u_sim) = 0);

  CREATE TRIGGER _pte_raise BEFORE INSERT ON fahrtenbuch_trips FOR EACH ROW EXECUTE FUNCTION _pte_raise_probe();
  r := _pte_send(_pte_co(), _pte_exported(u_fail, '2026-10-05'), _pte_exported(u_next, '2026-10-06'));
  PERFORM _pte_ok('a day that raises is failed', _pte_outcome(_pte_co(), u_fail) = 'failed', r::text);
  PERFORM _pte_ok('another day of the same page is written', _pte_outcome(_pte_co(), u_next) = 'written');
  PERFORM _pte_ok('a failed day is counted and waits 55 minutes', EXISTS (
    SELECT 1 FROM partner_trip_exports WHERE company_id = _pte_co() AND uber_trip_uuid = u_fail
       AND attempts = 1 AND next_try_at > clock_timestamp()));
  DROP TRIGGER _pte_raise ON fahrtenbuch_trips;
  PERFORM _pte_call(_pte_co(), _pte_co('e'), _pte_after(_pte_co()), '[]'::jsonb);
  PERFORM _pte_ok('a failed day is not tried again before it is due', _pte_outcome(_pte_co(), u_fail) = 'failed'
    AND _pte_trips(_pte_co(), u_fail) = 0);
  UPDATE partner_trip_exports SET next_try_at = now() - interval '1 second'
   WHERE company_id = _pte_co() AND uber_trip_uuid = u_fail;
  PERFORM _pte_call(_pte_co(), _pte_co('e'), _pte_after(_pte_co()), '[]'::jsonb);
  PERFORM _pte_ok('a failed day is written by the next run once it is due', _pte_outcome(_pte_co(), u_fail) = 'written');
END $$;

-- ─── one rule, one probe ─────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _pte_p_retry() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_up uuid; v_ok boolean; r jsonb;
BEGIN
  INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by, status)
  VALUES (_pte_co(), 9, 2026, 'upload-' || u || '.xlsx', 'a0000000-0000-4000-8000-000000000001', 'confirmed') RETURNING id INTO v_up;
  INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
  VALUES (_pte_co(), v_up, DATE '2026-09-07', 'x', 'x');
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-09-07'));
  v_ok := _pte_outcome(_pte_co(), u) = 'day_uploaded';
  DELETE FROM fahrtenbuch_trips WHERE import_id = v_up;
  -- The ledger of the moment: a refused call would leave the outcome unchanged
  -- and the probe would answer true without having run the retry at all.
  r := _pte_call(_pte_co(), _pte_ledger(_pte_co()), _pte_after(_pte_co()), '[]'::jsonb);
  IF NOT (r ->> 'ok')::boolean THEN RAISE EXCEPTION 'pte retry: the next run was refused %', r; END IF;
  RETURN v_ok AND _pte_outcome(_pte_co(), u) = 'day_uploaded' AND _pte_trips(_pte_co(), u) = 0;
END $$;

CREATE OR REPLACE FUNCTION _pte_p_cursor() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_after bigint; r jsonb;
BEGIN
  v_after := _pte_after(_pte_co());
  PERFORM _pte_send(_pte_co(), _pte_exported(gen_random_uuid(), '2026-10-07'));
  r := _pte_call(_pte_co(), _pte_ledger(_pte_co()), v_after,
         jsonb_build_array(_pte_exported(u, '2026-10-07') || jsonb_build_object('seq', v_after + 2)));
  RETURN r ->> 'reason' IS NOT DISTINCT FROM 'cursor_moved'
    AND NOT EXISTS (SELECT 1 FROM partner_trip_exports WHERE uber_trip_uuid = u);
END $$;

CREATE OR REPLACE FUNCTION _pte_p_company() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_ok boolean;
BEGIN
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-08'));
  PERFORM _pte_send(_pte_co('b'), _pte_exported(u, '2026-10-08'));
  v_ok := _pte_trips(_pte_co(), u) = 1 AND _pte_trips(_pte_co('b'), u) = 1;
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN v_ok AND _pte_outcome(_pte_co(), u) = 'removed'
    AND _pte_trips(_pte_co(), u) = 0 AND _pte_trips(_pte_co('b'), u) = 1;
END $$;

CREATE OR REPLACE FUNCTION _pte_p_linked() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid();
BEGIN
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-09'));
  PERFORM _pte_link(u);
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN _pte_outcome(_pte_co(), u) = 'kept_linked' AND _pte_trips(_pte_co(), u) = 1;
END $$;

CREATE OR REPLACE FUNCTION _pte_p_in_use() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid();
BEGIN
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-12'));
  UPDATE fahrtenbuch_trips SET assigned_driver_id = 'd0000000-0000-4000-8000-0000000000e2',
         assigned_driver_name = 'Erika Probe' WHERE company_id = _pte_co() AND uber_trip_uuid = u;
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN _pte_outcome(_pte_co(), u) = 'kept_in_use' AND _pte_trips(_pte_co(), u) = 1;
END $$;

-- A trip that was there before the feed named it (the old pull wrote it).
CREATE OR REPLACE FUNCTION _pte_p_preexisting() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); d constant date := '2026-10-19'; v_ok boolean;
BEGIN
  PERFORM public.fahrtenbuch_uber_trips_apply(_pte_co(), d, d, ARRAY[d], jsonb_build_array(_pte_trip(u, d)));
  PERFORM _pte_send(_pte_co(), _pte_exported(u, d));
  v_ok := _pte_outcome(_pte_co(), u) = 'written' AND _pte_trips(_pte_co(), u) = 1;
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN v_ok AND _pte_outcome(_pte_co(), u) = 'never_written' AND _pte_trips(_pte_co(), u) = 1;
END $$;

-- A trip the feed inserted stays its own after a second export of it.
CREATE OR REPLACE FUNCTION _pte_p_reexported() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid();
BEGIN
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-20'));
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-20'));
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN _pte_outcome(_pte_co(), u) = 'removed' AND _pte_trips(_pte_co(), u) = 0;
END $$;

-- An export date that does not exist costs its own entry, never the page.
CREATE OR REPLACE FUNCTION _pte_p_bad_date() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); u_ok constant uuid := gen_random_uuid(); v_after bigint; r jsonb;
BEGIN
  v_after := _pte_after(_pte_co());
  r := _pte_send(_pte_co(),
         _pte_exported(u, '2026-10-21') || '{"exported_at": "2026-13-01T00:00:00Z"}'::jsonb,
         _pte_exported(u_ok, '2026-10-21'));
  RETURN (r ->> 'ok')::boolean AND _pte_after(_pte_co()) = v_after + 2
    AND _pte_outcome(_pte_co(), u) = 'not_storable' AND _pte_trips(_pte_co(), u) = 0
    AND _pte_outcome(_pte_co(), u_ok) = 'written';
END $$;

-- One branch of the in-use test. A sibling withdrawn before the reference
-- exists proves the branch, not the month, is what keeps the other one.
CREATE OR REPLACE FUNCTION _pte_p_ref(p_kind text, p_day date) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  u constant uuid := gen_random_uuid(); u_free constant uuid := gen_random_uuid();
  t fahrtenbuch_trips; v_plan uuid; v_block uuid; v_free boolean;
  m int := extract(month FROM p_day); y int := extract(year FROM p_day);
BEGIN
  -- These two hang on the month's import, so a row an earlier run of the probe
  -- left would keep the free trip too and the control would measure nothing.
  DELETE FROM historical_reconciliations WHERE company_id = _pte_co() AND month = m AND year = y;
  DELETE FROM historical_wh_saved_plans WHERE company_id = _pte_co() AND month = m AND year = y;
  PERFORM _pte_send(_pte_co(),
    jsonb_set(_pte_exported(u, p_day), '{trip,driver_first_name}', '"Nina"'),
    jsonb_set(_pte_exported(u_free, p_day), '{trip,driver_first_name}', '"Nina"'));
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u_free));
  v_free := _pte_outcome(_pte_co(), u_free) = 'removed';
  SELECT * INTO t FROM fahrtenbuch_trips WHERE company_id = _pte_co() AND uber_trip_uuid = u;
  IF t.original_driver_id IS NOT NULL THEN RAISE EXCEPTION 'pte ref: the trip has a driver id'; END IF;

  IF p_kind = 'name' THEN
    UPDATE fahrtenbuch_trips SET assigned_driver_name = 'Otto Anders' WHERE id = t.id;
  ELSIF p_kind = 'audit' THEN
    INSERT INTO fahrtenbuch_assignment_audit (company_id, trip_id, trip_date, start_time, end_time,
      price_amount, original_driver_name, new_assigned_driver_name, changed_by)
    VALUES (_pte_co(), t.id, p_day, '10:25', '10:45', 0, 'x', 'x', 'a0000000-0000-4000-8000-000000000001');
  ELSIF p_kind = 'plan' THEN
    INSERT INTO monthly_plans (company_id, year, month, switch_minutes) VALUES (_pte_co(), y, m, 30)
    RETURNING id INTO v_plan;
    INSERT INTO monthly_plan_blocks (company_id, plan_id, block_key, car_identifier, starts_at, ends_at,
      span_minutes, ride_minutes)
    VALUES (_pte_co(), v_plan, 'pte', 'XX-AB 123', p_day, p_day, 0, 0) RETURNING id INTO v_block;
    INSERT INTO monthly_plan_block_trips (company_id, plan_id, block_id, trip_id, starts_at, ends_at,
      minutes, time_source)
    VALUES (_pte_co(), v_plan, v_block, t.id, p_day, p_day, 0, 'instants');
  ELSIF p_kind = 'reconciliation' THEN
    INSERT INTO historical_reconciliations (company_id, month, year, import_id)
    VALUES (_pte_co(), m, y, t.import_id);
  ELSIF p_kind = 'saved_plan' THEN
    INSERT INTO historical_wh_saved_plans (company_id, month, year, import_id)
    VALUES (_pte_co(), m, y, t.import_id);
  ELSE
    RAISE EXCEPTION 'pte ref: unknown kind';
  END IF;

  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  RETURN v_free AND _pte_outcome(_pte_co(), u) = 'kept_in_use' AND _pte_trips(_pte_co(), u) = 1;
END $$;

CREATE OR REPLACE FUNCTION _pte_p_name() RETURNS boolean
LANGUAGE sql AS $$ SELECT _pte_p_ref('name', '2026-10-22') $$;
CREATE OR REPLACE FUNCTION _pte_p_audit() RETURNS boolean
LANGUAGE sql AS $$ SELECT _pte_p_ref('audit', '2026-10-23') $$;
CREATE OR REPLACE FUNCTION _pte_p_block_trip() RETURNS boolean
LANGUAGE sql AS $$ SELECT _pte_p_ref('plan', '2026-10-26') $$;
CREATE OR REPLACE FUNCTION _pte_p_reconciliation() RETURNS boolean
LANGUAGE sql AS $$ SELECT _pte_p_ref('reconciliation', '2026-07-06') $$;
CREATE OR REPLACE FUNCTION _pte_p_saved_plan() RETURNS boolean
LANGUAGE sql AS $$ SELECT _pte_p_ref('saved_plan', '2026-06-08') $$;

-- ─── the probes, as written ──────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _pte_ok('rule retry: day_uploaded is recorded and not retried', _pte_p_retry());
  PERFORM _pte_ok('rule cursor: a wrong after stores nothing', _pte_p_cursor());
  PERFORM _pte_ok('rule company: a withdrawal removes its own company''s trip only', _pte_p_company());
  PERFORM _pte_ok('rule linked: a trip with a live note link is kept', _pte_p_linked());
  PERFORM _pte_ok('rule in use: a reassigned trip is kept', _pte_p_in_use());
  PERFORM _pte_ok('rule pre-existing: a trip the feed did not insert survives a withdrawal', _pte_p_preexisting());
  PERFORM _pte_ok('rule re-export: a trip the feed inserted is still withdrawn', _pte_p_reexported());
  PERFORM _pte_ok('rule bad date: an impossible export date is not storable', _pte_p_bad_date());
  PERFORM _pte_ok('rule in use: differing names without driver ids', _pte_p_name());
  PERFORM _pte_ok('rule in use: an assignment audit row', _pte_p_audit());
  PERFORM _pte_ok('rule in use: a monthly plan block trip', _pte_p_block_trip());
  PERFORM _pte_ok('rule in use: a historical reconciliation', _pte_p_reconciliation());
  PERFORM _pte_ok('rule in use: a saved working hours plan', _pte_p_saved_plan());
END $$;

DO $$
DECLARE
  u      constant uuid := gen_random_uuid();
  u_more constant uuid := gen_random_uuid();
  u_link constant uuid := gen_random_uuid();
  u_plan constant uuid := gen_random_uuid();
  u_none constant uuid := gen_random_uuid();
  v_import uuid; v_rows int; v_link uuid; v_state text; r jsonb;
BEGIN
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-13'), _pte_exported(u_more, '2026-10-13'));
  SELECT import_id INTO v_import FROM fahrtenbuch_trips WHERE company_id = _pte_co() AND uber_trip_uuid = u;
  SELECT row_count INTO v_rows FROM fahrtenbuch_imports WHERE id = v_import;
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u));
  PERFORM _pte_ok('a withdrawal removes that trip', _pte_outcome(_pte_co(), u) = 'removed' AND _pte_trips(_pte_co(), u) = 0);
  PERFORM _pte_ok('and no other', _pte_trips(_pte_co(), u_more) = 1);
  PERFORM _pte_ok('and counts the import down by one',
    (SELECT row_count FROM fahrtenbuch_imports WHERE id = v_import) = v_rows - 1);
  PERFORM _pte_send(_pte_co(), _pte_exported(u, '2026-10-13'));
  PERFORM _pte_ok('a removed trip may be exported again', _pte_outcome(_pte_co(), u) = 'written' AND _pte_trips(_pte_co(), u) = 1);

  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u_none));
  PERFORM _pte_ok('a withdrawal of a trip never fetched writes nothing', _pte_outcome(_pte_co(), u_none) = 'never_written');

  PERFORM _pte_send(_pte_co(), _pte_exported(u_link, '2026-10-14'));
  v_link := _pte_link(u_link);
  BEGIN
    DELETE FROM fahrtenbuch_trips WHERE uber_trip_uuid = u_link;
    v_state := 'ok';
  EXCEPTION WHEN OTHERS THEN
    v_state := SQLSTATE || ' ' || SQLERRM;
  END;
  PERFORM _pte_ok('the protected-delete guard still refuses a linked trip', v_state <> 'ok' AND _pte_trips(_pte_co(), u_link) = 1, v_state);
  UPDATE driver_note_trips SET removed_at = now(), removed_by = 'a0000000-0000-4000-8000-000000000001',
         removed_reason = 'probe' WHERE id = v_link;
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u_link));
  PERFORM _pte_ok('a trip whose link was removed is deleted', _pte_outcome(_pte_co(), u_link) = 'removed' AND _pte_trips(_pte_co(), u_link) = 0);
  PERFORM _pte_ok('the removed link is archived first', EXISTS (
    SELECT 1 FROM app_private.partner_trip_export_removed x
     WHERE x.company_id = _pte_co() AND x.uber_trip_uuid = u_link
       AND x.note_links -> 0 ->> 'removed_reason' = 'probe' AND x.trip ->> 'uber_trip_uuid' = u_link::text));

  PERFORM _pte_send(_pte_co(), _pte_exported(u_plan, '2026-11-03'));
  SELECT import_id INTO v_import FROM fahrtenbuch_trips WHERE company_id = _pte_co() AND uber_trip_uuid = u_plan;
  INSERT INTO company_planning_runs (company_id, month, year, import_id) VALUES (_pte_co(), 11, 2026, v_import);
  PERFORM _pte_send(_pte_co(), _pte_withdrawn(u_plan));
  PERFORM _pte_ok('a planned month keeps its trip', _pte_outcome(_pte_co(), u_plan) = 'kept_in_use' AND _pte_trips(_pte_co(), u_plan) = 1);

  r := _pte_call(_pte_co(), _pte_co('f'), 0, jsonb_build_array(_pte_exported(gen_random_uuid(), '2026-10-15') || '{"seq": 1}'::jsonb));
  PERFORM _pte_ok('a new ledger counts from zero', (r ->> 'ok')::boolean AND _pte_after(_pte_co()) = 1, r::text);

  SELECT count(*) INTO v_rows FROM partner_trip_exports WHERE company_id = _pte_co('b');
  v_import := NULL;
  UPDATE companies SET subscription_status = 'inactive' WHERE id = _pte_co('b');
  r := _pte_send(_pte_co('b'), _pte_exported(gen_random_uuid(), '2026-10-16'));
  PERFORM _pte_ok('a blocked company is stored nothing', r ->> 'reason' = 'company_blocked'
    AND (SELECT count(*) FROM partner_trip_exports WHERE company_id = _pte_co('b')) = v_rows, r::text);
  UPDATE companies SET subscription_status = 'active' WHERE id = _pte_co('b');

  SET LOCAL ROLE service_role;
  PERFORM public.partner_trip_exports_fetch_failed(_pte_co(), 'partner_refused');
  RESET ROLE;
  PERFORM _pte_ok('a failed fetch records its code and leaves the cursor', EXISTS (
    SELECT 1 FROM partner_trip_export_cursors WHERE company_id = _pte_co() AND last_error = 'partner_refused' AND last_seq = 1
       AND last_error_at IS NOT NULL));

  PERFORM _pte_ok('all nine outcomes were reached',
    (SELECT count(DISTINCT outcome) FROM _pte_seen) = 9,
    (SELECT string_agg(DISTINCT outcome, ',') FROM _pte_seen));
END $$;

-- ─── mutation controls ───────────────────────────────────────────────────────
/*
  Each removes one rule from the function bodies, runs the rule's probe and
  throws everything away. The control passes only on the expected result: the
  probe answering false, or raising the named SQLSTATE.
*/
CREATE OR REPLACE FUNCTION _pte_control(p_what text, p_fns text[], p_old text, p_new text, p_probe text,
  p_expect text DEFAULT 'probe answered false') RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_fn text; v_def text; v_held boolean; v_note text;
BEGIN
  BEGIN
    FOREACH v_fn IN ARRAY p_fns LOOP
      v_def := pg_get_functiondef(v_fn::regprocedure);
      IF position(p_old IN v_def) = 0 THEN
        RAISE EXCEPTION 'pte_stale';
      END IF;
      EXECUTE replace(v_def, p_old, p_new);
    END LOOP;
    BEGIN
      EXECUTE format('SELECT %s()', p_probe) INTO v_held;
      v_note := 'probe answered ' || coalesce(v_held::text, 'null');
    EXCEPTION WHEN OTHERS THEN
      v_held := false;
      v_note := 'probe raised ' || SQLSTATE;
    END;
    RAISE EXCEPTION 'pte_rollback';
  EXCEPTION WHEN raise_exception THEN
    RESET ROLE;
    IF SQLERRM = 'pte_stale' THEN
      v_held := true;
      v_note := 'the text to remove is not in ' || v_fn;
    END IF;
  END;
  PERFORM _pte_ok('control ' || p_what, v_held IS FALSE AND v_note = p_expect, v_note);
END $$;

SELECT _pte_control('cursor comparison', ARRAY['public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)'],
  'IF p_after IS DISTINCT FROM', 'IF false AND p_after IS DISTINCT FROM', '_pte_p_cursor');
SELECT _pte_control('company term of the delete', ARRAY['app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)'],
  'WHERE company_id = p_company_id AND uber_trip_uuid = p_uuid;', 'WHERE uber_trip_uuid = p_uuid;', '_pte_p_company');
SELECT _pte_control('live link check', ARRAY['app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)'],
  'AND l.removed_at IS NULL) THEN', 'AND false) THEN', '_pte_p_linked',
  'probe raised 23503');
SELECT _pte_control('in use check', ARRAY['app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)'],
  'IF app_private.partner_trip_export_in_use(v_trip) THEN', 'IF false THEN', '_pte_p_in_use');
SELECT _pte_control('day_uploaded is not retried', ARRAY[
    'public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)',
    'app_private.partner_trip_export_write_day(uuid, date)'],
  'r.outcome = ''failed''', 'r.outcome IN (''failed'', ''day_uploaded'')', '_pte_p_retry');

SELECT _pte_control('the feed removes only what it inserted', ARRAY['app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)'],
  'IF p_inserted IS NOT TRUE THEN', 'IF false THEN', '_pte_p_preexisting');
SELECT _pte_control('a second export keeps the flag', ARRAY['app_private.partner_trip_export_write_day(uuid, date)'],
  'THEN r.trip_inserted AND r.trip_id IS NOT DISTINCT FROM t.id', 'THEN false', '_pte_p_reexported');
SELECT _pte_control('the guarded export date', ARRAY['app_private.partner_trip_export_record(uuid, jsonb)'],
  'WHEN data_exception THEN', 'WHEN division_by_zero THEN', '_pte_p_bad_date', 'probe raised 22008');
SELECT _pte_control('in use by names', ARRAY['app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)'],
  'AND p_trip.assigned_driver_name IS DISTINCT FROM p_trip.original_driver_name)', 'AND false)', '_pte_p_name');
SELECT _pte_control('in use by the audit', ARRAY['app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)'],
  'WHERE a.trip_id = p_trip.id)', 'WHERE false)', '_pte_p_audit');
SELECT _pte_control('in use by a plan block trip', ARRAY['app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)'],
  'AND m.trip_id = p_trip.id)', 'AND false)', '_pte_p_block_trip');
SELECT _pte_control('in use by a reconciliation', ARRAY['app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)'],
  'WHERE h.import_id = p_trip.import_id)', 'WHERE false)', '_pte_p_reconciliation');
SELECT _pte_control('in use by a saved plan', ARRAY['app_private.partner_trip_export_in_use(public.fahrtenbuch_trips)'],
  'WHERE w.import_id = p_trip.import_id)', 'WHERE false)', '_pte_p_saved_plan');

-- ─── verdict ─────────────────────────────────────────────────────────────────

SELECT ord, what, ok, note FROM _pte_results ORDER BY ord;

DO $$
DECLARE v_bad text; v_n int;
BEGIN
  SELECT string_agg(what || coalesce(' [' || note || ']', ''), E'\n') INTO v_bad FROM _pte_results WHERE NOT ok;
  SELECT count(*) INTO v_n FROM _pte_results;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION E'partner-trip-exports: failed probes:\n%', v_bad;
  END IF;
  RAISE NOTICE 'partner-trip-exports: % probes held', v_n;
END $$;

ROLLBACK;
