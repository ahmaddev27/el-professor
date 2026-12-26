/*
  The trip exports job under load (owner, 25.12.2026): what the first release
  of 20261225100000 does when a company has tens of thousands of rows, and a
  door for the doorbell that fetches one company at once.

  Never edited: 20261225100000. This file redefines four of its functions from
  their bodies, changing only what is named here.

  What changes:
    1. Three partial indexes, so a run that has nothing to do reads nothing:
       the rows waiting to be written, the withdrawals waiting to be handled,
       and the rows handled in a time range.
    2. A failed day is tried again 55 minutes later (the hourly cron runs at a
       fixed minute, so a full hour would miss its next tick) and at most 24
       times: columns
       attempts and next_try_at, a tenth outcome retries_exhausted. A new
       export of a trip starts its count again.
    3. The cursor says when its last error happened (last_error_at), so the
       job can read the least recently served company first and leave a company
       that failed a minute ago alone.
    4. One fetch per company at a time: app_private.partner_trip_export_fetches
       and the two doors public.partner_trip_exports_fetch_claim and
       public.partner_trip_exports_fetch_release, for the cron and the doorbell.
       A waiting ring is told when the window opens (or one second, when it is
       open and a fetch still runs), never later than its own waiter ends.
       The window between two fetches is 10 seconds, so that a worker's last
       ring (taken at an age of 30 seconds) starts its trailing fetch by 40.
    5. The trip ring has its own rate count in the doorbell
       (20261008170000): app_private.partner_doorbell_events gets a column
       kind, and public.partner_doorbell_resolve a third argument p_kind that
       defaults to submission, so the previous release's call by name with two
       arguments keeps working. The counts read their own kind only, so many
       exported days cannot use up the budget a Beleg or a note ring needs.
       The two-argument function is dropped, so PostgREST sees one.

  New objects:
    app_private.partner_trip_export_fetches     the lease of one company
    app_private.partner_trip_export_retry_limit()   24
    app_private.partner_trip_export_retry_delay()   55 minutes
    public.partner_trip_exports_fetch_claim     service_role
    public.partner_trip_exports_fetch_release   service_role
  Redefined: partner_trip_export_record, partner_trip_export_write_day,
  partner_trip_exports_apply, partner_trip_exports_fetch_failed,
  partner_trip_exports_fetch_claim (before release, same file), and
  partner_doorbell_resolve (from 20261008170000, which stays as it is).

  Additive: deploy/SCHEMA_EPOCH stays, and the previous release never reads any
  of it. tests/rls/partner-trip-exports-load.sql is this file's kit.
*/

-- --- 1. Indexes ---------------------------------------------------------------

CREATE INDEX IF NOT EXISTS partner_trip_exports_pending_idx
  ON public.partner_trip_exports (company_id, trip_day)
  WHERE state = 'exported' AND (outcome IS NULL OR outcome = 'failed');
CREATE INDEX IF NOT EXISTS partner_trip_exports_withdraw_pending_idx
  ON public.partner_trip_exports (company_id, seq)
  WHERE state = 'withdrawn' AND processed_at IS NULL;
CREATE INDEX IF NOT EXISTS partner_trip_exports_processed_idx
  ON public.partner_trip_exports (company_id, processed_at);

-- --- 2. Retry -----------------------------------------------------------------

ALTER TABLE public.partner_trip_exports
  ADD COLUMN IF NOT EXISTS attempts    integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_try_at timestamptz;

ALTER TABLE public.partner_trip_exports DROP CONSTRAINT IF EXISTS partner_trip_exports_attempts_check;
ALTER TABLE public.partner_trip_exports
  ADD CONSTRAINT partner_trip_exports_attempts_check CHECK (attempts >= 0);

ALTER TABLE public.partner_trip_exports DROP CONSTRAINT IF EXISTS partner_trip_exports_outcome_check;
ALTER TABLE public.partner_trip_exports
  ADD CONSTRAINT partner_trip_exports_outcome_check CHECK (outcome IS NULL OR outcome IN (
    'written', 'day_uploaded', 'refused_simulated_week', 'not_storable', 'failed',
    'never_written', 'removed', 'kept_linked', 'kept_in_use', 'retries_exhausted'));

