-- ════════════════════════════════════════════════════════════════════════════
--  Uber history: the re-asks take turns and have a limit, and a plan that
--  needs no yes waits for them before it finishes (20261201140000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  A follow-up to 20261201120000, from its review. Only what changes is
--  restated; every other rule of that file stands, and the restated bodies are
--  its own with the lines below added.
--
--  1. The due re-asks take turns. `next_stage_days` listed them oldest DAY
--     first, so with more than a batch (`uber_history_stage_batch()`, 30) due,
--     the oldest days filled the batch every run: a day refused every time kept
--     its place at the front and the days behind it were never asked. They are
--     now ordered by `pulled_at`, oldest first, then by day. A day refused again
--     is staged now, so it goes to the back. Days never staged still come
--     first. The edge (`planStageBatch`) orders the same way.
--
--  2. A day is asked again at most `uber_history_reask_limit()` (24) times.
--     `uber_history_days.reask_count` counts every stage of a day after its
--     first, and a day at the limit is no longer offered. 24 asks at least an
--     hour apart (`uber_history_reask_delay()`) is a whole day of Reidey
--     refusing that one day, which outlasts a rate limit or an outage of a day.
--     Past it the day stays as it was staged, which is what a refused day did
--     before 20261201120000. The limit holds for every plan. A run that never
--     got an answer (a deadline, an abort) stages nothing and counts nothing.
--
--  3. A plan that needs no yes (`had_uber_rows = false`) no longer finishes
--     before it asks again. It applied every week in the run that staged its
--     last day, so a refused day was frozen in an applied week, or the plan
--     finished, before the hour had passed. Now its apply passes over a week
--     that holds an incomplete day still under the limit (the week waits,
--     `uber_history_week_awaits_reask`), and while such a week is left the
--     round neither finishes nor reopens: the apply answers `waiting` and the
--     job comes back on a later run. A day that comes back complete is staged
--     after the week was examined, so the week is examined as any other; a day
--     that reaches the limit stops the week waiting, the week is examined with
--     the day as staged, and the plan finishes as before. A plan that needs the
--     yes is unchanged: it asks again while it waits for the yes, and its weeks
--     apply as approved.
--
--  4. A day never staged in a week already applied is not offered, and counts
--     as settled. It cannot arise through these functions (the apply refuses
--     until every day of the range is staged, and the range is fixed when it is
--     measured), but if it did, `uber_history_day_stage` answered
--     `already_applied` on every run and the plan read as staging for ever.
--
--  Counts only, everywhere: no name, no driver id, no key.

-- --- 1. The limit -------------------------------------------------------------------

-- How many times one incomplete day is asked again. The edge does not hold it:
-- the state offers only days under it.
CREATE OR REPLACE FUNCTION app_private.uber_history_reask_limit()
RETURNS integer
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN 24;
END $fn$;

ALTER TABLE app_private.uber_history_days
  ADD COLUMN IF NOT EXISTS reask_count integer NOT NULL DEFAULT 0;

DO $con$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'app_private.uber_history_days'::regclass
                    AND conname = 'uber_history_days_reask_count') THEN
    ALTER TABLE app_private.uber_history_days
      ADD CONSTRAINT uber_history_days_reask_count CHECK (reask_count >= 0);
  END IF;
END
$con$;

COMMENT ON COLUMN app_private.uber_history_days.reask_count IS
  'How many times the day was staged after its first stage. A day at app_private.uber_history_reask_limit() is not asked again. 20261201140000.';

-- --- 2. The waiting week --------------------------------------------------------------

-- Whether a week of a plan that needs no yes waits for a re-ask: not applied,
-- and holding an incomplete day still under the limit. Never for a plan that
-- needs the yes, nor for a finished one.
CREATE OR REPLACE FUNCTION app_private.uber_history_week_awaits_reask(p_company uuid, p_monday date)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN coalesce((
    SELECT NOT p.had_uber_rows
           AND NOT EXISTS (SELECT 1 FROM app_private.uber_history_weeks w
                            WHERE w.company_id = p_company AND w.monday = p_monday
                              AND w.applied_at IS NOT NULL)
           AND EXISTS (SELECT 1 FROM app_private.uber_history_days d
                        WHERE d.company_id = p_company
                          AND d.day BETWEEN greatest(p_monday, p.oldest_day) AND least(p_monday + 6, p.stage_end)
                          AND NOT d.complete
                          AND d.reask_count < app_private.uber_history_reask_limit())
      FROM app_private.uber_history_plans p
     WHERE p.company_id = p_company AND p.finished_at IS NULL), false);
