-- Uber trips backfill: the pull fills older empty days itself, on the same
-- morning job as the window pull.
--
-- WHY. The window pull (20261209100000) claims only the seven days before the
-- morning. The months before that window — a company's history, and the gap
-- since the Reidey credential last broke — stay empty, and a Fahrtenbuch that
-- the whole payroll chain hangs off cannot be rebuilt by hand once the pull
-- owns those days. The owner's decision (13.12.2026): the pull is the source of
-- truth for the old months too; it fills them itself, day by day, over as many
-- mornings as it takes, with no admin approval. A month it fills becomes
-- un-uploadable (fahrtenbuch_trips_refuse_pulled_day already refuses a later
-- upload onto a pulled day) — that is the accepted cost.
--
-- WHAT IS AND IS NOT TOUCHED. The writer public.fahrtenbuch_uber_trips_apply,
-- the window claim public.uber_trip_pull_claim, the settle, the status
-- vocabulary (app_private.uber_trip_valid) and the parity are LEFT EXACTLY AS
-- THEY ARE. The writer already takes an arbitrary range up to 31 days and
-- creates one import per month, and it is append-only by the trip's own
-- uber_trip_uuid (ON CONFLICT DO NOTHING), so it is reused unchanged for the
-- old months. This migration adds only:
--   * a `pass` column on the run table, so a backfill morning is told from a
--     window morning and counted. It defaults to 'window', so every row the
--     window claim writes (it names no pass) and every row already in the table
--     is a window row, unchanged;
--   * two constants in app_private: the floor (the oldest day ever backfilled)
--     and the morning limit (how many mornings one day is attempted before it
--     parks), plus the batch span;
--   * a day picker and a backfill claim in public, copies of the window claim
--     with the window's day-window guard replaced by the old-day guard, plus
--     the two invariants a backfill needs and the window does not: FILL-ONLY
--     (never a day that already holds any trip) and the morning limit.
--
-- INVARIANTS (stated so the next writer keeps them):
--   * INSERT-only, dedupe by uber_trip_uuid — inherited from the writer, which
--     this migration does not touch.
--   * FILL-ONLY: the backfill never claims a day that already holds any trip,
--     pulled or uploaded. So it never competes with the window (whose days are
--     newer), never re-pulls a day it filled, and never touches an uploaded
--     month.
--   * FLOOR 2026-09-01: no day older than this is ever backfilled.
--   * OLD DAYS ONLY: a backfill day is at most occurrence - 8, strictly older
--     than the window (day >= occurrence - 7), so a backfill run and a window
--     run can never share a (company, day, morning) key, and `pass` need not
--     enter the unique constraint or the reopen clause.
--   * service_role only, like every function of the pull.
--
-- Kit: tests/rls/uber-trips-backfill.sql, and two matrix.sql RPC lines.

-- ─── 1. the pass column ──────────────────────────────────────────────────────

ALTER TABLE public.uber_trip_pull_runs
  ADD COLUMN IF NOT EXISTS pass text NOT NULL DEFAULT 'window';

DO $pass$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.uber_trip_pull_runs'::regclass
       AND conname = 'uber_trip_pull_runs_pass_check'
  ) THEN
    ALTER TABLE public.uber_trip_pull_runs
      ADD CONSTRAINT uber_trip_pull_runs_pass_check CHECK (pass IN ('window', 'backfill'));
  END IF;
END $pass$;

COMMENT ON COLUMN public.uber_trip_pull_runs.pass IS
  'window (the seven days before the morning, 20261209100000) or backfill (an older day the pull fills itself, 20261213160000). Defaults to window, so every earlier row and every window claim is a window row.';

-- ─── 2. the constants ────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION app_private.uber_trip_backfill_floor()
RETURNS date LANGUAGE sql IMMUTABLE AS $$ SELECT DATE '2026-09-01' $$;
COMMENT ON FUNCTION app_private.uber_trip_backfill_floor() IS
  'The oldest day the Uber trips backfill ever fills. 20261213160000.';