CREATE OR REPLACE FUNCTION app_private.partner_trip_export_retry_limit()
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN 24;
END
$fn$;

CREATE OR REPLACE FUNCTION app_private.partner_trip_export_retry_delay()
RETURNS interval
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN interval '55 minutes';
END
$fn$;

-- --- 3. Cursors ---------------------------------------------------------------

ALTER TABLE public.partner_trip_export_cursors ADD COLUMN IF NOT EXISTS last_error_at timestamptz;
UPDATE public.partner_trip_export_cursors SET last_error_at = now()
 WHERE last_error IS NOT NULL AND last_error_at IS NULL;
ALTER TABLE public.partner_trip_export_cursors DROP CONSTRAINT IF EXISTS partner_trip_export_cursors_error_at_check;
ALTER TABLE public.partner_trip_export_cursors
  ADD CONSTRAINT partner_trip_export_cursors_error_at_check
  CHECK ((last_error IS NULL) = (last_error_at IS NULL));

-- --- 4. The four functions, redefined -----------------------------------------

CREATE OR REPLACE FUNCTION app_private.partner_trip_export_record(p_company_id uuid, p_entry jsonb)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_uuid     uuid    := (p_entry ->> 'uber_trip_uuid')::uuid;
  v_exported boolean := (p_entry ->> 'state') = 'exported';
  v_trip     jsonb   := p_entry -> 'trip';
  v_at       timestamptz;
BEGIN
  -- A date that does not exist passes the shape check. It must not fail the page:
  -- without a snapshot the entry ends not_storable.
  BEGIN
    v_at := (p_entry ->> 'exported_at')::timestamptz;
  EXCEPTION WHEN data_exception THEN
    v_trip := NULL;
  END;

  INSERT INTO public.partner_trip_exports AS r
    (company_id, uber_trip_uuid, seq, state, trip_day, exported_at)
  VALUES
    (p_company_id, v_uuid, (p_entry ->> 'seq')::bigint, p_entry ->> 'state',
     app_private.uber_trip_day(v_trip ->> 'dispatched_at', v_trip ->> 'ordered_at'),
     v_at)
  ON CONFLICT ON CONSTRAINT partner_trip_exports_once DO UPDATE
     SET seq = excluded.seq, state = excluded.state,
         outcome = CASE WHEN excluded.state = 'exported' THEN NULL ELSE r.outcome END,
         trip_day = coalesce(excluded.trip_day, r.trip_day),
         exported_at = coalesce(excluded.exported_at, r.exported_at),
         -- A new export starts a fresh retry count.
         attempts = CASE WHEN excluded.state = 'exported' THEN 0 ELSE r.attempts END,
         next_try_at = NULL,
         fetched_at = now(), processed_at = NULL
   WHERE r.seq < excluded.seq;

  IF NOT FOUND OR NOT v_exported THEN RETURN; END IF;
  DELETE FROM app_private.partner_trip_export_snapshots s
   WHERE s.company_id = p_company_id AND s.uber_trip_uuid = v_uuid;
  IF jsonb_typeof(v_trip) = 'object' THEN
    INSERT INTO app_private.partner_trip_export_snapshots (company_id, uber_trip_uuid, trip)
    VALUES (p_company_id, v_uuid, v_trip);
  END IF;
END
$fn$;

CREATE OR REPLACE FUNCTION app_private.partner_trip_export_write_day(p_company_id uuid, p_day date)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_ids     uuid[];
  v_trips   jsonb;
  v_answer  jsonb;
  v_outcome text := 'failed';
  v_before  uuid[];