END $fn$;

-- How many weeks of the plan wait for a re-ask.
CREATE OR REPLACE FUNCTION app_private.uber_history_weeks_awaiting(p_company uuid)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_plan app_private.uber_history_plans%ROWTYPE;
BEGIN
  SELECT * INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = p_company;
  IF NOT FOUND OR v_plan.oldest_day IS NULL OR v_plan.stage_end IS NULL OR v_plan.finished_at IS NOT NULL
     OR v_plan.had_uber_rows THEN
    RETURN 0;
  END IF;
  RETURN (SELECT count(*)::integer
            FROM generate_series(v_plan.oldest_day, v_plan.stage_end, interval '7 days') g(m)
           WHERE app_private.uber_history_week_awaits_reask(p_company, g.m::date));
END $fn$;

-- --- 3. The staged count, restated -----------------------------------------------------

-- 20261130120000's count, with a day of an applied week counted as settled
-- whether or not it was staged (point 4 of the header).
CREATE OR REPLACE FUNCTION app_private.uber_history_staged_count(p_company uuid)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN (SELECT count(*)::integer
            FROM app_private.uber_history_plans p
            CROSS JOIN LATERAL generate_series(p.oldest_day, p.stage_end, interval '1 day') g(d)
           WHERE p.company_id = p_company
             AND (EXISTS (SELECT 1 FROM app_private.uber_history_days x
                           WHERE x.company_id = p_company AND x.day = g.d::date)
                  OR EXISTS (SELECT 1 FROM app_private.uber_history_weeks w
                              WHERE w.company_id = p_company
                                AND w.monday = date_trunc('week', g.d)::date
                                AND w.applied_at IS NOT NULL)));
END $fn$;

-- --- 4. The re-asks and the next week, restated ---------------------------------------

-- 20261201120000's body with the limit added and the order turned: the day
-- staged longest ago first, then by day.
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
       AND d.reask_count < app_private.uber_history_reask_limit()
       AND d.day BETWEEN p.oldest_day AND p.stage_end
       AND d.pulled_at <= now() - app_private.uber_history_reask_delay()
       AND NOT EXISTS (
             SELECT 1 FROM app_private.uber_history_weeks w
              WHERE w.company_id = d.company_id
                AND w.monday = date_trunc('week', d.day::timestamp)::date
                AND w.applied_at IS NOT NULL)
     ORDER BY d.pulled_at, d.day;
END $fn$;

-- 20261201120000's body with a week that waits for a re-ask passed over.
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
     WHERE (w.monday IS NULL
        OR (w.applied_at IS NULL AND w.held_reason IS NULL
            AND (w.examined_at IS NULL
                 OR EXISTS (SELECT 1 FROM app_private.uber_history_days d
                             WHERE d.company_id = p_company
                               AND d.day BETWEEN g.m::date AND g.m::date + 6
                               AND d.pulled_at > w.examined_at))))
       AND NOT app_private.uber_history_week_awaits_reask(p_company, g.m::date)
     ORDER BY g.m
     LIMIT 1);
END $fn$;

-- --- 5. The state, restated ------------------------------------------------------------

-- 20261201120000's body: the re-asks by `pulled_at` then day, a never-staged
-- day of an applied week left out, and `weeks_awaiting_reask` added.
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
                 AND NOT EXISTS (SELECT 1 FROM app_private.uber_history_weeks w
                                  WHERE w.company_id = p_company
                                    AND w.monday = date_trunc('week', (v_plan.oldest_day + n)::timestamp)::date
                                    AND w.applied_at IS NOT NULL)
              UNION ALL
              SELECT r.reask_day, 1, r.reask_pulled_at
                FROM app_private.uber_history_reask_days(p_company) r) b
       ORDER BY b.k, b.at, b.d
       LIMIT app_private.uber_history_stage_batch())
    SELECT coalesce(jsonb_agg(to_jsonb(b.d) ORDER BY b.k, b.at, b.d), '[]'::jsonb),
           coalesce(jsonb_agg(jsonb_build_object('day', b.d, 'pulled_at', b.at) ORDER BY b.at, b.d)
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
    'weeks_awaiting_reask', app_private.uber_history_weeks_awaiting(p_company),
    'next_stage_days', v_next,
    'reask_days', v_reask,
    'next_apply_monday', v_apply,
    'finished', v_plan.finished_at IS NOT NULL);
