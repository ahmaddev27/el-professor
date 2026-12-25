/*
  A note link made while a withdrawal is deleting the same trip
  (20261225100000). One session cannot show it, so this file opens two with
  dblink, in both orders: the trip is either kept with its link, or removed and
  the link refused. It ends by removing the FOR UPDATE from the withdrawal and
  running the first order again, which must then fail.

  dblink works on committed rows, so the fixtures are committed, belong to a
  company of their own and are removed at the end, the function restored.
*/

\set ON_ERROR_STOP on

CREATE SCHEMA _ptx;
-- An earlier file may already have installed dblink, in a schema of its own.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'dblink') THEN
    CREATE SCHEMA IF NOT EXISTS _ptx_dblink;
    CREATE EXTENSION dblink WITH SCHEMA _ptx_dblink;
  END IF;
  PERFORM set_config('search_path', 'public, _ptx, ' ||
    (SELECT quote_ident(n.nspname) FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'dblink'), false);
END $$;

CREATE TABLE _ptx.results (ord serial, what text, ok boolean, note text);

CREATE FUNCTION _ptx.ok(p_what text, p_ok boolean, p_note text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$ INSERT INTO _ptx.results (what, ok, note) VALUES (p_what, p_ok IS TRUE, p_note) $$;

CREATE FUNCTION _ptx.open(p_name text, p_role text) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE v_pid int;
BEGIN
  -- A server with no Unix socket is reached over TCP, as vehicle-day-two-sessions does.
  PERFORM dblink_connect(p_name, format('dbname=%s user=supabase_admin', current_database())
    || CASE WHEN coalesce(current_setting('unix_socket_directories', true), '') = ''
            THEN format(' host=%s port=%s', coalesce(host(inet_server_addr()), 'localhost'), current_setting('port'))
            ELSE '' END);
  PERFORM dblink_exec(p_name, 'BEGIN');
  IF p_role IS NOT NULL THEN
    PERFORM dblink_exec(p_name, format('SET LOCAL ROLE %I', p_role));
  END IF;
  SELECT pid INTO v_pid FROM dblink(p_name, 'SELECT pg_backend_pid()') AS t(pid int);
  RETURN v_pid;
END $$;

CREATE FUNCTION _ptx.waits(p_pid int) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 1..100 LOOP
    PERFORM pg_stat_clear_snapshot();
    IF EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = p_pid AND wait_event_type = 'Lock') THEN
      RETURN true;
    END IF;
    PERFORM pg_sleep(0.05);
  END LOOP;
  RETURN false;
END $$;