BEGIN
  SELECT array_agg(r.id), jsonb_agg(s.trip ORDER BY r.seq)
    INTO v_ids, v_trips
    FROM public.partner_trip_exports r
    JOIN app_private.partner_trip_export_snapshots s
      ON s.company_id = r.company_id AND s.uber_trip_uuid = r.uber_trip_uuid
   WHERE r.company_id = p_company_id AND r.trip_day = p_day AND r.state = 'exported'
     AND (r.outcome IS NULL OR r.outcome = 'failed')
     AND (r.next_try_at IS NULL OR r.next_try_at <= now());
  IF v_ids IS NULL THEN RETURN; END IF;

  -- The writer skips a trip that is already there and does not say which.
  SELECT coalesce(array_agg(t.uber_trip_uuid), '{}') INTO v_before
    FROM public.fahrtenbuch_trips t
    JOIN public.partner_trip_exports r
      ON r.company_id = t.company_id AND r.uber_trip_uuid = t.uber_trip_uuid
   WHERE r.id = ANY (v_ids);

  BEGIN
    v_answer := public.fahrtenbuch_uber_trips_apply(p_company_id, p_day, p_day, ARRAY[p_day], v_trips);
    v_outcome := CASE v_answer #>> '{days,0,outcome}'
                   WHEN 'day_uploaded' THEN 'day_uploaded'
                   WHEN 'refused' THEN 'refused_simulated_week'
                   ELSE 'failed'
                 END;
  EXCEPTION WHEN OTHERS THEN
    v_outcome := 'failed';
  END;

  UPDATE public.partner_trip_exports r
     SET trip_id = t.id,
         trip_inserted = CASE
           WHEN t.id IS NULL THEN false
           WHEN t.uber_trip_uuid = ANY (v_before)
             THEN r.trip_inserted AND r.trip_id IS NOT DISTINCT FROM t.id
           ELSE true
         END,
         -- A day that failed is tried again an hour later, at most
         -- retry_limit() times in all, then it is left for a person.
         outcome = CASE
           WHEN t.id IS NOT NULL THEN 'written'
           WHEN v_outcome = 'failed'
                AND r.attempts + 1 >= app_private.partner_trip_export_retry_limit() THEN 'retries_exhausted'
           ELSE v_outcome
         END,
         attempts = CASE WHEN t.id IS NULL AND v_outcome = 'failed' THEN r.attempts + 1 ELSE r.attempts END,
         next_try_at = CASE
           WHEN t.id IS NULL AND v_outcome = 'failed'
                AND r.attempts + 1 < app_private.partner_trip_export_retry_limit()
             THEN clock_timestamp() + app_private.partner_trip_export_retry_delay()
           ELSE NULL
         END,
         processed_at = clock_timestamp()
    FROM public.partner_trip_exports same
    LEFT JOIN public.fahrtenbuch_trips t
      ON t.company_id = same.company_id AND t.uber_trip_uuid = same.uber_trip_uuid
   WHERE same.id = r.id AND r.id = ANY (v_ids);
END
$fn$;