END $fn$;

-- --- 6. The stage, restated ------------------------------------------------------------

-- 20261201120000's body with every stage after the first counted.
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
         pulled_at = EXCLUDED.pulled_at, complete = EXCLUDED.complete,
         reask_count = app_private.uber_history_days.reask_count + 1;

  RETURN jsonb_build_object(
    'ok', true, 'day', p_day,
    'days_staged', app_private.uber_history_staged_count(p_company),
    'days_total', v_plan.stage_end - v_plan.oldest_day + 1);
END $fn$;

-- --- 7. The apply, restated ------------------------------------------------------------

-- 20261201120000's body: when no week is left to examine and none was held, a
-- week still waiting for a re-ask keeps the plan open (`waiting`).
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
  v_waiting  boolean := false;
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
    ELSIF app_private.uber_history_weeks_awaiting(p_company) > 0 THEN
      -- 20261201140000: a week still waiting for its re-asks; neither
      -- finished nor reopened, the job comes back on a later run.
      v_waiting := true;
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
    'finished', v_finished, 'reopened', v_reopened, 'waiting', v_waiting, 'week', v_week);
END $fn$;

-- --- 8. Who may call what -------------------------------------------------------------

-- The restated functions keep the grants of 20261201120000 and 20261130120000
-- (CREATE OR REPLACE keeps them); the three new helpers are reached by nobody.
DO $grants$
DECLARE
  v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_reask_limit()',
    'app_private.uber_history_week_awaits_reask(uuid, date)',
    'app_private.uber_history_weeks_awaiting(uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);
  END LOOP;
END
$grants$;

COMMENT ON FUNCTION public.uber_history_apply_week(uuid) IS
  'Examines the next week: applies it only as approved (the hash of its slice), holds it otherwise with nothing written, passes over a week of a plan with no yes that waits for a re-ask, and ends the round finished, back to wait_approval, or waiting. service_role only. 20261201140000.';

-- --- 9. Self-check: a release that loses a rule does not ship -------------------------

DO $check$
DECLARE
  v_sig text;
  v_src text;