-- What the sent statement answered: its first column, or the error.
CREATE FUNCTION _ptx.result(p_name text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text;
BEGIN
  FOR i IN 1..200 LOOP
    EXIT WHEN dblink_is_busy(p_name) = 0;
    PERFORM pg_sleep(0.05);
  END LOOP;
  SELECT r INTO v_out FROM dblink_get_result(p_name, false) AS t(r text);
  IF dblink_error_message(p_name) IS DISTINCT FROM 'OK' THEN
    v_out := dblink_error_message(p_name);
  END IF;
  PERFORM * FROM dblink_get_result(p_name, false) AS t(r text);
  RETURN v_out;
END $$;

INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
VALUES ('c0000000-0000-4000-8000-0000000000f1', 'Race', 'pte-race', 'approved', 'active', 'basic', 'active');
INSERT INTO drivers (id, company_id, name)
VALUES ('d0000000-0000-4000-8000-0000000000f1', 'c0000000-0000-4000-8000-0000000000f1', 'Max Muster');

-- The next page of one entry for the racing company.
CREATE FUNCTION _ptx.page(p_uuid uuid, p_state text) RETURNS text
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  co constant uuid := 'c0000000-0000-4000-8000-0000000000f1';
  v_after bigint := coalesce((SELECT last_seq FROM partner_trip_export_cursors WHERE company_id = co), 0);
  v_entry jsonb := jsonb_build_object('seq', v_after + 1, 'state', p_state, 'uber_trip_uuid', p_uuid);
BEGIN
  IF p_state = 'exported' THEN
    v_entry := v_entry || jsonb_build_object('exported_at', '2026-12-20T10:00:00Z', 'trip', jsonb_build_object(
      'uber_trip_uuid', p_uuid, 'uber_driver_uuid', '99999999-9999-4999-8999-999999999901',
      'uber_vehicle_uuid', '99999999-9999-4999-8999-999999999902',
      'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123',
      'service_type', 'UberX', 'pickup_address', 'Musterstr. 1, Musterstadt',
      'dropoff_address', 'Beispielweg 2, Musterstadt', 'product_type', 'UberX', 'payment_method', 'cash',
      'ordered_at', '2026-10-20 10:00:00', 'arrived_at', '2026-10-20 10:20:00',
      'dispatched_at', '2026-10-20 10:01:00', 'started_at', '2026-10-20 10:25:00',
      'distance_km', 7.5, 'status', 'completed',
      'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
      'fare_cents', 1850, 'rider_total_cents', 2000));
  END IF;
  RETURN format('SELECT public.partner_trip_exports_apply(%L, %L, %s, %L)::text',
    co, 'c0000000-0000-4000-8000-00000000000e', v_after, jsonb_build_array(v_entry));
END $$;

-- A trip written and committed, with a note that is not linked to it yet. Both
-- go through the second connection: the caller's statement is one transaction,
-- and a row it inserted itself would be invisible to the linking session.
CREATE FUNCTION _ptx.arrange(p_uuid uuid, p_note uuid) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_answer text;
BEGIN
  PERFORM _ptx.open('arrange', 'service_role');
  SELECT r INTO v_answer FROM dblink('arrange', _ptx.page(p_uuid, 'exported')) AS t(r text);
  PERFORM dblink_exec('arrange', 'COMMIT');
  PERFORM dblink_disconnect('arrange');
  IF NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips WHERE uber_trip_uuid = p_uuid) THEN
    RAISE EXCEPTION 'partner-trip-exports two sessions: no trip was written, the apply answered %', v_answer;
  END IF;
  PERFORM _ptx.open('arrange', NULL);
  PERFORM dblink_exec('arrange', format(
    'INSERT INTO public.driver_notes (id, created_by, driver_id, note_text, company_id) VALUES (%L, %L, %L, %L, %L)',
    p_note, 'a0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-0000000000f1', 'PTX',
    'c0000000-0000-4000-8000-0000000000f1'));
  PERFORM dblink_exec('arrange', 'COMMIT');
  PERFORM dblink_disconnect('arrange');
END $$;

CREATE FUNCTION _ptx.link_sql(p_uuid uuid, p_note uuid) RETURNS text
LANGUAGE sql AS $$
  SELECT format('INSERT INTO public.driver_note_trips (company_id, note_id, trip_id, created_by) VALUES (%L, %L, %L, %L)',
    'c0000000-0000-4000-8000-0000000000f1', p_note,
    (SELECT id FROM public.fahrtenbuch_trips WHERE uber_trip_uuid = p_uuid), 'a0000000-0000-4000-8000-000000000001')
$$;

-- The link is inserted first and not committed; the withdrawal arrives.
CREATE FUNCTION _ptx.link_first(p_uuid uuid, p_note uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE v_pid int; v_waited boolean; v_answer text;
BEGIN
  PERFORM _ptx.arrange(p_uuid, p_note);
  PERFORM _ptx.open('linker', NULL);
  PERFORM dblink_exec('linker', _ptx.link_sql(p_uuid, p_note));
  v_pid := _ptx.open('withdrawer', 'service_role');
  PERFORM dblink_send_query('withdrawer', _ptx.page(p_uuid, 'withdrawn'));
  v_waited := _ptx.waits(v_pid);
  PERFORM dblink_exec('linker', 'COMMIT');
  v_answer := _ptx.result('withdrawer');
  PERFORM dblink_exec('withdrawer', 'COMMIT', false);
  PERFORM dblink_disconnect('withdrawer');
  PERFORM dblink_disconnect('linker');
  RAISE NOTICE 'link first: waited %, answer %', v_waited, v_answer;
  RETURN v_waited
    AND EXISTS (SELECT 1 FROM partner_trip_exports WHERE uber_trip_uuid = p_uuid AND outcome = 'kept_linked')
    AND EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = p_uuid);
