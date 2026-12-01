-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: an incomplete day is asked again, and the approval covers
--  exactly what the administrator saw, week by week (20261201120000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  Two rules, one release.
--
--  1. A day Reidey refused is asked again, in a LATER run.
--     `uber_history_state` offered only days not yet staged, so a day staged
--     incomplete stayed incomplete for ever and every week holding it moved
--     nothing on it. Now `next_stage_days` lists the days never staged first
--     and then the incomplete days whose `pulled_at` is at least
--     `uber_history_reask_delay()` (one hour) old, oldest day first, inside the
--     same batch of `uber_history_stage_batch()` (30) days. The hour is what
--     makes it a later run: a run lasts seconds and a staged day carries the
--     time it was staged. It is offered while the plan stages, while it waits
--     for the yes and while it applies, never once it is finished, and never
--     for a day of a week already applied. A re-asked day that comes back
--     complete replaces its own staged row (the upsert of 20261130120000); one
--     refused again stays incomplete with `pulled_at` moved forward, so the
--     hour holds. The edge breaker of 20261201100000 counts re-asks like any
--     other day.
--
--  2. The approval is stored per week and a week applies only as approved.
--     The fingerprint was compared once, at the yes, and the weeks then applied
--     one per call, recomputed live. Rule 1 makes that gap real: a re-staged day
--     can make a week move that the administrator saw moving nothing. Now:
--       - every yes (the company administrator's and root's) writes one row
--         to `app_private.uber_history_approvals` (who, when, the fingerprint)
--         and, per week of the report it approved, the sha256 of that week's
--         slice of the report: `uber_history_week_hash(company, week)`, the
--         fingerprint's own construction (company, a colon, the jsonb text,
--         which is canonical), so the per-week hashes follow the same ordering;
--       - a week whose current slice moves nothing is examined and applies
--         nothing; a week that moves applies only when the stored approval
--         names it as moving AND the hash of the slice the apply itself
--         computes equals the stored one. Otherwise the week's writes are
--         rolled back (a subtransaction, SQLSTATE UH001), nothing is deleted or
--         written for it, and it is held as `changed_since_approval`;
--       - a week applied is never examined again and a day of it is never
--         staged again: `uber_history_day_stage` answers `already_applied`, as
--         it did, and now counts the attempt (`restaged_in_applied_week`);
--       - when no week is left to examine, the plan finishes, or, if a week is
--         held, the approval is closed as `reopened` and the plan is back in
--         `wait_approval`: the card shows the new report for a new yes. The
--         earlier approval stays in the history table, never overwritten.
--
--  Backfill. An approval recorded before this release stored no weeks, so
--  nothing a week can be compared with exists: a finished plan keeps its
--  approval (closed `finished`), an unfinished one is returned to
--  `wait_approval` (its approval closed `superseded`, who and when kept). The
--  weeks a plan already applied are recorded as applied, so they stay frozen
--  as `already_applied` kept them.
--
--  Known and left, on purpose:
--    - a week applied while it held an incomplete day never takes that day
--      later: the week is frozen, the day is no longer offered;
--    - once a plan finishes nothing is asked again: a day still refused then
--      stays incomplete;
--    - the last week or two of a range can reopen once if the morning pull
--      rewrites them between the yes and the apply; the morning pull leaves
--      a day alone seven days after it, so this happens at most once.
--
--  Counts only, everywhere: no name, no driver id, no key.

-- --- 1. The two constants ---------------------------------------------------------

-- How old a refused day must be before it is asked again. The edge holds the
-- same number (REASK_DELAY_MS) and a test compares the two.
CREATE OR REPLACE FUNCTION app_private.uber_history_reask_delay()
RETURNS interval
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN interval '1 hour';
END $fn$;

-- The most days one state answer offers, new and re-asked together. The edge
-- holds the same number (STAGE_BATCH_DAYS).
CREATE OR REPLACE FUNCTION app_private.uber_history_stage_batch()
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN 30;
END $fn$;

-- --- 2. Every approval, kept ---------------------------------------------------------