BEGIN
  -- 1. The constants: the limit, and 20261201120000's two, which the edge mirrors.
  IF app_private.uber_history_reask_limit() IS DISTINCT FROM 24
     OR app_private.uber_history_reask_delay() IS DISTINCT FROM interval '1 hour'
     OR app_private.uber_history_stage_batch() IS DISTINCT FROM 30 THEN
    RAISE EXCEPTION 'reask order self-check 1: a constant moved';
  END IF;

  -- 2. The counter: NOT NULL, 0 by default, never negative.
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = 'app_private.uber_history_days'::regclass AND a.attname = 'reask_count'
                    AND a.attnotnull AND NOT a.attisdropped
                    AND pg_get_expr((SELECT d.adbin FROM pg_attrdef d
                                      WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum), a.attrelid) = '0')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'app_private.uber_history_days'::regclass
                       AND conname = 'uber_history_days_reask_count') THEN
    RAISE EXCEPTION 'reask order self-check 2: the re-ask counter is not what it must be';
  END IF;

  -- 3. No API role reaches a helper; the job's three restated functions stay
  --    service_role only.
  FOREACH v_sig IN ARRAY ARRAY[
    'app_private.uber_history_reask_limit()', 'app_private.uber_history_week_awaits_reask(uuid, date)',
    'app_private.uber_history_weeks_awaiting(uuid)', 'app_private.uber_history_staged_count(uuid)',
    'app_private.uber_history_reask_days(uuid)', 'app_private.uber_history_next_week(uuid)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'reask order self-check 3: % is executable by an API role', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY[
    'public.uber_history_state(uuid)', 'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
    'public.uber_history_apply_week(uuid)'] LOOP
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'reask order self-check 3: % is not service_role only', v_sig;
    END IF;
  END LOOP;

  -- 4. The re-ask: 20261201120000's four walls, the limit, and the turn order.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('app_private.uber_history_reask_days(uuid)'));
  IF strpos(v_src, 'NOT d.complete') = 0
     OR strpos(v_src, 'd.pulled_at <= now() - app_private.uber_history_reask_delay()') = 0
     OR strpos(v_src, 'w.applied_at IS NOT NULL') = 0
     OR strpos(v_src, 'p.finished_at IS NULL') = 0
     OR strpos(v_src, 'd.reask_count < app_private.uber_history_reask_limit()') = 0
     OR strpos(v_src, 'ORDER BY d.pulled_at, d.day') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 4: the re-ask lost a wall, its limit or its order';
  END IF;

  -- 5. The state: the batch in turn order, both aggregates in the same order,
  --    no never-staged day of an applied week, and the waiting count.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('public.uber_history_state(uuid)'));
  IF strpos(v_src, 'v_phase IN (''stage'', ''wait_approval'', ''apply'')') = 0
     OR strpos(v_src, 'ORDER BY b.k, b.at, b.d' || chr(10) || '       LIMIT app_private.uber_history_stage_batch()') = 0
     OR strpos(v_src, 'jsonb_agg(to_jsonb(b.d) ORDER BY b.k, b.at, b.d)') = 0
     OR strpos(v_src, 'ORDER BY b.k, b.d') > 0
     OR strpos(v_src, 'app_private.uber_history_reask_days(p_company)') = 0
     OR strpos(v_src, 'AND w.applied_at IS NOT NULL)') = 0
     OR strpos(v_src, '''weeks_awaiting_reask'', app_private.uber_history_weeks_awaiting(p_company)') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 5: the state lost the turn order, the applied-week guard or the count';
  END IF;

  -- 6. The stage: 20261201120000's frozen week and replacing upsert, and the counter.
  v_src := (SELECT p.prosrc FROM pg_proc p
             WHERE p.oid = to_regprocedure('public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)'));
  IF strpos(v_src, 'restaged_after_apply = w.restaged_after_apply + 1') = 0
     OR strpos(v_src, '''already_applied''') = 0
     OR strpos(v_src, 'pulled_at = EXCLUDED.pulled_at, complete = EXCLUDED.complete') = 0
     OR strpos(v_src, 'reask_count = app_private.uber_history_days.reask_count + 1') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 6: the stage lost a rule or its counter';
  END IF;

  -- 7. The next week passes over a waiting week; the waiting week is a plan
  --    with no yes, unfinished, not applied, holding a day under the limit.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('app_private.uber_history_next_week(uuid)'));
  IF strpos(v_src, 'AND NOT app_private.uber_history_week_awaits_reask(p_company, g.m::date)') = 0
     OR strpos(v_src, 'w.applied_at IS NULL AND w.held_reason IS NULL') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 7: the next week does not pass over a waiting week';
  END IF;
  v_src := (SELECT p.prosrc FROM pg_proc p
             WHERE p.oid = to_regprocedure('app_private.uber_history_week_awaits_reask(uuid, date)'));
  IF strpos(v_src, 'NOT p.had_uber_rows') = 0 OR strpos(v_src, 'p.finished_at IS NULL') = 0
     OR strpos(v_src, 'w.applied_at IS NOT NULL') = 0 OR strpos(v_src, 'NOT d.complete') = 0
     OR strpos(v_src, 'd.reask_count < app_private.uber_history_reask_limit()') = 0
     OR strpos(v_src, 'coalesce(') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 7: the waiting week lost a term';
  END IF;

  -- 8. The apply: 20261201120000's walls, and the wait between the hold and
  --    the finish, never before the hold.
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
    RAISE EXCEPTION 'reask order self-check 8: the apply lost a wall of 20261201120000';
  END IF;
  IF strpos(v_src, 'ELSIF app_private.uber_history_weeks_awaiting(p_company) > 0 THEN') = 0
     OR strpos(v_src, 'ELSIF app_private.uber_history_weeks_awaiting(p_company) > 0 THEN')
          < strpos(v_src, 'closed_reason = ''reopened''')
     OR strpos(v_src, 'ELSIF app_private.uber_history_weeks_awaiting(p_company) > 0 THEN')
          > strpos(v_src, 'SET finished_at = now()')
     OR strpos(v_src, '''waiting'', v_waiting') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 8: the apply does not wait between the hold and the finish';
  END IF;

  -- 9. A day of an applied week counts as settled.
  v_src := (SELECT p.prosrc FROM pg_proc p WHERE p.oid = to_regprocedure('app_private.uber_history_staged_count(uuid)'));
  IF strpos(v_src, 'w.applied_at IS NOT NULL') = 0 OR strpos(v_src, 'x.day = g.d::date') = 0 THEN
    RAISE EXCEPTION 'reask order self-check 9: the staged count lost a term';
  END IF;
END
$check$;