END $$;

-- The withdrawal deletes first and has not committed; the link arrives.
CREATE FUNCTION _ptx.withdrawal_first(p_uuid uuid, p_note uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE v_pid int; v_waited boolean; v_answer text; v_link text;
BEGIN
  PERFORM _ptx.arrange(p_uuid, p_note);
  v_link := _ptx.link_sql(p_uuid, p_note);
  PERFORM _ptx.open('withdrawer', 'service_role');
  PERFORM * FROM dblink('withdrawer', _ptx.page(p_uuid, 'withdrawn')) AS t(r text);
  v_pid := _ptx.open('linker', NULL);
  PERFORM dblink_send_query('linker', v_link);
  v_waited := _ptx.waits(v_pid);
  PERFORM dblink_exec('withdrawer', 'COMMIT');
  v_answer := _ptx.result('linker');
  PERFORM dblink_exec('linker', 'ROLLBACK', false);
  PERFORM dblink_disconnect('withdrawer');
  PERFORM dblink_disconnect('linker');
  RAISE NOTICE 'withdrawal first: waited %, link answered %', v_waited, v_answer;
  RETURN v_waited AND v_answer LIKE 'ERROR%'
    AND EXISTS (SELECT 1 FROM partner_trip_exports WHERE uber_trip_uuid = p_uuid AND outcome = 'removed')
    AND NOT EXISTS (SELECT 1 FROM fahrtenbuch_trips WHERE uber_trip_uuid = p_uuid);
END $$;

SELECT _ptx.ok('a link made first keeps the trip',
  _ptx.link_first('22222222-2222-4222-8222-000000000001', '33333333-3333-4333-8333-000000000001'));
SELECT _ptx.ok('a withdrawal made first refuses the link',
  _ptx.withdrawal_first('22222222-2222-4222-8222-000000000002', '33333333-3333-4333-8333-000000000002'));

-- ─── mutation control: without FOR UPDATE ────────────────────────────────────

CREATE TABLE _ptx.original AS
  SELECT pg_get_functiondef('app_private.partner_trip_export_withdraw(uuid, uuid, boolean, uuid)'::regprocedure) AS def;

DO $$
DECLARE v_def text := (SELECT def FROM _ptx.original);
BEGIN
  IF position('FOR UPDATE;' IN v_def) = 0 THEN
    RAISE EXCEPTION 'the text to remove is not in the withdrawal';
  END IF;
  EXECUTE replace(v_def, 'FOR UPDATE;', ';');
END $$;

SELECT _ptx.ok('control FOR UPDATE: without it the first order fails',
  _ptx.link_first('22222222-2222-4222-8222-000000000003', '33333333-3333-4333-8333-000000000003') IS FALSE);

DO $$ BEGIN EXECUTE (SELECT def FROM _ptx.original); END $$;

-- ─── clean up, then the verdict ──────────────────────────────────────────────

DELETE FROM companies WHERE id = 'c0000000-0000-4000-8000-0000000000f1';
SELECT ord, what, ok, note FROM _ptx.results ORDER BY ord;

DO $$
DECLARE v_bad text;
BEGIN
  SELECT string_agg(what, '; ') INTO v_bad FROM _ptx.results WHERE NOT ok;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'partner-trip-exports two sessions: failed: %', v_bad;
  END IF;
END $$;

DROP SCHEMA _ptx CASCADE;
RESET search_path;