CREATE TABLE IF NOT EXISTS app_private.uber_history_approvals (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The company, not the plan: the history outlives a plan root throws away.
  company_id      uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  plan_created_at timestamptz NOT NULL,
  approved_at     timestamptz NOT NULL,
  -- NULL for root's yes, which has no session.
  approved_by     uuid NULL,
  approval_note   text NOT NULL,
  -- NULL for an approval recorded before this release: no report was stored.
  fingerprint     text NULL,
  -- How many weeks the approved report held.
  weeks           integer NOT NULL,
  closed_at       timestamptz NULL,
  closed_reason   text NULL,
  CONSTRAINT uber_history_approvals_fingerprint CHECK (fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{64}$'),
  CONSTRAINT uber_history_approvals_weeks CHECK (weeks >= 0),
  CONSTRAINT uber_history_approvals_note CHECK (char_length(approval_note) BETWEEN 1 AND 200),
  CONSTRAINT uber_history_approvals_closed_pair CHECK ((closed_at IS NULL) = (closed_reason IS NULL)),
  CONSTRAINT uber_history_approvals_closed_reason CHECK (
    closed_reason IS NULL OR closed_reason IN ('finished', 'reopened', 'superseded'))
);

-- At most one approval is open per company: the one the plan names.
CREATE UNIQUE INDEX IF NOT EXISTS uber_history_approvals_one_open
  ON app_private.uber_history_approvals (company_id) WHERE closed_at IS NULL;

ALTER TABLE app_private.uber_history_plans
  ADD COLUMN IF NOT EXISTS approval_id bigint NULL
  REFERENCES app_private.uber_history_approvals(id) ON DELETE CASCADE;

-- --- 3. The weeks: what was approved, what was examined, what is frozen ------------

CREATE TABLE IF NOT EXISTS app_private.uber_history_weeks (
  company_id           uuid NOT NULL REFERENCES app_private.uber_history_plans(company_id) ON DELETE CASCADE,
  monday               date NOT NULL,
  -- The approval whose report held this week, its slice's hash, and whether
  -- that slice moved anything. All three or none.
  approval_id          bigint NULL REFERENCES app_private.uber_history_approvals(id) ON DELETE CASCADE,
  approved_hash        text NULL,
  approved_moves       boolean NULL,
  -- Set when the week moved but not as approved; cleared by the next yes.
  held_reason          text NULL,
  -- When the apply last looked at the week. A week that moved nothing is
  -- looked at again once a day of it is staged after this.
  examined_at          timestamptz NULL,
  -- Set once the week was written: frozen from then on.
  applied_at           timestamptz NULL,
  -- Re-stages refused because the week was applied (`already_applied`).
  restaged_after_apply integer NOT NULL DEFAULT 0,
  PRIMARY KEY (company_id, monday),
  CONSTRAINT uber_history_weeks_monday CHECK (extract(isodow FROM monday) = 1),
  CONSTRAINT uber_history_weeks_hash CHECK (approved_hash IS NULL OR approved_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT uber_history_weeks_snapshot_whole CHECK (
    (approval_id IS NULL) = (approved_hash IS NULL) AND (approval_id IS NULL) = (approved_moves IS NULL)),
  CONSTRAINT uber_history_weeks_held_reason CHECK (
    held_reason IS NULL OR held_reason = 'changed_since_approval'),
  CONSTRAINT uber_history_weeks_held_not_applied CHECK (held_reason IS NULL OR applied_at IS NULL),
  CONSTRAINT uber_history_weeks_held_examined CHECK (held_reason IS NULL OR examined_at IS NOT NULL),
  CONSTRAINT uber_history_weeks_applied_examined CHECK (applied_at IS NULL OR examined_at IS NOT NULL),
  CONSTRAINT uber_history_weeks_restaged CHECK (
    restaged_after_apply >= 0 AND (restaged_after_apply = 0 OR applied_at IS NOT NULL))
);

REVOKE ALL ON TABLE app_private.uber_history_approvals FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE app_private.uber_history_weeks FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE app_private.uber_history_approvals_id_seq FROM PUBLIC, anon, authenticated, service_role;

-- --- 4. Backfill ------------------------------------------------------------------------

-- One plan at a time, as a function rather than a block so the kit can call it
-- (the fixture holds no plan for a migration-time loop to touch). Answers what
-- it did: 'finished', 'superseded' or 'none'.
CREATE OR REPLACE FUNCTION app_private.uber_history_backfill_approval(p_company uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
  v_id   bigint;
  v_did  text := 'none';
BEGIN
  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN v_did; END IF;

  IF v_plan.approved_at IS NOT NULL AND v_plan.approval_id IS NULL THEN
    v_did := CASE WHEN v_plan.finished_at IS NOT NULL THEN 'finished' ELSE 'superseded' END;
    INSERT INTO app_private.uber_history_approvals
           (company_id, plan_created_at, approved_at, approved_by, approval_note, fingerprint, weeks,
            closed_at, closed_reason)
    VALUES (v_plan.company_id, v_plan.created_at, v_plan.approved_at, v_plan.approved_by, v_plan.approval_note,
            NULL, 0, coalesce(v_plan.finished_at, now()), v_did)
    RETURNING id INTO v_id;

    IF v_plan.finished_at IS NOT NULL THEN
      UPDATE app_private.uber_history_plans p SET approval_id = v_id WHERE p.company_id = p_company;
    ELSE
      -- Nothing a week can be compared with was stored: the plan asks again.
      UPDATE app_private.uber_history_plans p
         SET approved_at = NULL, approval_note = NULL, approved_by = NULL
       WHERE p.company_id = p_company;
    END IF;
  END IF;

  -- The weeks already applied, in order from the oldest day, stay frozen.
  IF v_plan.applied_through IS NOT NULL AND v_plan.oldest_day IS NOT NULL THEN
    INSERT INTO app_private.uber_history_weeks (company_id, monday, examined_at, applied_at)
    SELECT p_company, m::date, now(), now()
      FROM generate_series(v_plan.oldest_day, v_plan.applied_through, interval '7 days') m
    ON CONFLICT (company_id, monday) DO NOTHING;
  END IF;
  RETURN v_did;
END $fn$;

REVOKE ALL ON FUNCTION app_private.uber_history_backfill_approval(uuid) FROM PUBLIC, anon, authenticated, service_role;

DO $backfill$
DECLARE
  v_company uuid;
BEGIN
  FOR v_company IN SELECT p.company_id FROM app_private.uber_history_plans p ORDER BY p.company_id LOOP
    PERFORM app_private.uber_history_backfill_approval(v_company);
  END LOOP;
END
$backfill$;

DO $con$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'app_private.uber_history_plans'::regclass
                    AND conname = 'uber_history_plans_approval_id_pair') THEN
    ALTER TABLE app_private.uber_history_plans
      ADD CONSTRAINT uber_history_plans_approval_id_pair
      CHECK ((approval_id IS NULL) = (approved_at IS NULL));
  END IF;
END
$con$;

-- --- 5. Helpers (no API grant) --------------------------------------------------------

-- The hash of one week's slice of a report: the fingerprint's construction.
CREATE OR REPLACE FUNCTION app_private.uber_history_week_hash(p_company uuid, p_week jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN encode(sha256(convert_to(p_company::text || ':' || p_week::text, 'UTF8')), 'hex');
END $fn$;

-- Whether applying a week would delete or write anything. A figure missing or
-- of another type reads as moving: such a week needs the approval's match.
CREATE OR REPLACE FUNCTION app_private.uber_history_week_moves(p_week jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN NOT (
    CASE WHEN jsonb_typeof(p_week->'rows_deleted') = 'number'
         THEN (p_week->>'rows_deleted')::numeric = 0 ELSE false END
    AND CASE WHEN jsonb_typeof(p_week->'rows_inserted') = 'number'
             THEN (p_week->>'rows_inserted')::numeric = 0 ELSE false END
    AND CASE WHEN jsonb_typeof(p_week #> '{hand_copies,rows}') = 'number'
             THEN (p_week #>> '{hand_copies,rows}')::numeric = 0 ELSE false END);
END $fn$;

-- The incomplete days due to be asked again, oldest day first: in the plan's
-- range, not of an applied week, staged at least the delay ago. Never for a
-- finished plan.
CREATE OR REPLACE FUNCTION app_private.uber_history_reask_days(p_company uuid)
RETURNS TABLE (reask_day date, reask_pulled_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN QUERY
    SELECT d.day, d.pulled_at
      FROM app_private.uber_history_days d
      JOIN app_private.uber_history_plans p ON p.company_id = d.company_id
     WHERE d.company_id = p_company
       AND p.finished_at IS NULL
       AND NOT d.complete
       AND d.day BETWEEN p.oldest_day AND p.stage_end
       AND d.pulled_at <= now() - app_private.uber_history_reask_delay()
       AND NOT EXISTS (
             SELECT 1 FROM app_private.uber_history_weeks w
              WHERE w.company_id = d.company_id
                AND w.monday = date_trunc('week', d.day::timestamp)::date
                AND w.applied_at IS NOT NULL)
     ORDER BY d.day;
END $fn$;

-- The next week the apply examines: the oldest one not applied, not held, and
-- either never examined or holding a day staged after it was examined.
CREATE OR REPLACE FUNCTION app_private.uber_history_next_week(p_company uuid)
RETURNS date
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
BEGIN
  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND OR v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL OR v_plan.finished_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RETURN (
    SELECT g.m::date
      FROM generate_series(v_plan.oldest_day, v_plan.stage_end, interval '7 days') g(m)
      LEFT JOIN app_private.uber_history_weeks w ON w.company_id = p_company AND w.monday = g.m::date
     WHERE w.monday IS NULL
        OR (w.applied_at IS NULL AND w.held_reason IS NULL
            AND (w.examined_at IS NULL
                 OR EXISTS (SELECT 1 FROM app_private.uber_history_days d
                             WHERE d.company_id = p_company
                               AND d.day BETWEEN g.m::date AND g.m::date + 6
                               AND d.pulled_at > w.examined_at)))
     ORDER BY g.m
     LIMIT 1);
END $fn$;

-- Records a yes: one history row, one hash per week of the approved report,
-- and the plan's approval. The callers hold the plan's row lock.
CREATE OR REPLACE FUNCTION app_private.uber_history_record_approval(
  p_company     uuid,
  p_report      jsonb,
  p_note        text,
  p_by          uuid,
  p_fingerprint text
)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_id    bigint;
  v_weeks jsonb := CASE WHEN jsonb_typeof(p_report->'weeks') = 'array' THEN p_report->'weeks' ELSE '[]'::jsonb END;
BEGIN
  INSERT INTO app_private.uber_history_approvals
         (company_id, plan_created_at, approved_at, approved_by, approval_note, fingerprint, weeks)
  SELECT p_company, p.created_at, now(), p_by, p_note, p_fingerprint, jsonb_array_length(v_weeks)
    FROM app_private.uber_history_plans p WHERE p.company_id = p_company
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'no plan to approve' USING ERRCODE = '22023';
  END IF;

  INSERT INTO app_private.uber_history_weeks
         (company_id, monday, approval_id, approved_hash, approved_moves, held_reason, examined_at)
  SELECT p_company, (w->>'monday')::date, v_id,
         app_private.uber_history_week_hash(p_company, w), app_private.uber_history_week_moves(w), NULL, NULL
    FROM jsonb_array_elements(v_weeks) w
  ON CONFLICT (company_id, monday) DO UPDATE
     SET approval_id = EXCLUDED.approval_id, approved_hash = EXCLUDED.approved_hash,
         approved_moves = EXCLUDED.approved_moves, held_reason = NULL, examined_at = NULL
   WHERE app_private.uber_history_weeks.applied_at IS NULL;

  UPDATE app_private.uber_history_plans p
     SET approved_at = now(), approval_note = p_note, approved_by = p_by, approval_id = v_id
   WHERE p.company_id = p_company;
  RETURN v_id;
END $fn$;

-- --- 6. The fingerprint, restated ---------------------------------------------------

-- 20261201100000's construction over the report less `days_reask_due`, the one
-- figure that moves with the clock: without it the administrator's yes would
-- be refused as `report_changed` whenever a refused day turned an hour old.
CREATE OR REPLACE FUNCTION app_private.uber_history_fingerprint(p_company uuid, p_report jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN encode(sha256(convert_to(p_company::text || ':' || (p_report - 'days_reask_due')::text, 'UTF8')), 'hex');
END $fn$;

-- --- 7. Root's yes, restated -----------------------------------------------------------

-- 20261130120000's checks, then the report is computed under the income lock
-- and recorded like the administrator's yes.
CREATE OR REPLACE FUNCTION app_private.uber_history_approve(p_company uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan   app_private.uber_history_plans%ROWTYPE;
  v_note   text := btrim(p_note);
  v_report jsonb;
BEGIN
  IF p_company IS NULL OR v_note IS NULL OR char_length(v_note) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a company and a note of 1 to 200 characters are required' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || p_company::text, 0));

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'finished'); END IF;
  IF v_plan.approved_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'already_approved'); END IF;
  IF app_private.uber_history_staged_count(p_company)
     < coalesce(v_plan.stage_end - v_plan.oldest_day + 1, 0) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_staged');
  END IF;

  v_report := public.uber_history_report(p_company);
  PERFORM app_private.uber_history_record_approval(
    p_company, v_report, v_note, NULL, app_private.uber_history_fingerprint(p_company, v_report));
  RETURN jsonb_build_object('ok', true);
END $fn$;

-- --- 8. The job's functions, restated --------------------------------------------------

-- 20261130120000's body, with `next_stage_days` offered in every phase that can
-- stage (never-staged days first, then the re-asks), the re-asks named with
-- their `pulled_at`, two counts added, and `next_apply_monday` read from the
-- same choice the apply makes.
CREATE OR REPLACE FUNCTION public.uber_history_state(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_morning date := app_private.uber_history_morning();
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_total   integer;
  v_staged  integer;
  v_phase   text;
  v_next    jsonb := '[]'::jsonb;
  v_reask   jsonb := '[]'::jsonb;
  v_apply   date;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;
  IF NOT app_private.uber_history_eligible(p_company) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_not_eligible');
  END IF;

  INSERT INTO app_private.uber_history_plans (company_id, had_uber_rows)
  SELECT p_company, EXISTS (
           SELECT 1 FROM public.income i
            WHERE i.company_id = p_company AND i.source = 'uber'
              AND (i.source_period_start IS DISTINCT FROM i.source_period_end
                   OR coalesce(i.source_period_start, i.date) < v_morning - 7))
  ON CONFLICT (company_id) DO NOTHING;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                   ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
  v_staged := app_private.uber_history_staged_count(p_company);

  v_phase := CASE
    WHEN v_plan.finished_at IS NOT NULL THEN 'done'
    WHEN v_plan.measured_at IS NULL THEN 'measure'
    WHEN v_staged < v_total THEN 'stage'
    WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
    ELSE 'apply' END;

  IF v_phase IN ('stage', 'wait_approval', 'apply') AND v_plan.oldest_day IS NOT NULL THEN
    WITH batch AS (
      SELECT b.d, b.k, b.at
        FROM (SELECT (v_plan.oldest_day + n)::date AS d, 0 AS k, NULL::timestamptz AS at
                FROM generate_series(0, v_plan.stage_end - v_plan.oldest_day) n
               WHERE NOT EXISTS (SELECT 1 FROM app_private.uber_history_days x
                                  WHERE x.company_id = p_company AND x.day = v_plan.oldest_day + n)
              UNION ALL
              SELECT r.reask_day, 1, r.reask_pulled_at
                FROM app_private.uber_history_reask_days(p_company) r) b
       ORDER BY b.k, b.d
       LIMIT app_private.uber_history_stage_batch())
    SELECT coalesce(jsonb_agg(to_jsonb(b.d) ORDER BY b.k, b.d), '[]'::jsonb),
           coalesce(jsonb_agg(jsonb_build_object('day', b.d, 'pulled_at', b.at) ORDER BY b.d)
                      FILTER (WHERE b.k = 1), '[]'::jsonb)
      INTO v_next, v_reask
      FROM batch b;
  END IF;
  v_apply := CASE WHEN v_plan.finished_at IS NULL AND v_plan.measured_at IS NOT NULL
                  THEN app_private.uber_history_next_week(p_company) END;

  RETURN jsonb_build_object(
    'ok', true,
    'company_id', p_company,
    'phase', v_phase,
    'had_uber_rows', v_plan.had_uber_rows,
    'approved', v_plan.approved_at IS NOT NULL,
    'measure_state', v_plan.measure_state,
    'stage_end_now', v_morning - 1,
    'oldest_stored_monday', (SELECT date_trunc('week', min(i.source_period_start)::timestamp)::date
                               FROM public.income i
                              WHERE i.company_id = p_company AND i.source = 'uber'),
    'oldest_day', v_plan.oldest_day,
    'stage_end', v_plan.stage_end,
    'days_total', v_total,
    'days_staged', v_staged,
    'days_incomplete', (SELECT count(*) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company AND NOT d.complete),
    'days_reask_due', (SELECT count(*) FROM app_private.uber_history_reask_days(p_company)),
    'next_stage_days', v_next,
    'reask_days', v_reask,
    'next_apply_monday', v_apply,
    'finished', v_plan.finished_at IS NOT NULL);
END $fn$;

-- 20261130120000's body, character for character, with the applied-week check
-- read from the weeks (a week examined and moving nothing is not frozen) and
-- the refused attempt counted. The reason stays `already_applied`.
CREATE OR REPLACE FUNCTION public.uber_history_day_stage(
  p_company   uuid,
  p_day       date,
  p_rows      jsonb,
  p_reported  jsonb,
  p_unmatched integer,
  p_complete  boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
BEGIN
  IF p_company IS NULL OR p_day IS NULL OR p_complete IS NULL
     OR p_unmatched IS NULL OR p_unmatched < 0 OR p_unmatched > 100000
     OR p_rows IS NULL OR p_reported IS NULL
     OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
     OR jsonb_typeof(p_reported) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'invalid day' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_rows) > 2000 OR jsonb_array_length(p_reported) > 2000 THEN
    RAISE EXCEPTION 'too many rows' USING ERRCODE = '22023';
  END IF;
  IF NOT p_complete AND (jsonb_array_length(p_rows) > 0 OR jsonb_array_length(p_reported) > 0) THEN
    RAISE EXCEPTION 'an incomplete day carries no rows' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_reported) k
     WHERE jsonb_typeof(k) <> 'string' OR NOT coalesce((k #>> '{}') ~ '^[0-9]{1,18}$', false)
  ) OR (SELECT count(DISTINCT k) FROM jsonb_array_elements(p_reported) k) <> jsonb_array_length(p_reported) THEN
    RAISE EXCEPTION 'a reported driver is malformed' USING ERRCODE = '22023';
  END IF;

  -- The row shape of income_uber_day_sync, the amount clause included, read
  -- NULL-proof: a missing field is a malformed row, never a passing one.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT coalesce((
       jsonb_typeof(e) = 'object'
       AND e->>'external_driver_id' ~ '^[0-9]{1,18}$'
       AND e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld', 'bargeld')
       AND jsonb_typeof(e->'amount') = 'string'
       AND (e->>'amount' ~ '^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$'
            OR (e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld')
                AND e->>'amount' ~ '^-(0\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\.[0-9]{1,2})?)$'))
       AND e->>'date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'week' ~ '^[1-5]$'
       AND length(coalesce(e->>'description', '')) BETWEEN 1 AND 200
       AND (e->'trip_count' IS NULL OR jsonb_typeof(e->'trip_count') = 'null'
            OR e->>'trip_count' ~ '^[0-9]{1,9}$')), false)
  ) THEN
    RAISE EXCEPTION 'a row is malformed' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT (p_reported @> jsonb_build_array(e->>'external_driver_id'))
  ) OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     GROUP BY e->>'external_driver_id', e->>'type' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'rows and reported drivers disagree' USING ERRCODE = '22023';
  END IF;

  BEGIN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE (e->>'period_start')::date IS DISTINCT FROM p_day
          OR (e->>'period_end')::date   IS DISTINCT FROM p_day
          OR (e->>'date')::date         IS DISTINCT FROM p_day
    ) THEN
      RAISE EXCEPTION 'a row is not the staged day' USING ERRCODE = '22023';
    END IF;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'a date is not a date' USING ERRCODE = '22023';
  END;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'finished'); END IF;
  IF v_plan.oldest_day IS NULL OR p_day < v_plan.oldest_day OR p_day > v_plan.stage_end THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'out_of_range');
  END IF;
  -- 20261201120000: a day of an applied week is never staged again, and the
  -- attempt is counted (restaged_in_applied_week).
  UPDATE app_private.uber_history_weeks w
     SET restaged_after_apply = w.restaged_after_apply + 1
   WHERE w.company_id = p_company
     AND w.monday = date_trunc('week', p_day::timestamp)::date
     AND w.applied_at IS NOT NULL;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_applied');
  END IF;

  INSERT INTO app_private.uber_history_days (company_id, day, rows, reported, unmatched, pulled_at, complete)
  VALUES (p_company, p_day, p_rows, p_reported, p_unmatched, now(), p_complete)
  ON CONFLICT (company_id, day) DO UPDATE
     SET rows = EXCLUDED.rows, reported = EXCLUDED.reported, unmatched = EXCLUDED.unmatched,
         pulled_at = EXCLUDED.pulled_at, complete = EXCLUDED.complete;

  RETURN jsonb_build_object(
    'ok', true, 'day', p_day,
    'days_staged', app_private.uber_history_staged_count(p_company),
    'days_total', v_plan.stage_end - v_plan.oldest_day + 1);
END $fn$;

-- 20261130120000's gates, unchanged; then the next week is chosen from the
-- weeks rather than counted on from the last one, applied only as approved,
-- and the round ends in the same call as its last week.
CREATE OR REPLACE FUNCTION public.uber_history_apply_week(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan     app_private.uber_history_plans%ROWTYPE;
  v_snap     app_private.uber_history_weeks%ROWTYPE;
  v_monday   date;
  v_week     jsonb;
  v_outcome  text;
  v_finished boolean := false;
  v_reopened boolean := false;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  -- The key every income writer of the company takes (the button's import, the
  -- morning sync), so none of them interleaves with a week being rebuilt.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || p_company::text, 0));

  -- Read AFTER the lock: two runs can never apply the same week twice.
  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'no_plan'); END IF;
  IF v_plan.measured_at IS NULL THEN RETURN jsonb_build_object('ok', false, 'reason', 'not_measured'); END IF;
  IF v_plan.finished_at IS NOT NULL OR v_plan.oldest_day IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'finished');
  END IF;
  IF app_private.uber_history_staged_count(p_company) < v_plan.stage_end - v_plan.oldest_day + 1 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_staged');
  END IF;
  IF v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_approved');
  END IF;
  IF NOT app_private.uber_history_eligible(p_company) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'company_not_eligible');
  END IF;

  v_monday := app_private.uber_history_next_week(p_company);
  IF v_monday IS NOT NULL THEN
    SELECT * INTO v_snap FROM app_private.uber_history_weeks w
     WHERE w.company_id = p_company AND w.monday = v_monday;

    -- The week is written, and then compared: the hash is of the very figures
    -- the write was computed from. A week that moves but not as approved is
    -- rolled back whole, so nothing is deleted or written for it.
    BEGIN
      v_week := app_private.uber_history_week(p_company, v_monday, true);
      IF NOT app_private.uber_history_week_moves(v_week) THEN
        v_outcome := 'nothing';
      ELSIF v_plan.had_uber_rows
            AND NOT coalesce(v_snap.approval_id = v_plan.approval_id
                             AND v_snap.approved_moves
                             AND v_snap.approved_hash = app_private.uber_history_week_hash(p_company, v_week),
                             false) THEN
        RAISE EXCEPTION 'the week changed since it was approved' USING ERRCODE = 'UH001';
      ELSE
        v_outcome := 'applied';
      END IF;
    EXCEPTION
      WHEN SQLSTATE 'UH001' THEN
        v_outcome := 'held';
    END;

    INSERT INTO app_private.uber_history_weeks AS w (company_id, monday, examined_at, applied_at, held_reason)
    VALUES (p_company, v_monday, now(),
            CASE WHEN v_outcome = 'applied' THEN now() END,
            CASE WHEN v_outcome = 'held' THEN 'changed_since_approval' END)
    ON CONFLICT (company_id, monday) DO UPDATE
       SET examined_at = EXCLUDED.examined_at, applied_at = EXCLUDED.applied_at,
           held_reason = EXCLUDED.held_reason;

    UPDATE app_private.uber_history_plans p
       SET applied_through = greatest(coalesce(p.applied_through, v_monday), v_monday)
     WHERE p.company_id = p_company;
  END IF;

  -- The round ends with its last week: finished, or back to the yes when a
  -- week moved but not as approved. The approval is closed, never erased.
  IF app_private.uber_history_next_week(p_company) IS NULL THEN
    IF EXISTS (SELECT 1 FROM app_private.uber_history_weeks w
                WHERE w.company_id = p_company AND w.held_reason IS NOT NULL) THEN
      UPDATE app_private.uber_history_approvals a
         SET closed_at = now(), closed_reason = 'reopened'
       WHERE a.id = v_plan.approval_id AND a.closed_at IS NULL;
      UPDATE app_private.uber_history_plans p
         SET approved_at = NULL, approval_note = NULL, approved_by = NULL, approval_id = NULL
       WHERE p.company_id = p_company;
      v_reopened := true;
    ELSE
      UPDATE app_private.uber_history_plans p SET finished_at = now() WHERE p.company_id = p_company;
      UPDATE app_private.uber_history_approvals a
         SET closed_at = now(), closed_reason = 'finished'
       WHERE a.id = v_plan.approval_id AND a.closed_at IS NULL;
      v_finished := true;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true, 'monday', v_monday, 'outcome', v_outcome,
    'finished', v_finished, 'reopened', v_reopened, 'week', v_week);
