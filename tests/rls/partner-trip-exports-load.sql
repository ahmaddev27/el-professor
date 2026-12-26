/*
  The trip exports job under load (20261225110000).

  One rule per probe function, each run once as written and once with the rule
  removed, inside a subtransaction that is thrown away: a control that still
  answers true fails the file. now() is constant inside this transaction, so
  next_try_at, running_until, last_started_at and waiter_until are moved back by
  hand where a probe needs time to pass. Timings are printed and never asserted.

  Invented data only.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE TEMP TABLE _ptl_results (ord serial, what text, ok boolean, note text);

CREATE OR REPLACE FUNCTION _ptl_ok(p_what text, p_ok boolean, p_note text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO _ptl_results (what, ok, note) VALUES (p_what, p_ok IS TRUE, p_note);
END $$;

CREATE OR REPLACE FUNCTION _ptl_co(p text DEFAULT 'a') RETURNS uuid
LANGUAGE sql AS $$ SELECT ('c0000000-0000-4000-8000-00000000000' || p)::uuid $$;

CREATE OR REPLACE FUNCTION _ptl_ledger() RETURNS uuid
LANGUAGE sql AS $$ SELECT 'c0000000-0000-4000-8000-0000000000e1'::uuid $$;

-- What a statement does as a role: 'ok', or the SQLSTATE it raised.
CREATE OR REPLACE FUNCTION _ptl_as(p_role text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v_out text := 'ok';
BEGIN
  DISCARD PLANS;
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  BEGIN
    EXECUTE format('SET LOCAL ROLE %I', p_role);
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    v_out := SQLSTATE;
  END;
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.role', '', true);
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION _ptl_trip(p_uuid uuid, p_day date, p_minute int DEFAULT 1) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'uber_trip_uuid', p_uuid, 'uber_driver_uuid', '99999999-9999-4999-8999-999999999901',
    'uber_vehicle_uuid', '99999999-9999-4999-8999-999999999902',
    'driver_first_name', 'Max', 'driver_last_name', 'Muster', 'plate', 'XX-AB 123',
    'service_type', 'UberX', 'pickup_address', 'Musterstr. 1, Musterstadt',
    'dropoff_address', 'Beispielweg 2, Musterstadt', 'product_type', 'UberX', 'payment_method', 'cash',
    'ordered_at', p_day || ' 10:00:00',
    'arrived_at', p_day || ' 10:' || lpad((p_minute + 19)::text, 2, '0') || ':00',
    'dispatched_at', p_day || ' 10:' || lpad(p_minute::text, 2, '0') || ':00',
    'started_at', p_day || ' 10:' || lpad((p_minute + 24)::text, 2, '0') || ':00',
    'distance_km', 7.5, 'status', 'completed',
    'vehicle_position_at_dispatch', jsonb_build_object('lat', 51.5, 'lon', 7.1),
    'fare_cents', 1850, 'rider_total_cents', 2000)
$$;

CREATE OR REPLACE FUNCTION _ptl_exported(p_uuid uuid, p_day date, p_minute int DEFAULT 1) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('state', 'exported', 'uber_trip_uuid', p_uuid,
    'exported_at', '2026-12-20T10:00:00Z', 'trip', _ptl_trip(p_uuid, p_day, p_minute))
$$;

CREATE OR REPLACE FUNCTION _ptl_after() RETURNS bigint
LANGUAGE sql AS $$
  SELECT coalesce((SELECT last_seq FROM partner_trip_export_cursors WHERE company_id = _ptl_co()), 0)
$$;

-- One apply as the service role, the way the edge job makes it.
CREATE OR REPLACE FUNCTION _ptl_call(p_after bigint, p_entries jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_out jsonb;
BEGIN
  DISCARD PLANS;
  SET LOCAL ROLE service_role;
  v_out := public.partner_trip_exports_apply(_ptl_co(), _ptl_ledger(), p_after, p_entries);
  RESET ROLE;
  RETURN v_out;
END $$;

-- The next page after the stored cursor, numbered here.
CREATE OR REPLACE FUNCTION _ptl_send(VARIADIC p_entries jsonb[]) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_after bigint := _ptl_after(); v_page jsonb;
BEGIN
  SELECT jsonb_agg(e || jsonb_build_object('seq', v_after + n) ORDER BY n) INTO v_page
    FROM unnest(p_entries) WITH ORDINALITY AS x(e, n);
  RETURN _ptl_call(v_after, v_page);
END $$;

CREATE OR REPLACE FUNCTION _ptl_idle() RETURNS jsonb
LANGUAGE sql AS $$ SELECT _ptl_call(_ptl_after(), '[]'::jsonb) $$;

CREATE OR REPLACE FUNCTION _ptl_reads() RETURNS bigint
LANGUAGE sql AS $$
  SELECT coalesce((SELECT seq_tup_read + idx_tup_fetch FROM pg_stat_xact_user_tables
                    WHERE relid = 'public.partner_trip_exports'::regclass), 0)
$$;

CREATE OR REPLACE FUNCTION _ptl_state(p_uuid uuid) RETURNS partner_trip_exports
LANGUAGE sql AS $$
  SELECT r FROM partner_trip_exports r WHERE r.company_id = _ptl_co() AND r.uber_trip_uuid = p_uuid
$$;

CREATE OR REPLACE FUNCTION _ptl_trips(p_uuid uuid) RETURNS int
LANGUAGE sql AS $$
  SELECT count(*)::int FROM fahrtenbuch_trips WHERE company_id = _ptl_co() AND uber_trip_uuid = p_uuid
$$;

-- A write that fails on one day, the way the existing kit makes a day fail.
CREATE OR REPLACE FUNCTION _ptl_raise_probe() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.trip_date = DATE '2026-11-03' THEN RAISE EXCEPTION 'probe'; END IF;
  RETURN NEW;
END $$;

-- ─── fixtures ────────────────────────────────────────────────────────────────

INSERT INTO drivers (id, company_id, name) VALUES
  ('d0000000-0000-4000-8000-0000000000e1', _ptl_co(), 'Max Muster');
INSERT INTO cars (id, company_id, kennzeichen, created_by) VALUES
  ('e0000000-0000-4000-8000-0000000000e1', _ptl_co(), 'XX-AB 123', 'a0000000-0000-4000-8000-000000000001');
INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token)
VALUES (_ptl_co(), 'reidey', md5('ptl-a') || md5('ptl'), 'v1.ptl.a');

-- The cursor and the ledger exist before the rows do: a new ledger resets every seq.
SELECT _ptl_ok('the cursor is made', (_ptl_idle() ->> 'ok')::boolean);

-- ─── 1. An idle run reads nothing ────────────────────────────────────────────

INSERT INTO partner_trip_exports (company_id, uber_trip_uuid, seq, state, outcome, trip_day, processed_at)
SELECT _ptl_co(), gen_random_uuid(), i, 'exported', 'written', DATE '2026-01-01' + (i % 300), now() - interval '2 days'
  FROM generate_series(1, 18000) AS g(i);
INSERT INTO partner_trip_exports (company_id, uber_trip_uuid, seq, state, outcome, trip_day, processed_at)
SELECT _ptl_co(), gen_random_uuid(), 18000 + i, 'withdrawn', 'removed', DATE '2026-01-01' + (i % 300), now() - interval '2 days'
  FROM generate_series(1, 2000) AS g(i);
ANALYZE partner_trip_exports;

CREATE OR REPLACE FUNCTION _ptl_idle_reads() RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE v_before bigint; v_t timestamptz; r jsonb;
BEGIN
  v_before := _ptl_reads();
  v_t := clock_timestamp();
  r := _ptl_idle();
  RAISE NOTICE 'ptl: idle apply over 20000 rows took % ms, read % rows', round(extract(epoch FROM clock_timestamp() - v_t) * 1000), _ptl_reads() - v_before;
  IF NOT (r ->> 'ok')::boolean THEN RAISE EXCEPTION 'ptl idle apply refused %', r; END IF;
  RETURN _ptl_reads() - v_before;
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_idle() RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  RETURN _ptl_idle_reads() < 1000;
END $$;

-- ─── 2. A failed day waits, is counted and stops ─────────────────────────────

CREATE OR REPLACE FUNCTION _ptl_fail_once(p_uuid uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  CREATE TRIGGER _ptl_raise BEFORE INSERT ON fahrtenbuch_trips FOR EACH ROW EXECUTE FUNCTION _ptl_raise_probe();
  PERFORM _ptl_send(_ptl_exported(p_uuid, DATE '2026-11-03'));
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_notdue() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_ok boolean;
BEGIN
  PERFORM _ptl_fail_once(u);
  v_ok := (_ptl_state(u)).attempts = 1 AND (_ptl_state(u)).next_try_at > clock_timestamp();
  PERFORM _ptl_idle();
  v_ok := v_ok AND (_ptl_state(u)).attempts = 1 AND (_ptl_state(u)).outcome = 'failed';
  UPDATE partner_trip_exports SET next_try_at = now() - interval '1 second' WHERE uber_trip_uuid = u;
  PERFORM _ptl_idle();
  v_ok := v_ok AND (_ptl_state(u)).attempts = 2 AND (_ptl_state(u)).next_try_at > clock_timestamp();
  DROP TRIGGER _ptl_raise ON fahrtenbuch_trips;
  RETURN v_ok;
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_exhaust() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_ok boolean; i int;
BEGIN
  PERFORM _ptl_fail_once(u);
  FOR i IN 2..24 LOOP
    UPDATE partner_trip_exports SET next_try_at = now() - interval '1 second' WHERE uber_trip_uuid = u;
    PERFORM _ptl_idle();
  END LOOP;
  v_ok := (_ptl_state(u)).outcome = 'retries_exhausted' AND (_ptl_state(u)).attempts = 24
          AND (_ptl_state(u)).next_try_at IS NULL AND (_ptl_state(u)).processed_at IS NOT NULL;
  DROP TRIGGER _ptl_raise ON fahrtenbuch_trips;
  PERFORM _ptl_idle();
  RETURN v_ok AND (_ptl_state(u)).outcome = 'retries_exhausted' AND _ptl_trips(u) = 0;
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_renewed() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_ok boolean;
BEGIN
  PERFORM _ptl_fail_once(u);
  UPDATE partner_trip_exports SET next_try_at = now() - interval '1 second' WHERE uber_trip_uuid = u;
  PERFORM _ptl_idle();
  v_ok := (_ptl_state(u)).attempts = 2;
  -- The feed exports the trip again: its count starts over, and the day is tried at once.
  PERFORM _ptl_send(_ptl_exported(u, DATE '2026-11-03'));
  v_ok := v_ok AND (_ptl_state(u)).attempts = 1;
  DROP TRIGGER _ptl_raise ON fahrtenbuch_trips;
  RETURN v_ok;
END $$;

-- ─── 3. A page of 200 ────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _ptl_p_page() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE v_page jsonb; v_after bigint := _ptl_after(); v_t timestamptz; r jsonb; v_n int;
BEGIN
  SELECT jsonb_agg(_ptl_exported(gen_random_uuid(), DATE '2026-11-10' + (i / 10), 1 + (i % 10))
                   || jsonb_build_object('seq', v_after + i) ORDER BY i)
    INTO v_page FROM generate_series(1, 200) AS g(i);
  v_t := clock_timestamp();
  r := _ptl_call(v_after, v_page);
  RAISE NOTICE 'ptl: a page of 200 entries over 20000 rows took % ms', round(extract(epoch FROM clock_timestamp() - v_t) * 1000);
  SELECT count(*) INTO v_n FROM partner_trip_exports
   WHERE company_id = _ptl_co() AND outcome = 'written' AND trip_day >= DATE '2026-11-10';
  RETURN (r ->> 'ok')::boolean AND r -> 'outcomes' ->> 'written' = '200' AND v_n = 200;
END $$;

-- ─── 4. One fetch per company ────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _ptl_claim(p_ring boolean, p_waiter uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE v_out jsonb;
BEGIN
  DISCARD PLANS;
  SET LOCAL ROLE service_role;
  v_out := public.partner_trip_exports_fetch_claim(_ptl_co(), p_ring, p_waiter);
  RESET ROLE;
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION _ptl_release(p_token uuid) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE v_out boolean;
BEGIN
  DISCARD PLANS;
  SET LOCAL ROLE service_role;
  v_out := public.partner_trip_exports_fetch_release(_ptl_co(), p_token);
  RESET ROLE;
  RETURN v_out;
END $$;

-- The window of 10 seconds and the lease are moved back by hand.
CREATE OR REPLACE FUNCTION _ptl_age(p_start boolean, p_lease boolean, p_waiter boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE app_private.partner_trip_export_fetches
     SET last_started_at = CASE WHEN p_start THEN last_started_at - interval '1 minute' ELSE last_started_at END,
         running_until   = CASE WHEN p_lease THEN running_until - interval '5 minutes' ELSE running_until END,
         waiter_until    = CASE WHEN p_waiter THEN waiter_until - interval '5 minutes' ELSE waiter_until END
   WHERE company_id = _ptl_co();
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_busy() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; b jsonb;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(false);
  b := _ptl_claim(false);
  RETURN a ->> 'state' = 'claimed' AND a ->> 'token' IS NOT NULL AND b ->> 'state' = 'busy';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_recent() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; b jsonb; c jsonb;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(false);
  PERFORM _ptl_release((a ->> 'token')::uuid);
  b := _ptl_claim(false);
  PERFORM _ptl_age(true, false, false);
  c := _ptl_claim(false);
  RETURN b ->> 'state' = 'recent' AND c ->> 'state' = 'claimed';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_release() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; v_wrong boolean; v_right boolean; v_again boolean;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(false);
  v_wrong := _ptl_release(gen_random_uuid());
  v_right := _ptl_release((a ->> 'token')::uuid);
  v_again := _ptl_release((a ->> 'token')::uuid);
  RETURN v_wrong IS FALSE AND v_right IS TRUE AND v_again IS FALSE;
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_ring() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; w jsonb; c jsonb; p jsonb; v_ok boolean;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  -- A free company with an open window: the ring fetches at once.
  a := _ptl_claim(true);
  v_ok := a ->> 'state' = 'claimed';
  -- A ring while that fetch runs waits; a second ring stands behind the first.
  w := _ptl_claim(true);
  c := _ptl_claim(true);
  v_ok := v_ok AND w ->> 'state' = 'wait' AND w ->> 'waiter_token' IS NOT NULL
          AND (w ->> 'retry_after_ms')::int >= 200 AND c ->> 'state' = 'coalesced';
  -- The waiter is told to wait while the lease is live.
  p := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  v_ok := v_ok AND p ->> 'state' = 'wait';
  RETURN v_ok;
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_waiter() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; w jsonb; p jsonb; q jsonb; v_ok boolean;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(true);
  w := _ptl_claim(true);
  PERFORM _ptl_release((a ->> 'token')::uuid);
  PERFORM _ptl_age(true, false, false);
  p := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  v_ok := p ->> 'state' = 'claimed';
  -- The fetch that took the waiter's turn covered every ring so far.
  q := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  RETURN v_ok AND q ->> 'state' = 'covered';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_superseded() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; w jsonb; p jsonb;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(true);
  w := _ptl_claim(true);
  p := _ptl_claim(true, gen_random_uuid());
  RETURN p ->> 'state' = 'superseded';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_expired() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; w jsonb; p jsonb;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(true);
  w := _ptl_claim(true);
  PERFORM _ptl_age(false, false, true);
  p := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  RETURN p ->> 'state' = 'expired';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_candidate() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; v_ok boolean;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  INSERT INTO uber_pull_schedules (company_id, enabled) VALUES (_ptl_co(), false)
  ON CONFLICT (company_id) DO UPDATE SET enabled = false;
  a := _ptl_claim(false);
  v_ok := a ->> 'state' = 'not_candidate' AND NOT EXISTS (SELECT 1 FROM app_private.partner_trip_export_fetches);
  DELETE FROM uber_pull_schedules WHERE company_id = _ptl_co();
  RETURN v_ok AND _ptl_claim(false) ->> 'state' = 'claimed';
END $$;


-- Every wait answer must reach the waiter before it ends: now + retry < waiter_until.
CREATE OR REPLACE FUNCTION _ptl_bounded(p_answer jsonb) RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  RETURN p_answer ->> 'state' = 'wait'
     AND (p_answer ->> 'retry_after_ms')::int >= 1
     AND clock_timestamp() + ((p_answer ->> 'retry_after_ms')::int * interval '1 millisecond') < (
           SELECT waiter_until FROM app_private.partner_trip_export_fetches WHERE company_id = _ptl_co());
END $$;

-- The sequence of the addendum, and every wait answer bounded: a fetch runs with a lease of
-- a minute and the window of 10 seconds; the waiter is told the window, never the lease.
CREATE OR REPLACE FUNCTION _ptl_p_retry() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE a jsonb; w jsonb; p jsonb; q jsonb; r jsonb; v_ok boolean;
BEGIN
  DELETE FROM app_private.partner_trip_export_fetches;
  a := _ptl_claim(true);
  w := _ptl_claim(true);
  v_ok := a ->> 'state' = 'claimed' AND _ptl_bounded(w) AND (w ->> 'retry_after_ms')::int BETWEEN 1000 AND 10000;
  -- The window is open and the fetch still runs: one second, not the rest of the lease.
  PERFORM _ptl_age(true, false, false);
  p := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  v_ok := v_ok AND _ptl_bounded(p) AND (p ->> 'retry_after_ms')::int = 1000;
  -- A waiter close to its end is never sent past it, whatever the window says.
  UPDATE app_private.partner_trip_export_fetches
     SET last_started_at = clock_timestamp(), waiter_until = clock_timestamp() + interval '10 seconds'
   WHERE company_id = _ptl_co();
  q := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  v_ok := v_ok AND _ptl_bounded(q) AND (q ->> 'retry_after_ms')::int < 10000;
  -- The fetch ends; the waiter asks while the window is still shut, and is told when it opens.
  PERFORM _ptl_release((a ->> 'token')::uuid);
  UPDATE app_private.partner_trip_export_fetches SET waiter_until = clock_timestamp() + interval '35 seconds'
   WHERE company_id = _ptl_co();
  r := _ptl_claim(true, (w ->> 'waiter_token')::uuid);
  v_ok := v_ok AND _ptl_bounded(r) AND (r ->> 'retry_after_ms')::int > 1000;
  -- The window opens: claimed.
  PERFORM _ptl_age(true, false, false);
  RETURN v_ok AND _ptl_claim(true, (w ->> 'waiter_token')::uuid) ->> 'state' = 'claimed';
END $$;

-- A failed day is tried again after 55 minutes, a little under the hourly tick.
CREATE OR REPLACE FUNCTION _ptl_p_delay() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE u constant uuid := gen_random_uuid(); v_ok boolean; v_at timestamptz;
BEGIN
  PERFORM _ptl_fail_once(u);
  v_at := (_ptl_state(u)).next_try_at;
  v_ok := v_at > clock_timestamp() + interval '54 minutes' AND v_at <= clock_timestamp() + interval '55 minutes';
  DROP TRIGGER _ptl_raise ON fahrtenbuch_trips;
  RETURN v_ok;
END $$;

-- The doorbell counts each kind on its own: a full budget of one leaves the other open.
CREATE OR REPLACE FUNCTION _ptl_ring_as(p_kind text) RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  RETURN public.partner_doorbell_resolve('reidey', 'fleet-muster', p_kind) ->> 'reason';
END $$;

CREATE OR REPLACE FUNCTION _ptl_p_kinds() RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  -- 120 trip rings in the hour (28 seconds apart, none in the last minute).
  DELETE FROM app_private.partner_doorbell_events;
  INSERT INTO app_private.partner_doorbell_events (partner, external_company_id, kind, rung_at)
  SELECT 'reidey', 'fleet-muster', 'trip_exports', now() - interval '70 seconds' - (g * 28 || ' seconds')::interval
    FROM generate_series(0, 119) g;
  v_ok := _ptl_ring_as('trip_exports') = 'rate_limited'
      AND _ptl_ring_as('submission') = 'not_connected'
      AND public.partner_doorbell_resolve('reidey', 'fleet-muster') ->> 'reason' = 'not_connected';
  -- 120 submission rings: the trip ring is still accepted.
  DELETE FROM app_private.partner_doorbell_events;
  INSERT INTO app_private.partner_doorbell_events (partner, external_company_id, kind, rung_at)
  SELECT 'reidey', 'fleet-muster', 'submission', now() - interval '70 seconds' - (g * 28 || ' seconds')::interval
    FROM generate_series(0, 119) g;
  v_ok := v_ok AND _ptl_ring_as('submission') = 'rate_limited' AND _ptl_ring_as('trip_exports') = 'not_connected';
  -- The overall count: 240 trip rings of invented fleets in the last minute.
  DELETE FROM app_private.partner_doorbell_events;
  INSERT INTO app_private.partner_doorbell_events (partner, external_company_id, kind, rung_at)
  SELECT 'reidey', 'invented-' || g, 'trip_exports', now() FROM generate_series(1, 240) g;
  v_ok := v_ok AND _ptl_ring_as('trip_exports') = 'rate_limited' AND _ptl_ring_as('submission') = 'not_connected';
  DELETE FROM app_private.partner_doorbell_events;
  RETURN v_ok;
END $$;

-- ─── probes as written ───────────────────────────────────────────────────────

DO $$
DECLARE v_claim text; v_release text;
BEGIN
  PERFORM _ptl_ok('rule idle: a run with nothing to do reads next to nothing of 20000 rows', _ptl_p_idle());
  PERFORM _ptl_ok('rule page: a page of 200 entries is written', _ptl_p_page());
  PERFORM _ptl_ok('rule not due: a failed day waits for its delay', _ptl_p_notdue());
  PERFORM _ptl_ok('rule limit: the 24th failure ends in retries_exhausted and stops', _ptl_p_exhaust());
  PERFORM _ptl_ok('rule renewed: a new export of a trip starts its count again', _ptl_p_renewed());
  PERFORM _ptl_ok('rule busy: a second cron claim finds the lease', _ptl_p_busy());
  PERFORM _ptl_ok('rule recent: the cron skips a company fetched under 10 seconds ago', _ptl_p_recent());
  PERFORM _ptl_ok('rule release: only the holder''s token releases', _ptl_p_release());
  PERFORM _ptl_ok('rule ring: claimed, then wait, then coalesced', _ptl_p_ring());
  PERFORM _ptl_ok('rule waiter: a waiter claims when free and is covered afterwards', _ptl_p_waiter());
  PERFORM _ptl_ok('rule superseded: a stranger''s token is superseded', _ptl_p_superseded());
  PERFORM _ptl_ok('rule expired: a waiter past its time is expired', _ptl_p_expired());
  PERFORM _ptl_ok('rule candidate: a paused company is not claimed', _ptl_p_candidate());
  PERFORM _ptl_ok('rule retry: every wait answer ends before its waiter, and the sequence claims when the window opens', _ptl_p_retry());
  PERFORM _ptl_ok('rule delay: a failed day is due again in 55 minutes', _ptl_p_delay());
  PERFORM _ptl_ok('rule kinds: trip rings and submission rings are counted apart', _ptl_p_kinds());
  PERFORM _ptl_ok('the resolver rejects a kind outside the closed list', _ptl_as('service_role',
    'SELECT public.partner_doorbell_resolve(''reidey'', ''fleet-muster'', ''other'')') = '22023');
  PERFORM _ptl_ok('the two-argument resolver is gone', to_regprocedure('public.partner_doorbell_resolve(text, text)') IS NULL);

  v_claim := format('SELECT public.partner_trip_exports_fetch_claim(%L, false)', _ptl_co());
  v_release := format('SELECT public.partner_trip_exports_fetch_release(%L, %L)', _ptl_co(), gen_random_uuid());
  PERFORM _ptl_ok('anon may not claim', _ptl_as('anon', v_claim) = '42501');
  PERFORM _ptl_ok('authenticated may not claim', _ptl_as('authenticated', v_claim) = '42501');
  PERFORM _ptl_ok('anon may not release', _ptl_as('anon', v_release) = '42501');
  PERFORM _ptl_ok('authenticated may not release', _ptl_as('authenticated', v_release) = '42501');
  PERFORM _ptl_ok('the lease table is closed to authenticated', _ptl_as('authenticated',
    'SELECT count(*) FROM app_private.partner_trip_export_fetches') = '42501');
  PERFORM _ptl_ok('a broken claim contract is 22023', _ptl_as('service_role',
    'SELECT public.partner_trip_exports_fetch_claim(NULL, false)') = '22023');
END $$;

-- ─── mutation controls ───────────────────────────────────────────────────────
/*
  Each removes one rule (from a function body, or an index), runs the rule's
  probe and throws everything away. It passes only when the probe answers false.
*/
CREATE OR REPLACE FUNCTION _ptl_control(p_what text, p_fns text[], p_old text, p_new text, p_probe text,
  p_ddl text DEFAULT NULL, p_probe_sql text DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_fn text; v_def text; v_held boolean; v_note text;
BEGIN
  BEGIN
    IF p_ddl IS NOT NULL THEN EXECUTE p_ddl; END IF;
    FOREACH v_fn IN ARRAY coalesce(p_fns, ARRAY[]::text[]) LOOP
      v_def := pg_get_functiondef(v_fn::regprocedure);
      IF position(p_old IN v_def) = 0 THEN
        RAISE EXCEPTION 'ptl_stale';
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
    RAISE EXCEPTION 'ptl_rollback';
  EXCEPTION WHEN raise_exception THEN
    RESET ROLE;
    IF SQLERRM = 'ptl_stale' THEN
      v_held := true;
      v_note := 'the text to remove is not in ' || coalesce(v_fn, 'the function');
    END IF;
  END;
  PERFORM _ptl_ok('control ' || p_what, v_held IS FALSE AND v_note = 'probe answered false', v_note);
END $$;

SELECT _ptl_control('the three indexes bound an idle run', NULL, NULL, NULL, '_ptl_p_idle',
  'DROP INDEX public.partner_trip_exports_pending_idx; DROP INDEX public.partner_trip_exports_withdraw_pending_idx; DROP INDEX public.partner_trip_exports_processed_idx');
SELECT _ptl_control('a failed day not yet due is left alone', ARRAY[
    'public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)',
    'app_private.partner_trip_export_write_day(uuid, date)'],
  'AND (r.next_try_at IS NULL OR r.next_try_at <= now())', '', '_ptl_p_notdue');
SELECT _ptl_control('the retry limit', ARRAY['app_private.partner_trip_export_write_day(uuid, date)'],
  'AND r.attempts + 1 >= app_private.partner_trip_export_retry_limit()', 'AND false', '_ptl_p_exhaust');
SELECT _ptl_control('a new export resets the count', ARRAY['app_private.partner_trip_export_record(uuid, jsonb)'],
  'attempts = CASE WHEN excluded.state = ''exported'' THEN 0 ELSE r.attempts END,', 'attempts = r.attempts,', '_ptl_p_renewed');
SELECT _ptl_control('a live lease is busy', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'IF v_live THEN RETURN jsonb_build_object(''state'', ''busy''); END IF;', 'IF false THEN RETURN jsonb_build_object(''state'', ''busy''); END IF;', '_ptl_p_busy');
SELECT _ptl_control('the window of 10 seconds', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'IF NOT v_open THEN RETURN jsonb_build_object(''state'', ''recent''); END IF;', 'IF false THEN RETURN jsonb_build_object(''state'', ''recent''); END IF;', '_ptl_p_recent');
SELECT _ptl_control('release by token', ARRAY['public.partner_trip_exports_fetch_release(uuid, uuid)'],
  'AND fetch_token = p_token;', ';', '_ptl_p_release');
SELECT _ptl_control('a second ring coalesces', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'ELSIF v_row.waiter_token IS NOT NULL AND v_row.waiter_until IS NOT NULL AND v_row.waiter_until > v_now THEN', 'ELSIF false THEN', '_ptl_p_ring');
SELECT _ptl_control('a waiter is covered by a later fetch', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'IF v_row.covered >= v_row.rings THEN', 'IF false THEN', '_ptl_p_waiter');
SELECT _ptl_control('a stranger''s token is superseded', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'ELSIF v_row.waiter_token IS DISTINCT FROM p_waiter_token THEN', 'ELSIF false THEN', '_ptl_p_superseded');
SELECT _ptl_control('a waiter expires', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'ELSIF v_row.waiter_until IS NULL OR v_row.waiter_until <= v_now THEN', 'ELSIF false THEN', '_ptl_p_expired');
SELECT _ptl_control('only a candidate is claimed', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'IF app_private.uber_history_eligible(p_company_id) IS NOT TRUE THEN', 'IF false THEN', '_ptl_p_candidate');
SELECT _ptl_control('the retry is not the lease', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'v_ms := 1000;', 'v_ms := ceil(extract(epoch FROM v_row.running_until - v_now) * 1000)::integer;', '_ptl_p_retry');
SELECT _ptl_control('a retry never passes its waiter', ARRAY['public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'],
  'v_ms := greatest(1, least(greatest(200, v_ms), v_cap));', 'v_ms := greatest(200, v_ms);', '_ptl_p_retry');
SELECT _ptl_control('the retry delay is 55 minutes', ARRAY['app_private.partner_trip_export_retry_delay()'],
  'interval ''55 minutes''', 'interval ''1 hour''', '_ptl_p_delay');
SELECT _ptl_control('the trip ring has its own count', ARRAY['public.partner_doorbell_resolve(text, text, text)'],
  'kind = p_kind', 'true', '_ptl_p_kinds');

-- ─── verdict ─────────────────────────────────────────────────────────────────

SELECT ord, what, ok, note FROM _ptl_results ORDER BY ord;

DO $$
DECLARE v_bad text; v_n int;
BEGIN
  SELECT string_agg(what || coalesce(' [' || note || ']', ''), E'\n') INTO v_bad FROM _ptl_results WHERE NOT ok;
  SELECT count(*) INTO v_n FROM _ptl_results;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION E'partner-trip-exports-load: failed probes:\n%', v_bad;
  END IF;
  RAISE NOTICE 'partner-trip-exports-load: % probes held', v_n;
END $$;

ROLLBACK;