CREATE OR REPLACE FUNCTION app_private.uber_trip_backfill_morning_limit()
RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 6 $$;
COMMENT ON FUNCTION app_private.uber_trip_backfill_morning_limit() IS
  'How many distinct mornings the backfill attempts one day before it parks it. 20261213160000.';

CREATE OR REPLACE FUNCTION app_private.uber_trip_backfill_span()
RETURNS integer LANGUAGE sql IMMUTABLE AS $$ SELECT 7 $$;
COMMENT ON FUNCTION app_private.uber_trip_backfill_span() IS
  'The width in days of one backfill batch, anchored at the oldest open day, so the one Reidey call is bounded and well inside the writer''s 31-day cap. 20261213160000.';

REVOKE ALL ON FUNCTION app_private.uber_trip_backfill_floor() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_backfill_morning_limit() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.uber_trip_backfill_span() FROM PUBLIC, anon, authenticated, service_role;

-- ─── 3. the day picker ───────────────────────────────────────────────────────

-- The old days the backfill should claim this morning: the oldest open day and
-- every open day within span days of it, so the Reidey call over [first, last]
-- is at most span days. "Open" is fill-only (no trip of any kind on the day)
-- and under the morning limit (not attempted on too many mornings already).
CREATE OR REPLACE FUNCTION public.uber_trip_backfill_days(p_company_id uuid)
RETURNS date[]
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_today date;
  v_floor date;
  v_last  date;
  v_limit integer;
  v_span  integer;
  v_d0    date;
  v_res   date[];
BEGIN
  IF p_company_id IS NULL THEN
    RAISE EXCEPTION 'uber_trip_backfill_days: company is required' USING ERRCODE = '22023';
  END IF;

  v_today := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_floor := app_private.uber_trip_backfill_floor();
  v_last  := v_today - 8;
  v_limit := app_private.uber_trip_backfill_morning_limit();
  v_span  := app_private.uber_trip_backfill_span();

  IF v_last < v_floor THEN
    RETURN ARRAY[]::date[];
  END IF;

  -- uber_pull_daily_candidates' terms, the same wall as the claim: a company
  -- that may not be pulled is given no days to pull.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN ARRAY[]::date[];
  END IF;

  -- The oldest open day.
  SELECT g::date INTO v_d0
    FROM generate_series(v_floor, v_last, interval '1 day') g
   WHERE NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
                      WHERE t.company_id = p_company_id AND t.trip_date = g::date)
     AND (SELECT count(*) FROM public.uber_trip_pull_runs r
           WHERE r.company_id = p_company_id AND r.day_key = g::date AND r.pass = 'backfill') < v_limit
   ORDER BY g
   LIMIT 1;

  IF v_d0 IS NULL THEN
    RETURN ARRAY[]::date[];
  END IF;

  -- Every open day in a span-day window from the oldest.
  SELECT array_agg(g::date ORDER BY g) INTO v_res
    FROM generate_series(v_d0, LEAST(v_d0 + (v_span - 1), v_last), interval '1 day') g
   WHERE NOT EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
                      WHERE t.company_id = p_company_id AND t.trip_date = g::date)
     AND (SELECT count(*) FROM public.uber_trip_pull_runs r
           WHERE r.company_id = p_company_id AND r.day_key = g::date AND r.pass = 'backfill') < v_limit;

  RETURN coalesce(v_res, ARRAY[]::date[]);
END $fn$;

COMMENT ON FUNCTION public.uber_trip_backfill_days(uuid) IS
  'The old days the Uber trips backfill should claim this morning: the oldest open day and every open day within the span. Open is fill-only and under the morning limit. Empty when the company may not be pulled or nothing is open. service_role only. 20261213160000.';

-- ─── 4. the backfill claim ───────────────────────────────────────────────────