CREATE OR REPLACE FUNCTION public.partner_trip_exports_apply(
  p_company_id uuid, p_ledger_uuid uuid, p_after bigint, p_entries jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_bad CONSTANT text := 'partner_trip_exports_apply: invalid arguments';
  v_cursor  public.partner_trip_export_cursors;
  v_started timestamptz := clock_timestamp();
  v_entry   jsonb;
  v_day     date;
  v_row     record;
  v_last    bigint;
  v_counts  jsonb;
  v_outcome text;
BEGIN
  IF p_company_id IS NULL OR p_ledger_uuid IS NULL OR p_after IS NULL OR p_after < 0
     OR NOT app_private.partner_trip_export_entries_ok(p_after, p_entries) THEN
    RAISE EXCEPTION '%', c_bad USING ERRCODE = '22023';
  END IF;

  -- The writer's own company gate: a lapsed company is stored nothing.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_blocked');
  END IF;

  INSERT INTO public.partner_trip_export_cursors (company_id) VALUES (p_company_id)
  ON CONFLICT ON CONSTRAINT partner_trip_export_cursors_once DO NOTHING;
  SELECT * INTO v_cursor FROM public.partner_trip_export_cursors c
   WHERE c.company_id = p_company_id FOR UPDATE;

  -- A new ledger counts from zero again.
  IF p_after IS DISTINCT FROM
     (CASE WHEN v_cursor.ledger_uuid IS NOT DISTINCT FROM p_ledger_uuid THEN v_cursor.last_seq ELSE 0 END) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'cursor_moved');
  END IF;
  IF v_cursor.ledger_uuid IS DISTINCT FROM p_ledger_uuid THEN
    UPDATE public.partner_trip_exports SET seq = 0 WHERE company_id = p_company_id;
  END IF;

  v_last := p_after;
  FOR v_entry IN SELECT e FROM jsonb_array_elements(p_entries) WITH ORDINALITY AS x(e, n) ORDER BY n LOOP
    PERFORM app_private.partner_trip_export_record(p_company_id, v_entry);
    v_last := (v_entry ->> 'seq')::bigint;
  END LOOP;

  -- The writer raises for the whole call on one trip it cannot take.
  UPDATE public.partner_trip_exports r
     SET outcome = 'not_storable', processed_at = clock_timestamp()
   WHERE r.company_id = p_company_id AND r.state = 'exported'
     AND (r.outcome IS NULL OR r.outcome = 'failed')
     AND (r.next_try_at IS NULL OR r.next_try_at <= now())
     AND (r.trip_day IS NULL OR NOT EXISTS (
           SELECT 1 FROM app_private.partner_trip_export_snapshots s
            WHERE s.company_id = r.company_id AND s.uber_trip_uuid = r.uber_trip_uuid
              AND app_private.uber_trip_valid(s.trip)));

  -- New rows, and the rows a previous run could not write.
  FOR v_day IN
    SELECT DISTINCT r.trip_day FROM public.partner_trip_exports r
     WHERE r.company_id = p_company_id AND r.state = 'exported'
       AND (r.outcome IS NULL OR r.outcome = 'failed')
       AND (r.next_try_at IS NULL OR r.next_try_at <= now())
     ORDER BY r.trip_day
  LOOP
    PERFORM app_private.partner_trip_export_write_day(p_company_id, v_day);
  END LOOP;

  FOR v_row IN
    SELECT r.id, r.uber_trip_uuid, r.trip_inserted, r.trip_id FROM public.partner_trip_exports r
     WHERE r.company_id = p_company_id AND r.state = 'withdrawn' AND r.processed_at IS NULL
     ORDER BY r.seq
  LOOP
    -- Called before the UPDATE, never inside it: deleting the trip sets this
    -- row's trip_id to NULL, which PostgreSQL refuses on a row being updated.
    v_outcome := app_private.partner_trip_export_withdraw(
      p_company_id, v_row.uber_trip_uuid, v_row.trip_inserted, v_row.trip_id);
    UPDATE public.partner_trip_exports
       SET outcome = v_outcome, processed_at = clock_timestamp()
     WHERE id = v_row.id;
  END LOOP;

  UPDATE public.partner_trip_export_cursors
     SET ledger_uuid = p_ledger_uuid, last_seq = v_last, last_ok_at = now(), last_error = NULL,
         last_error_at = NULL
   WHERE company_id = p_company_id;

  SELECT coalesce(jsonb_object_agg(o.outcome, o.n), '{}'::jsonb) INTO v_counts
    FROM (SELECT r.outcome, count(*) AS n FROM public.partner_trip_exports r
           WHERE r.company_id = p_company_id AND r.processed_at >= v_started
           GROUP BY r.outcome) o;
  RETURN jsonb_build_object('ok', true, 'last_seq', v_last, 'outcomes', v_counts);
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb) IS
  'Applies one page of a company''s Reidey trip export feed: records it, writes each dispatch day through fahrtenbuch_uber_trips_apply, handles withdrawals and moves the cursor, in one transaction. Failed days wait an hour and are tried at most 24 times. Service role only (20261225100000; 20261225110000).';