END $fn$;

-- --- 9. The report, restated -------------------------------------------------------

-- 20261201100000's body, character for character, with the weeks read as every
-- week not applied (rather than every week after the last applied one) and
-- five figures added after 'days_incomplete'. Counts and cents only.
CREATE OR REPLACE FUNCTION public.uber_history_report(p_company uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan    app_private.uber_history_plans%ROWTYPE;
  v_total   integer;
  v_staged  integer;
  v_phase   text;
  v_lo      date;
  v_hi      date;
  v_monday  date;
  v_week    jsonb;
  v_weeks   jsonb := '[]'::jsonb;
  v_sum     jsonb := NULL;
  v_drop    bigint := 0;
BEGIN
  IF p_company IS NULL THEN
    RAISE EXCEPTION 'a company is required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', true, 'planned', false); END IF;

  v_total  := CASE WHEN v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL THEN 0
                   ELSE v_plan.stage_end - v_plan.oldest_day + 1 END;
  v_staged := app_private.uber_history_staged_count(p_company);
  v_phase  := CASE
    WHEN v_plan.finished_at IS NOT NULL THEN 'done'
    WHEN v_plan.measured_at IS NULL THEN 'measure'
    WHEN v_staged < v_total THEN 'stage'
    WHEN v_plan.had_uber_rows AND v_plan.approved_at IS NULL THEN 'wait_approval'
    ELSE 'apply' END;

  IF v_plan.measured_at IS NOT NULL AND v_plan.finished_at IS NULL
     AND v_plan.oldest_day IS NOT NULL AND v_staged >= v_total THEN
    v_monday := v_plan.oldest_day;
    WHILE v_monday <= v_plan.stage_end LOOP
      -- 20261201120000: an applied week is frozen and reported no more.
      IF NOT EXISTS (SELECT 1 FROM app_private.uber_history_weeks w
                      WHERE w.company_id = p_company AND w.monday = v_monday AND w.applied_at IS NOT NULL) THEN
        v_week  := app_private.uber_history_week(p_company, v_monday, false);
        v_weeks := v_weeks || jsonb_build_array(v_week);
        v_sum   := app_private.uber_history_add(v_sum, v_week);
        v_drop  := greatest(v_drop, coalesce((v_week->>'largest_drop_cents')::bigint, 0));
      END IF;
      v_monday := v_monday + 7;
    END LOOP;
    -- The largest drop is the largest of the weeks', not their sum.
    IF v_sum IS NOT NULL THEN v_sum := jsonb_set(v_sum, '{largest_drop_cents}', to_jsonb(v_drop)); END IF;
  END IF;

  -- Rows are sorted by where their first day lies. With no measured range
  -- everything counts as before it: nothing of it will be touched.
  v_lo := coalesce(v_plan.oldest_day, 'infinity'::date);
  v_hi := coalesce(v_plan.stage_end, '-infinity'::date);

  RETURN jsonb_build_object(
    'ok', true, 'planned', true,
    'phase', v_phase,
    'had_uber_rows', v_plan.had_uber_rows,
    'approved', v_plan.approved_at IS NOT NULL,
    'approved_at', v_plan.approved_at,
    'measured_at', v_plan.measured_at,
    'oldest_day', v_plan.oldest_day,
    'stage_end', v_plan.stage_end,
    'reachable_from', (SELECT min(d.day) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_total', v_total,
    'days_staged', v_staged,
    'days_with_data', (SELECT count(*) FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0),
    'days_incomplete', (SELECT count(*) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company AND NOT d.complete),
    -- 20261201120000: the re-asks due now (moves with the clock, so the
    -- fingerprint leaves it out), the weeks frozen, the weeks held because they
    -- moved but not as approved, and the re-stages refused in a frozen week.
    'days_reask_due', (SELECT count(*) FROM app_private.uber_history_reask_days(p_company)),
    'weeks_applied', (SELECT count(*) FROM app_private.uber_history_weeks w
                       WHERE w.company_id = p_company AND w.applied_at IS NOT NULL),
    'weeks_changed_since_approval', (SELECT count(*) FROM app_private.uber_history_weeks w
                                      WHERE w.company_id = p_company AND w.held_reason IS NOT NULL),
    'days_restaged_in_applied_week', (SELECT coalesce(sum(w.restaged_after_apply), 0) FROM app_private.uber_history_weeks w
                                       WHERE w.company_id = p_company),
    'approvals_before', (SELECT count(*) FROM app_private.uber_history_approvals a
                          WHERE a.company_id = p_company AND a.closed_at IS NOT NULL),
    'unmatched_total', (SELECT coalesce(sum(d.unmatched), 0) FROM app_private.uber_history_days d
                         WHERE d.company_id = p_company),
    'stored', (SELECT jsonb_build_object(
        'before_oldest', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start < v_lo),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start < v_lo)),
        'in_range', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start BETWEEN v_lo AND v_hi)),
        'after_stage_end', jsonb_build_object(
          'day_rows',       count(*) FILTER (WHERE i.source_period_start = i.source_period_end AND i.source_period_start > v_hi),
          'multi_day_rows', count(*) FILTER (WHERE i.source_period_start <> i.source_period_end AND i.source_period_start > v_hi)))
        FROM public.income i WHERE i.company_id = p_company AND i.source = 'uber'),
    'hand_typed_in_range', (SELECT count(*) FROM public.income h
                             WHERE h.company_id = p_company AND h.source IS NULL
                               AND h.date BETWEEN v_lo AND v_hi),
    'hand_copies', app_private.uber_history_hand_line(v_sum->'hand_copies'),
    'hand_copy_rows', coalesce((v_sum #>> '{hand_copies,rows}')::bigint, 0),
    'hand_copy_cents', coalesce((v_sum #>> '{hand_copies,total_cents}')::bigint, 0),
    'hand_held', coalesce(v_sum->'hand_held', '{}'::jsonb),
    'hand_held_rows', (SELECT coalesce(sum((e.value->>'rows')::bigint), 0)
                         FROM jsonb_each(coalesce(v_sum->'hand_held', '{}'::jsonb)) e),
    -- 20261201100000: flat numbers for the edge's report.
    'multi_day_held_sum_differs', coalesce((v_sum #>> '{multi_day_kept,sum_differs}')::bigint, 0),
    'sum_differs_stored_cents', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                                   FROM jsonb_each(coalesce(v_sum->'cents_sum_differs_stored', '{}'::jsonb)) e),
    'sum_differs_uber_cents', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                                 FROM jsonb_each(coalesce(v_sum->'cents_sum_differs_uber', '{}'::jsonb)) e),
    'changed_driver_days', coalesce((v_sum->>'changed_days')::bigint, 0),
    'changed_cents_before', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                               FROM jsonb_each(coalesce(v_sum->'cents_changed_before', '{}'::jsonb)) e),
    'changed_cents_after', (SELECT coalesce(sum((e.value #>> '{}')::numeric), 0)::bigint
                              FROM jsonb_each(coalesce(v_sum->'cents_changed_after', '{}'::jsonb)) e),
    'largest_drop_cents', v_drop,
    'driver_days_kept_reported_empty', coalesce((v_sum->>'driver_days_kept_reported_empty')::bigint, 0),
    'driver_days_kept_type_missing', coalesce((v_sum->>'driver_days_kept_type_missing')::bigint, 0),
    'preview', v_sum,
    'weeks', v_weeks);
END $fn$;

-- --- 10. The administrator's view and yes, restated --------------------------------------

-- 20261201100000's view with two counts added: the weeks held because they
-- moved but not as approved, and the earlier approvals. Counts only.
CREATE OR REPLACE FUNCTION app_private.uber_history_company_view(p_report jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_pre  jsonb := coalesce(p_report->'preview', '{}'::jsonb);
  v_kept jsonb := coalesce(v_pre->'multi_day_kept', '{}'::jsonb);
BEGIN
  RETURN jsonb_build_object(
    'from', p_report->>'oldest_day',
    'to', p_report->>'stage_end',
    'days_total', coalesce((p_report->>'days_total')::bigint, 0),
    'days_incomplete', coalesce((p_report->>'days_incomplete')::bigint, 0),
    'weeks_changed_since_approval', coalesce((p_report->>'weeks_changed_since_approval')::bigint, 0),
    'approvals_before', coalesce((p_report->>'approvals_before')::bigint, 0),
    'replaced', jsonb_build_object(
      'weekly_rows', coalesce((v_pre->>'multi_day_converted')::bigint, 0),
      'rows_deleted', coalesce((v_pre->>'rows_deleted')::bigint, 0),
      'rows_inserted', coalesce((v_pre->>'rows_inserted')::bigint, 0),
      'cents_deleted', app_private.uber_history_sum_values(v_pre->'cents_deleted'),
      'cents_inserted', app_private.uber_history_sum_values(v_pre->'cents_inserted')),
    'held_weekly_rows', jsonb_build_object(
      'sum_differs', coalesce((v_kept->>'sum_differs')::bigint, 0),
      'span_not_staged', coalesce((v_kept->>'span_not_staged')::bigint, 0),
      'before_reachable', coalesce((v_kept->>'before_reachable')::bigint, 0),
      'not_reported', coalesce((v_kept->>'not_reported')::bigint, 0),
      'manual_rows', coalesce((v_kept->>'manual_rows')::bigint, 0),
      'not_linked', coalesce((v_kept->>'not_linked')::bigint, 0)),
    'sum_differs', jsonb_build_object(
      'stored_cents', coalesce((p_report->>'sum_differs_stored_cents')::bigint, 0),
      'uber_cents', coalesce((p_report->>'sum_differs_uber_cents')::bigint, 0)),
    'changed_days', jsonb_build_object(
      'count', coalesce((p_report->>'changed_driver_days')::bigint, 0),
      'cents_before', coalesce((p_report->>'changed_cents_before')::bigint, 0),
      'cents_after', coalesce((p_report->>'changed_cents_after')::bigint, 0),
      'largest_drop_cents', coalesce((p_report->>'largest_drop_cents')::bigint, 0)),
    'kept_reported_empty', coalesce((p_report->>'driver_days_kept_reported_empty')::bigint, 0),
    'kept_type_missing', coalesce((p_report->>'driver_days_kept_type_missing')::bigint, 0),
    'hand_copies', jsonb_build_object(
      'rows', coalesce((p_report->>'hand_copy_rows')::bigint, 0),
      'cents', coalesce((p_report->>'hand_copy_cents')::bigint, 0)),
    'hand_held', (
      SELECT jsonb_object_agg(k.cls, jsonb_build_object(
               'rows', coalesce((p_report #>> ARRAY['hand_held', k.cls, 'rows'])::bigint, 0),
               'cents', coalesce((p_report #>> ARRAY['hand_held', k.cls, 'cents'])::bigint, 0)))
        FROM unnest(ARRAY['week_not_whole', 'no_uber', 'not_linked', 'name_shared', 'typed_twice',
                          'differs', 'mixed_week', 'not_rebuilt', 'copy_needs_approval']) k(cls)),
    'weeks', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'monday', w->>'monday',
               'replaced_weekly_rows', coalesce((w->>'multi_day_converted')::bigint, 0),
               'held_weekly_rows', app_private.uber_history_sum_values(w->'multi_day_kept'),
               'changed_days', coalesce((w->>'changed_days')::bigint, 0),
               'days_incomplete', coalesce((w->>'days_incomplete')::bigint, 0),
               'hand_copy_rows', coalesce((w #>> '{hand_copies,rows}')::bigint, 0),
               'hand_held_rows', coalesce((SELECT sum((h.value->>'rows')::bigint)
                                             FROM jsonb_each(coalesce(w->'hand_held', '{}'::jsonb)) h), 0))
               ORDER BY w->>'monday'), '[]'::jsonb)
        FROM jsonb_array_elements(coalesce(p_report->'weeks', '[]'::jsonb)) w));
END $fn$;

-- 20261201100000's body, character for character, with the yes recorded per
-- week through uber_history_record_approval instead of three columns.
CREATE OR REPLACE FUNCTION public.uber_history_company_approve(p_report_fingerprint text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  c_note    CONSTANT text := 'Approved by the company administrator in the app';
  v_company uuid := public.get_active_company_id();
  v_caller  uuid := auth.uid();
  v_report  jsonb;
  v_found   uuid;
  v_id      bigint;
BEGIN
  IF v_company IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.user_profiles up
        WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'platform_session_not_allowed');
  END IF;
  IF v_company IS NULL OR NOT coalesce(public.is_company_admin(), false) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  -- The apply and the morning writer take this key too, so no Uber row moves
  -- between the report recomputed below and the yes.
  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_company::text, 0));

  SELECT p.company_id INTO v_found FROM app_private.uber_history_plans p
   WHERE p.company_id = v_company FOR UPDATE;
  IF v_found IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_waiting');
  END IF;

  v_report := public.uber_history_report(v_company);
  IF (v_report->>'phase') IS DISTINCT FROM 'wait_approval' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_waiting');
  END IF;
  IF p_report_fingerprint IS DISTINCT FROM app_private.uber_history_fingerprint(v_company, v_report) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'report_changed');
  END IF;

  -- 20261201120000: one hash per week of the report just compared, so each
  -- week applies only as it was seen; the history keeps every earlier yes.
  v_id := app_private.uber_history_record_approval(
    v_company, v_report, c_note, v_caller, p_report_fingerprint);

  PERFORM app_private.audit_write(
    'write', 'uber_history.company_approve', 'ok', v_company, 'uber_history_plan', v_company::text,
    NULL,
    jsonb_build_object('fingerprint', p_report_fingerprint, 'approval_id', v_id,
                       'view', app_private.uber_history_company_view(v_report) - 'weeks'));
  RETURN jsonb_build_object('ok', true, 'reason', 'approved');
END $fn$;

-- --- 11. Who may call what -------------------------------------------------------------

DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_state(uuid)',
    'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
    'public.uber_history_apply_week(uuid)',
    'public.uber_history_report(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);
  END LOOP;
  EXECUTE 'REVOKE ALL ON FUNCTION public.uber_history_company_approve(text) FROM PUBLIC, anon, authenticated, service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.uber_history_company_approve(text) TO authenticated';
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_reask_delay()',
    'app_private.uber_history_stage_batch()',
    'app_private.uber_history_week_hash(uuid, jsonb)',
    'app_private.uber_history_week_moves(jsonb)',
    'app_private.uber_history_reask_days(uuid)',
    'app_private.uber_history_next_week(uuid)',
    'app_private.uber_history_record_approval(uuid, jsonb, text, uuid, text)',
    'app_private.uber_history_fingerprint(uuid, jsonb)',
    'app_private.uber_history_company_view(jsonb)',
    'app_private.uber_history_approve(uuid, text)',
    'app_private.uber_history_backfill_approval(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

COMMENT ON TABLE app_private.uber_history_approvals IS
  'Every yes to an Uber history rebuild, kept: who, when, the fingerprint, how many weeks, and how it closed (finished, reopened, superseded). 20261201120000.';
COMMENT ON TABLE app_private.uber_history_weeks IS
  'Per week of an Uber history plan: the hash of the slice the yes approved, whether it was held as changed_since_approval, when it was examined and applied (frozen), and re-stages refused after. 20261201120000.';
COMMENT ON FUNCTION public.uber_history_apply_week(uuid) IS
  'Examines the next week: applies it only as approved (the hash of its slice), holds it otherwise with nothing written, and ends the round finished or back to wait_approval. service_role only. 20261201120000.';

-- --- 12. Self-check: a release that loses a wall does not ship ------------------------

DO $check$
DECLARE
  v_sig  text;
  v_src  text;
  v_c1   uuid := 'c0000000-0000-4000-8000-0000000000f1';
  v_c2   uuid := 'c0000000-0000-4000-8000-0000000000f2';
  v_w    jsonb := '{"monday":"2026-01-05","rows_deleted":0,"rows_inserted":0,"hand_copies":{"rows":0}}'::jsonb;
BEGIN
  -- 1. The constants, which the edge mirrors.
  IF app_private.uber_history_reask_delay() IS DISTINCT FROM interval '1 hour'
     OR app_private.uber_history_stage_batch() IS DISTINCT FROM 30 THEN
    RAISE EXCEPTION 'reask self-check 1: the delay or the batch moved';
  END IF;

  -- 2. No API role reaches the two tables, the sequence or a helper.
  FOREACH v_sig IN ARRAY ARRAY['app_private.uber_history_approvals', 'app_private.uber_history_weeks'] LOOP
    IF has_table_privilege('anon', v_sig, 'SELECT') OR has_table_privilege('authenticated', v_sig, 'SELECT')
       OR has_table_privilege('service_role', v_sig, 'SELECT')
       OR has_table_privilege('service_role', v_sig, 'INSERT')
       OR has_table_privilege('service_role', v_sig, 'UPDATE') THEN
      RAISE EXCEPTION 'reask self-check 2: % is reachable by an API role', v_sig;
    END IF;
  END LOOP;
  IF has_sequence_privilege('service_role', 'app_private.uber_history_approvals_id_seq', 'USAGE') THEN
    RAISE EXCEPTION 'reask self-check 2: the approvals sequence is reachable';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_week_hash(uuid, jsonb)', 'app_private.uber_history_week_moves(jsonb)',
    'app_private.uber_history_reask_days(uuid)', 'app_private.uber_history_next_week(uuid)',
    'app_private.uber_history_record_approval(uuid, jsonb, text, uuid, text)',
    'app_private.uber_history_backfill_approval(uuid)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'reask self-check 2: % is executable by an API role', v_sig;
    END IF;
  END LOOP;

  -- 3. The job's four functions stay service_role only, the yes authenticated only.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_state(uuid)', 'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
    'public.uber_history_apply_week(uuid)', 'public.uber_history_report(uuid)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'reask self-check 3: % is not service_role only', v_sig;
    END IF;
  END LOOP;
  IF has_function_privilege('anon', 'public.uber_history_company_approve(text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.uber_history_company_approve(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.uber_history_company_approve(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'reask self-check 3: the yes is not authenticated only';
  END IF;

  -- 4. The re-ask: the delay, the frozen week, never a finished plan; offered
  --    in every phase that stages, new days first, inside the batch.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('app_private.uber_history_reask_days(uuid)'));
  IF strpos(v_src, 'NOT d.complete') = 0
     OR strpos(v_src, 'd.pulled_at <= now() - app_private.uber_history_reask_delay()') = 0
     OR strpos(v_src, 'w.applied_at IS NOT NULL') = 0
     OR strpos(v_src, 'p.finished_at IS NULL') = 0 THEN
    RAISE EXCEPTION 'reask self-check 4: the re-ask lost its delay, its frozen week or its finished plan';
  END IF;
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_history_state(uuid)'));
  IF strpos(v_src, 'v_phase IN (''stage'', ''wait_approval'', ''apply'')') = 0
     OR strpos(v_src, 'ORDER BY b.k, b.d') = 0
     OR strpos(v_src, 'LIMIT app_private.uber_history_stage_batch()') = 0
     OR strpos(v_src, 'app_private.uber_history_reask_days(p_company)') = 0 THEN
    RAISE EXCEPTION 'reask self-check 4: the state lost the re-ask, its order or its batch';
  END IF;

  -- 5. A day of an applied week is refused and counted; the upsert stands.
  v_src := (SELECT p.prosrc FROM pg_proc p
             WHERE p.oid = to_regprocedure('public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)'));
  IF strpos(v_src, 'restaged_after_apply = w.restaged_after_apply + 1') = 0
     OR strpos(v_src, '''already_applied''') = 0
     OR strpos(v_src, 'pulled_at = EXCLUDED.pulled_at, complete = EXCLUDED.complete') = 0 THEN
    RAISE EXCEPTION 'reask self-check 5: the stage lost its frozen-week refusal or its replacing upsert';
  END IF;

  -- 6. The apply: written then compared, rolled back on a difference, held,
  --    and the round ends reopened or finished, the approval closed.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_history_apply_week(uuid)'));
  IF strpos(v_src, 'v_snap.approval_id = v_plan.approval_id') = 0
     OR strpos(v_src, 'AND v_snap.approved_moves') = 0
     OR strpos(v_src, 'v_snap.approved_hash = app_private.uber_history_week_hash(p_company, v_week)') = 0
     OR strpos(v_src, 'USING ERRCODE = ''UH001''') = 0
     OR strpos(v_src, 'WHEN SQLSTATE ''UH001''') = 0
     OR strpos(v_src, '''changed_since_approval''') = 0
     OR strpos(v_src, 'closed_reason = ''reopened''') = 0
     OR strpos(v_src, 'closed_reason = ''finished''') = 0
     OR strpos(v_src, 'pg_advisory_xact_lock') = 0
     OR strpos(v_src, 'pg_advisory_xact_lock') > strpos(v_src, 'FOR UPDATE') THEN
    RAISE EXCEPTION 'reask self-check 6: the apply lost a wall';
  END IF;

  -- 7. The yes is recorded per week, by both doors, and clears a hold.
  v_src := (SELECT p.prosrc FROM pg_proc p
             WHERE p.oid = to_regprocedure('app_private.uber_history_record_approval(uuid, jsonb, text, uuid, text)'));
  IF strpos(v_src, 'held_reason = NULL, examined_at = NULL') = 0
     OR strpos(v_src, 'WHERE app_private.uber_history_weeks.applied_at IS NULL') = 0
     OR strpos(v_src, 'app_private.uber_history_week_hash(p_company, w)') = 0 THEN
    RAISE EXCEPTION 'reask self-check 7: the record of a yes lost a rule';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['public.uber_history_company_approve(text)', 'app_private.uber_history_approve(uuid, text)'] LOOP
    v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig));
    IF strpos(v_src, 'app_private.uber_history_record_approval(') = 0
       OR strpos(v_src, 'pg_advisory_xact_lock') = 0
       OR strpos(v_src, 'pg_advisory_xact_lock') > strpos(v_src, 'FOR UPDATE') THEN
      RAISE EXCEPTION 'reask self-check 7: % does not record the yes per week under the lock', v_sig;
    END IF;
  END LOOP;
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_history_company_approve(text)'));
  IF strpos(v_src, '''report_changed''') = 0 OR strpos(v_src, 'platform_session_not_allowed') = 0
     OR strpos(v_src, 'platform_session_not_allowed') > strpos(v_src, 'is_company_admin()')
     OR strpos(v_src, '''uber_history.company_approve''') = 0 THEN
    RAISE EXCEPTION 'reask self-check 7: the administrator''s yes lost a wall of 20261201100000';
  END IF;

  -- 8. The pure helpers: a hash is stable, specific and 64 hex; a week that
  --    moves nothing reads as such, and a figure missing reads as moving.
  IF app_private.uber_history_week_hash(v_c1, v_w) !~ '^[0-9a-f]{64}$'
     OR app_private.uber_history_week_hash(v_c1, v_w) IS DISTINCT FROM app_private.uber_history_week_hash(v_c1, v_w)
     OR app_private.uber_history_week_hash(v_c1, v_w) = app_private.uber_history_week_hash(v_c2, v_w)
     OR app_private.uber_history_week_hash(v_c1, v_w) = app_private.uber_history_week_hash(v_c1, v_w || '{"rows_deleted":1}') THEN
    RAISE EXCEPTION 'reask self-check 8: the week hash is not stable and specific';
  END IF;
  IF app_private.uber_history_week_moves(v_w) IS DISTINCT FROM false
     OR app_private.uber_history_week_moves(v_w || '{"rows_deleted":1}') IS DISTINCT FROM true
     OR app_private.uber_history_week_moves(v_w || '{"rows_inserted":2}') IS DISTINCT FROM true
     OR app_private.uber_history_week_moves(v_w || '{"hand_copies":{"rows":1}}') IS DISTINCT FROM true
     OR app_private.uber_history_week_moves(v_w - 'rows_deleted') IS DISTINCT FROM true
     OR app_private.uber_history_week_moves(v_w || '{"rows_inserted":"0"}') IS DISTINCT FROM true
     OR app_private.uber_history_week_moves('{}'::jsonb) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'reask self-check 8: the moves rule is wrong or not fail-closed';
  END IF;

  -- 9. The fingerprint leaves out only the clock's figure.
  IF app_private.uber_history_fingerprint(v_c1, '{"a":1,"days_reask_due":1}'::jsonb)
       IS DISTINCT FROM app_private.uber_history_fingerprint(v_c1, '{"a":1,"days_reask_due":7}'::jsonb)
     OR app_private.uber_history_fingerprint(v_c1, '{"a":1}'::jsonb)
       = app_private.uber_history_fingerprint(v_c1, '{"a":2}'::jsonb)
     OR app_private.uber_history_fingerprint(v_c1, '{"a":1}'::jsonb)
       = app_private.uber_history_fingerprint(v_c2, '{"a":1}'::jsonb) THEN
    RAISE EXCEPTION 'reask self-check 9: the fingerprint is not what it must be';
  END IF;

  -- 10. The constraints that keep the record whole.
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'app_private.uber_history_weeks'::regclass
        AND conname IN ('uber_history_weeks_snapshot_whole', 'uber_history_weeks_held_not_applied',
                        'uber_history_weeks_restaged', 'uber_history_weeks_applied_examined')) <> 4
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'app_private.uber_history_plans'::regclass
                     AND conname = 'uber_history_plans_approval_id_pair')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'app_private'
                     AND indexname = 'uber_history_approvals_one_open') THEN
    RAISE EXCEPTION 'reask self-check 10: a constraint of the record is missing';
  END IF;

  -- 11. The view keeps every key of 20261201100000 and adds the two counts.
  IF NOT (app_private.uber_history_company_view('{}'::jsonb)
          ?& ARRAY['from','to','days_total','days_incomplete','replaced','held_weekly_rows','sum_differs',
                   'changed_days','kept_reported_empty','kept_type_missing','hand_copies','hand_held','weeks',
                   'weeks_changed_since_approval','approvals_before']) THEN
    RAISE EXCEPTION 'reask self-check 11: the view lost a key';
  END IF;

  RAISE NOTICE 'uber history re-ask self-check: passed';
END
$check$;