-- The window claim (public.uber_trip_pull_claim) with the day-window guard
-- replaced by the old-day guard, and the two backfill invariants added. A
-- backfill day is at most occurrence - 8, so it can never share a key with a
-- window run; the reopen clause is the window's, unchanged.
CREATE OR REPLACE FUNCTION public.uber_trip_backfill_claim(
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
  v_floor date;
  v_limit integer;
BEGIN
  IF p_company_id IS NULL OR p_day IS NULL OR p_occurrence IS NULL THEN
    RAISE EXCEPTION 'uber_trip_backfill_claim: company, day and morning are required' USING ERRCODE = '22023';
  END IF;

  v_today := ((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date;
  v_floor := app_private.uber_trip_backfill_floor();
  v_limit := app_private.uber_trip_backfill_morning_limit();

  IF p_occurrence NOT IN (v_today, v_today - 1) THEN
    RAISE EXCEPTION 'uber_trip_backfill_claim: the morning must be today or yesterday' USING ERRCODE = '22023';
  END IF;
  -- Old days only: strictly older than the window (<= occurrence - 8), down to
  -- the floor. A window day is >= occurrence - 7, so the two never overlap.
  IF p_day > p_occurrence - 8 OR p_day < v_floor THEN
    RAISE EXCEPTION 'uber_trip_backfill_claim: the day must be an old day at or after the floor' USING ERRCODE = '22023';
  END IF;

  -- The same company gate as the window claim.
  IF NOT EXISTS (
    SELECT 1 FROM public.companies c
     WHERE c.id = p_company_id AND c.approval_status = 'approved' AND c.status = 'active'
       AND c.subscription_status = 'active'
       AND (c.subscription_expires_at IS NULL OR c.subscription_expires_at > now())
  ) THEN
    RETURN NULL;
  END IF;

  -- FILL-ONLY: never a day that already holds any trip, pulled or uploaded.
  IF EXISTS (SELECT 1 FROM public.fahrtenbuch_trips t
              WHERE t.company_id = p_company_id AND t.trip_date = p_day) THEN
    RETURN NULL;
  END IF;

  -- The morning limit: at most this many distinct mornings attempt one day.
  -- Other mornings only, so reopening today's own run is never refused.
  IF (SELECT count(*) FROM public.uber_trip_pull_runs r
       WHERE r.company_id = p_company_id AND r.day_key = p_day
         AND r.pass = 'backfill' AND r.occurrence_day <> p_occurrence) >= v_limit THEN
    RETURN NULL;
  END IF;

  INSERT INTO public.uber_trip_pull_runs AS r (company_id, day_key, occurrence_day, pass)
  VALUES (p_company_id, p_day, p_occurrence, 'backfill')
  ON CONFLICT ON CONSTRAINT uber_trip_pull_runs_once DO UPDATE
     SET claimed_at = now(), settled_at = NULL, outcome = NULL, detail = NULL,
         rows_inserted = 0, rows_seen_changed = 0, rows_unchanged = 0, rows_needs_review = 0,
         held_back = NULL
   WHERE r.outcome IN ('partner_not_ready', 'partner_unavailable', 'unknown_status')
      OR (r.outcome IS NULL AND r.claimed_at < now() - app_private.uber_trip_open_run_stale_after())
  RETURNING r.id INTO v_id;

  RETURN v_id;
END $fn$;

COMMENT ON FUNCTION public.uber_trip_backfill_claim(uuid, date, date) IS
  'Claims one old day (at most the morning minus eight, down to the floor) for the Uber trips backfill; NULL when the company may not be pulled, the day already holds a trip (fill-only), or the morning limit is reached. A held day is reopened like the window claim. service_role only. 20261213160000.';

REVOKE ALL ON FUNCTION public.uber_trip_backfill_days(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_backfill_days(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.uber_trip_backfill_claim(uuid, date, date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.uber_trip_backfill_claim(uuid, date, date) TO service_role;

-- ─── 5. self-check (catalogue and the constant values) ───────────────────────

DO $check$
BEGIN
  -- Constants.
  IF app_private.uber_trip_backfill_floor() <> DATE '2026-09-01' THEN
    RAISE EXCEPTION 'self-check: the backfill floor is not 2026-09-01';
  END IF;
  IF app_private.uber_trip_backfill_morning_limit() <> 6 THEN
    RAISE EXCEPTION 'self-check: the backfill morning limit is not 6';
  END IF;
  IF app_private.uber_trip_backfill_span() <> 7 THEN
    RAISE EXCEPTION 'self-check: the backfill span is not 7';
  END IF;

  -- The pass column: present, NOT NULL, defaults to window, with its CHECK.
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a
     WHERE a.attrelid = 'public.uber_trip_pull_runs'::regclass
       AND a.attname = 'pass' AND a.attnotnull AND NOT a.attisdropped
  ) THEN
    RAISE EXCEPTION 'self-check: uber_trip_pull_runs.pass is missing or nullable';
  END IF;
  IF coalesce((SELECT pg_get_expr(d.adbin, d.adrelid)
                 FROM pg_attrdef d
                 JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
                WHERE a.attrelid = 'public.uber_trip_pull_runs'::regclass AND a.attname = 'pass'), '')
     NOT LIKE '%window%' THEN
    RAISE EXCEPTION 'self-check: uber_trip_pull_runs.pass does not default to window';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'public.uber_trip_pull_runs'::regclass
       AND contype = 'c' AND conname = 'uber_trip_pull_runs_pass_check'
  ) THEN
    RAISE EXCEPTION 'self-check: the pass CHECK constraint is missing';
  END IF;

  -- The two public RPCs are definers for service_role only.
  IF (SELECT NOT prosecdef FROM pg_proc WHERE oid = 'public.uber_trip_backfill_days(uuid)'::regprocedure)
     OR (SELECT NOT prosecdef FROM pg_proc WHERE oid = 'public.uber_trip_backfill_claim(uuid, date, date)'::regprocedure) THEN
    RAISE EXCEPTION 'self-check: a backfill RPC is not SECURITY DEFINER';
  END IF;
  IF has_function_privilege('anon', 'public.uber_trip_backfill_days(uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.uber_trip_backfill_days(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.uber_trip_backfill_days(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: uber_trip_backfill_days grants are wrong';
  END IF;
  IF has_function_privilege('anon', 'public.uber_trip_backfill_claim(uuid, date, date)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.uber_trip_backfill_claim(uuid, date, date)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.uber_trip_backfill_claim(uuid, date, date)', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: uber_trip_backfill_claim grants are wrong';
  END IF;

  -- No API role may reach the app_private helpers.
  IF has_function_privilege('anon', 'app_private.uber_trip_backfill_floor()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.uber_trip_backfill_floor()', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.uber_trip_backfill_floor()', 'EXECUTE')
     OR has_function_privilege('anon', 'app_private.uber_trip_backfill_morning_limit()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.uber_trip_backfill_morning_limit()', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.uber_trip_backfill_morning_limit()', 'EXECUTE')
     OR has_function_privilege('anon', 'app_private.uber_trip_backfill_span()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'app_private.uber_trip_backfill_span()', 'EXECUTE')
     OR has_function_privilege('service_role', 'app_private.uber_trip_backfill_span()', 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: a backfill helper is reachable by an API role';
  END IF;

  -- The window pull functions are untouched: still present with their signatures.
  IF to_regprocedure('public.uber_trip_pull_claim(uuid, date, date)') IS NULL
     OR to_regprocedure('public.uber_trip_pull_settle(uuid, text, text, integer, integer, integer, jsonb, integer)') IS NULL
     OR to_regprocedure('public.fahrtenbuch_uber_trips_apply(uuid, date, date, date[], jsonb)') IS NULL THEN
    RAISE EXCEPTION 'self-check: a window pull function is missing';
  END IF;
END $check$;