CREATE OR REPLACE FUNCTION public.partner_trip_exports_fetch_failed(p_company_id uuid, p_error text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF p_company_id IS NULL OR p_error IS NULL THEN
    RAISE EXCEPTION 'partner_trip_exports_fetch_failed: invalid arguments' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.partner_trip_export_cursors (company_id, last_error, last_error_at)
  VALUES (p_company_id, p_error, now())
  ON CONFLICT ON CONSTRAINT partner_trip_export_cursors_once DO UPDATE
     SET last_error = excluded.last_error, last_error_at = excluded.last_error_at;
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_fetch_failed(uuid, text) IS
  'Records why a company''s export feed could not be read, as one of a fixed list of codes, and when. The cursor does not move. Service role only (20261225100000; 20261225110000).';

-- --- 5. One fetch per company -------------------------------------------------

CREATE TABLE IF NOT EXISTS app_private.partner_trip_export_fetches (
  company_id      uuid        PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
  rings           bigint      NOT NULL DEFAULT 0,
  covered         bigint      NOT NULL DEFAULT 0,
  fetch_token     uuid,
  running_until   timestamptz,
  last_started_at timestamptz,
  waiter_token    uuid,
  waiter_until    timestamptz,
  CONSTRAINT partner_trip_export_fetches_counts_check CHECK (rings >= 0 AND covered >= 0)
);

REVOKE ALL ON app_private.partner_trip_export_fetches FROM PUBLIC, anon, authenticated, service_role;

-- Takes the right to fetch one company's feed, or says why not. Every outcome
-- is a return value; only a broken argument contract raises.
--   cron (p_ring false):  busy while a fetch runs, recent inside 10 seconds of
--                         the last start, else claimed.
--   ring (p_ring true):   counted; claimed when free and the window is open;
--                         coalesced when a waiter already stands for it;
--                         otherwise it becomes the waiter and is told when to ask.
--   waiter (token given): covered when a later fetch already took its ring,
--                         superseded, expired, claimed, or wait again.
CREATE OR REPLACE FUNCTION public.partner_trip_exports_fetch_claim(
  p_company_id uuid, p_ring boolean, p_waiter_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_window CONSTANT interval := interval '10 seconds';
  c_lease  CONSTANT interval := interval '60 seconds';
  c_wait   CONSTANT interval := interval '35 seconds';
  v_now    timestamptz := clock_timestamp();
  v_row    app_private.partner_trip_export_fetches;
  v_live   boolean;
  v_open   boolean;
  v_token  uuid;
  v_until  timestamptz;
  v_ms     integer;
  v_cap    integer;
BEGIN
  IF p_company_id IS NULL OR p_ring IS NULL THEN
    RAISE EXCEPTION 'partner_trip_exports_fetch_claim: invalid arguments' USING ERRCODE = '22023';
  END IF;
  IF app_private.uber_history_eligible(p_company_id) IS NOT TRUE THEN
    RETURN jsonb_build_object('state', 'not_candidate');
  END IF;

  INSERT INTO app_private.partner_trip_export_fetches (company_id) VALUES (p_company_id)
  ON CONFLICT (company_id) DO NOTHING;
  SELECT * INTO v_row FROM app_private.partner_trip_export_fetches f
   WHERE f.company_id = p_company_id FOR UPDATE;

  v_live := v_row.running_until IS NOT NULL AND v_row.running_until > v_now;
  v_open := v_row.last_started_at IS NULL OR v_row.last_started_at <= v_now - c_window;

  IF p_waiter_token IS NOT NULL THEN
    IF v_row.covered >= v_row.rings THEN
      RETURN jsonb_build_object('state', 'covered');
    ELSIF v_row.waiter_token IS DISTINCT FROM p_waiter_token THEN
      RETURN jsonb_build_object('state', 'superseded');
    ELSIF v_row.waiter_until IS NULL OR v_row.waiter_until <= v_now THEN
      RETURN jsonb_build_object('state', 'expired');
    END IF;
    v_token := p_waiter_token;
    v_until := v_row.waiter_until;
  ELSIF NOT p_ring THEN
    IF v_live THEN RETURN jsonb_build_object('state', 'busy'); END IF;
    IF NOT v_open THEN RETURN jsonb_build_object('state', 'recent'); END IF;
  ELSE
    UPDATE app_private.partner_trip_export_fetches SET rings = rings + 1
     WHERE company_id = p_company_id RETURNING * INTO v_row;
    IF NOT v_live AND v_open THEN
      NULL;
    ELSIF v_row.waiter_token IS NOT NULL AND v_row.waiter_until IS NOT NULL AND v_row.waiter_until > v_now THEN
      RETURN jsonb_build_object('state', 'coalesced');
    ELSE
      v_token := gen_random_uuid();
      v_until := v_now + c_wait;
      UPDATE app_private.partner_trip_export_fetches
         SET waiter_token = v_token, waiter_until = v_until
       WHERE company_id = p_company_id;
    END IF;
  END IF;

  IF v_token IS NOT NULL AND (v_live OR NOT v_open) THEN
    -- Ask again when the window opens; with the window open and a fetch still
    -- running, in a second (a fetch usually ends in a few seconds, and its
    -- lease of a minute is only the crash bound). Never later than the waiter
    -- itself ends, or the answer would send it back after it had expired.
    IF NOT v_open THEN
      v_ms := ceil(extract(epoch FROM (v_row.last_started_at + c_window) - v_now) * 1000)::integer;
    ELSE
      v_ms := 1000;
    END IF;
    v_cap := floor(extract(epoch FROM v_until - v_now) * 1000)::integer - 1;
    v_ms := greatest(1, least(greatest(200, v_ms), v_cap));
    RETURN jsonb_build_object('state', 'wait', 'waiter_token', v_token, 'retry_after_ms', v_ms);
  END IF;

  v_token := gen_random_uuid();
  UPDATE app_private.partner_trip_export_fetches
     SET fetch_token = v_token, running_until = v_now + c_lease, last_started_at = v_now,
         covered = rings, waiter_token = NULL, waiter_until = NULL
   WHERE company_id = p_company_id;
  RETURN jsonb_build_object('state', 'claimed', 'token', v_token);
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_fetch_claim(uuid, boolean, uuid) IS
  'Takes the right to fetch one company''s trip export feed, so two fetches of one company never overlap: claimed, busy, recent, coalesced, wait, covered, superseded, expired or not_candidate. Service role only (20261225110000).';

CREATE OR REPLACE FUNCTION public.partner_trip_exports_fetch_release(p_company_id uuid, p_token uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF p_company_id IS NULL OR p_token IS NULL THEN
    RAISE EXCEPTION 'partner_trip_exports_fetch_release: invalid arguments' USING ERRCODE = '22023';
  END IF;
  UPDATE app_private.partner_trip_export_fetches
     SET fetch_token = NULL, running_until = NULL
   WHERE company_id = p_company_id AND fetch_token = p_token;
  RETURN FOUND;
END
$fn$;

COMMENT ON FUNCTION public.partner_trip_exports_fetch_release(uuid, uuid) IS
  'Gives back the right taken by partner_trip_exports_fetch_claim; true only for the token that holds it. Service role only (20261225110000).';

-- --- 5b. The doorbell counts the trip ring on its own ------------------------
--   The body is 20261008170000's, character for character, except the kind
--   term in each of the three counts, the kind in the INSERT and the check of
--   p_kind at the top. The two-argument function is dropped first, so there is
--   one function and a call by name with two arguments takes the default.

ALTER TABLE app_private.partner_doorbell_events
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'submission';
ALTER TABLE app_private.partner_doorbell_events DROP CONSTRAINT IF EXISTS partner_doorbell_events_kind_check;
ALTER TABLE app_private.partner_doorbell_events
  ADD CONSTRAINT partner_doorbell_events_kind_check
  CHECK (kind IS NOT NULL AND kind IN ('submission', 'trip_exports'));

DROP FUNCTION IF EXISTS public.partner_doorbell_resolve(text, text);

CREATE OR REPLACE FUNCTION public.partner_doorbell_resolve(
  p_partner             text,
  p_external_company_id text,
  p_kind                text DEFAULT 'submission'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- Each limit is a CONSTANT in the one function that enforces it, which is
  -- this schema's rule for every limit since the OTP work.
  c_per_fleet_minute constant int := 20;
  c_per_fleet_hour   constant int := 120;
  c_global_minute    constant int := 240;
  c_keep             constant interval := interval '2 hours';

  v_partner text := lower(btrim(coalesce(p_partner, '')));
  v_fleet   text := btrim(coalesce(p_external_company_id, ''));
  v_company uuid;
  v_n       int;
BEGIN
  IF v_partner = '' OR v_fleet = '' THEN
    RAISE EXCEPTION 'invalid argument'
      USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;
  -- A closed list: each kind has its own budget, so an unknown one would be a
  -- budget of its own for anyone holding the anon key.
  IF p_kind IS NULL OR p_kind NOT IN ('submission', 'trip_exports') THEN
    RAISE EXCEPTION 'invalid argument'
      USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- Older than the longest window, so nothing a counter needs is removed.
  DELETE FROM app_private.partner_doorbell_events WHERE rung_at < now() - c_keep;

  SELECT count(*) INTO v_n
    FROM app_private.partner_doorbell_events
   WHERE kind = p_kind
     AND rung_at > now() - interval '1 minute';
  IF v_n >= c_global_minute THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  SELECT count(*) INTO v_n
    FROM app_private.partner_doorbell_events
   WHERE partner = v_partner AND external_company_id = v_fleet
     AND kind = p_kind
     AND rung_at > now() - interval '1 minute';
  IF v_n >= c_per_fleet_minute THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  SELECT count(*) INTO v_n
    FROM app_private.partner_doorbell_events
   WHERE partner = v_partner AND external_company_id = v_fleet
     AND kind = p_kind
     AND rung_at > now() - interval '1 hour';
  IF v_n >= c_per_fleet_hour THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  -- The ring is counted whether or not the fleet is known, so enumerating
  -- fleet ids is bounded by the global counter rather than free.
  INSERT INTO app_private.partner_doorbell_events (partner, external_company_id, kind)
  VALUES (v_partner, v_fleet, p_kind);

  -- `20261007100000`'s index is on (partner, external_company_id) where the
  -- status is not revoked, so at most one live connection answers here. A
  -- revoked connection is not revived by a ring.
  SELECT c.company_id INTO v_company
    FROM public.partner_connections c
   WHERE c.partner = v_partner
     AND c.external_company_id = v_fleet
     AND c.status <> 'revoked'
   LIMIT 1;

  IF v_company IS NULL THEN
    -- The same answer as a fleet that exists but is not connected to us, so a
    -- ring cannot be used to ask which fleets this product knows.
    RETURN jsonb_build_object('ok', false, 'reason', 'not_connected');
  END IF;

  RETURN jsonb_build_object('ok', true, 'company_id', v_company);
END;
$$;

COMMENT ON FUNCTION public.partner_doorbell_resolve(text, text, text) IS
  'Answers which company a partner fleet belongs to, and counts the ring '
  'against three rate limits first, separately for each kind (submission or '
  'trip_exports). A ring carries no credential, so this is the only thing '
  'bounding it; past a limit the answer is rate_limited and the ring is not '
  'counted twice. An unknown fleet and a revoked connection are the same '
  'answer. Service role only, and a refusal is a return value.';

REVOKE ALL ON FUNCTION public.partner_doorbell_resolve(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.partner_doorbell_resolve(text, text, text) TO service_role;

-- --- 6. Grants ----------------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.partner_trip_export_record(uuid, jsonb)',
    'app_private.partner_trip_export_write_day(uuid, date)',
    'app_private.partner_trip_export_retry_limit()',
    'app_private.partner_trip_export_retry_delay()',
    'public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)',
    'public.partner_trip_exports_fetch_failed(uuid, text)',
    'public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)',
    'public.partner_trip_exports_fetch_release(uuid, uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

GRANT EXECUTE ON FUNCTION public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_trip_exports_fetch_failed(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_trip_exports_fetch_claim(uuid, boolean, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.partner_trip_exports_fetch_release(uuid, uuid) TO service_role;

-- --- 7. Self-check ------------------------------------------------------------

DO $check$
DECLARE
  v_wrong text;
  v_def   text;
BEGIN
  SELECT string_agg(v.sig, ', ') INTO v_wrong
    FROM (VALUES
      ('public.partner_trip_exports_apply(uuid, uuid, bigint, jsonb)'),
      ('public.partner_trip_exports_fetch_failed(uuid, text)'),
      ('public.partner_trip_exports_fetch_claim(uuid, boolean, uuid)'),
      ('public.partner_trip_exports_fetch_release(uuid, uuid)')
    ) AS v(sig)
   WHERE has_function_privilege('anon', v.sig, 'EXECUTE')
      OR has_function_privilege('authenticated', v.sig, 'EXECUTE')
      OR NOT has_function_privilege('service_role', v.sig, 'EXECUTE');
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'trip exports load self-check: EXECUTE must be service_role only on %', v_wrong;
  END IF;

  SELECT string_agg(v.sig, ', ') INTO v_wrong
    FROM (VALUES
      ('app_private.partner_trip_export_record(uuid, jsonb)'),
      ('app_private.partner_trip_export_write_day(uuid, date)'),
      ('app_private.partner_trip_export_retry_limit()'),
      ('app_private.partner_trip_export_retry_delay()')
    ) AS v(sig)
   WHERE has_function_privilege('anon', v.sig, 'EXECUTE')
      OR has_function_privilege('authenticated', v.sig, 'EXECUTE')
      OR has_function_privilege('service_role', v.sig, 'EXECUTE');
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION 'trip exports load self-check: no API role may execute %', v_wrong;
  END IF;

  IF has_table_privilege('anon', 'app_private.partner_trip_export_fetches', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', 'app_private.partner_trip_export_fetches', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('service_role', 'app_private.partner_trip_export_fetches', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'trip exports load self-check: the lease table must be reachable by no API role';
  END IF;

  SELECT pg_get_constraintdef(c.oid) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.partner_trip_exports'::regclass AND c.conname = 'partner_trip_exports_outcome_check';
  IF v_def IS NULL OR (SELECT count(*) FROM regexp_matches(v_def, '''[a-z_]+''', 'g')) IS DISTINCT FROM 10
     OR position('retries_exhausted' IN v_def) = 0 THEN
    RAISE EXCEPTION 'trip exports load self-check: the outcome check must name exactly ten outcomes';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'public.partner_trip_export_cursors'::regclass
                    AND c.conname = 'partner_trip_export_cursors_error_at_check')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint c
                     WHERE c.conrelid = 'public.partner_trip_exports'::regclass
                       AND c.conname = 'partner_trip_exports_attempts_check') THEN
    RAISE EXCEPTION 'trip exports load self-check: a check constraint is missing';
  END IF;

  IF (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'partner_trip_exports'
        AND indexname IN ('partner_trip_exports_pending_idx', 'partner_trip_exports_withdraw_pending_idx',
                          'partner_trip_exports_processed_idx')) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'trip exports load self-check: an index is missing';
  END IF;

  IF app_private.partner_trip_export_retry_limit() IS DISTINCT FROM 24 THEN
    RAISE EXCEPTION 'trip exports load self-check: the retry limit is 24';
  END IF;

  IF app_private.partner_trip_export_retry_delay() IS DISTINCT FROM interval '55 minutes' THEN
    RAISE EXCEPTION 'trip exports load self-check: the retry delay is 55 minutes';
  END IF;

  -- One doorbell resolver, three arguments, service role only; the two-argument one is gone.
  IF (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'partner_doorbell_resolve') IS DISTINCT FROM 1
     OR (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'public' AND p.proname = 'partner_doorbell_resolve'
            AND p.pronargs = 3 AND p.prosecdef
            AND EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%')) IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'trip exports load self-check: exactly one pinned SECURITY DEFINER partner_doorbell_resolve with 3 arguments must exist';
  END IF;
  IF to_regprocedure('public.partner_doorbell_resolve(text, text)') IS NOT NULL THEN
    RAISE EXCEPTION 'trip exports load self-check: the two-argument partner_doorbell_resolve must be gone';
  END IF;
  IF has_function_privilege('anon', 'public.partner_doorbell_resolve(text, text, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.partner_doorbell_resolve(text, text, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.partner_doorbell_resolve(text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'trip exports load self-check: partner_doorbell_resolve must be service_role only';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint c
                  WHERE c.conrelid = 'app_private.partner_doorbell_events'::regclass
                    AND c.conname = 'partner_doorbell_events_kind_check')
     OR (SELECT count(*) FROM pg_proc p WHERE p.oid = 'public.partner_doorbell_resolve(text, text, text)'::regprocedure
           AND p.prosrc LIKE '%c_global_minute%' AND p.prosrc LIKE '%c_per_fleet_minute%'
           AND p.prosrc LIKE '%c_per_fleet_hour%' AND p.prosrc LIKE '%status <> ''revoked''%'
           AND p.prosrc LIKE '%DELETE FROM app_private.partner_doorbell_events%') IS DISTINCT FROM 1
     OR (SELECT (length(p.prosrc) - length(replace(p.prosrc, 'kind = p_kind', ''))) / length('kind = p_kind')
           FROM pg_proc p WHERE p.oid = 'public.partner_doorbell_resolve(text, text, text)'::regprocedure) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'trip exports load self-check: the resolver lost a counter, its purge or a kind term';
  END IF;
END
$check$;
