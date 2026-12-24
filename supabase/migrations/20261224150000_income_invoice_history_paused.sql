-- A paused Uber pull no longer opens issuing over an unfinished history rebuild.
--
-- income_invoice_history_state (20261224130000, restated by 20261224140000)
-- answered `none` whenever app_private.uber_history_eligible was false, on the
-- reading that a company no longer pulled has a rebuild that will never run.
-- Past get_active_company_id() that helper is false for two reasons only: the
-- platform paused the company's pull (a uber_pull_schedules row whose enabled
-- is false, written by platform_uber_pull_set_paused and undone by a resume),
-- or no live sealed Reidey credential is left. Neither ends the rebuild:
-- uber_history_state and uber_history_apply_week answer company_not_eligible
-- and leave the plan as it is, only the apply sets finished_at, and the job
-- takes the plan up again once the company is listed again, writing the weeks
-- still unapplied. So during a pause the history_open refusal of
-- income_invoice_issue fell away, and an administrator could issue numbered
-- invoices over weeks the rebuild rewrites after the resume.
--
-- The plan's own state decides now, whatever eligibility says: an unfinished
-- plan answers exactly what it answers for a company that is pulled, and no
-- plan or a finished plan answers none.
--
-- The body is 20261224140000's with that one term and its comment taken out.
-- The owner, SECURITY DEFINER, the settings and the grants are captured before
-- the replace and compared after it. This migration writes no data.

CREATE TEMP TABLE _ihp_before AS
SELECT p.proowner,
       p.prosecdef,
       p.proconfig,
       coalesce(p.proacl::text, '') AS acl
  FROM pg_proc p
 WHERE p.oid = 'public.income_invoice_history_state(date)'::regprocedure;

-- SECURITY DEFINER because the plan lives in app_private. It answers one word
-- about the caller's own company:
--   open     the rebuild still has to write or re-ask a week up to the period
--   waiting  it waits for the administrator's Freigabe (nothing moves yet),
--            or every such week is held until the next one
--   none     no rebuild touches the period
-- The plan decides, never whether the company is pulled right now: a pause or a
-- lost credential stops the job, not the plan, which takes its unapplied weeks
-- up again when the company is listed again.
CREATE OR REPLACE FUNCTION public.income_invoice_history_state(p_to date)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_company uuid := public.get_active_company_id();
  v_plan    record;
  v_pending integer;
  v_unheld  integer;
BEGIN
  IF v_company IS NULL THEN
    RETURN 'none';
  END IF;
  SELECT p.had_uber_rows, p.approved_at, p.measured_at, p.oldest_day, p.stage_end, p.finished_at
    INTO v_plan FROM app_private.uber_history_plans p WHERE p.company_id = v_company;
  IF NOT FOUND OR v_plan.finished_at IS NOT NULL THEN
    -- No rebuild, or one that is over. An unfinished plan holds the period
    -- whether or not the company is pulled right now.
    RETURN 'none';
  END IF;
  IF v_plan.measured_at IS NOT NULL
     AND (v_plan.oldest_day IS NULL OR p_to < v_plan.oldest_day) THEN
    RETURN 'none';
  END IF;
  IF v_plan.measured_at IS NOT NULL THEN
    -- `uber_history_next_week`'s choice, plus the held and the awaiting.
    SELECT count(*), count(*) FILTER (WHERE w.held_reason IS NULL) INTO v_pending, v_unheld
      FROM generate_series(v_plan.oldest_day, least(v_plan.stage_end, p_to), interval '7 days') g(m)
      LEFT JOIN app_private.uber_history_weeks w ON w.company_id = v_company AND w.monday = g.m::date
     WHERE w.monday IS NULL
        OR (w.applied_at IS NULL
            AND (w.held_reason IS NOT NULL OR w.examined_at IS NULL
                 OR EXISTS (SELECT 1 FROM app_private.uber_history_days d
                             WHERE d.company_id = v_company
                               AND d.day BETWEEN g.m::date AND g.m::date + 6
                               AND d.pulled_at > w.examined_at)))
        OR app_private.uber_history_week_awaits_reask(v_company, g.m::date);
    IF v_pending = 0 THEN
      RETURN 'none';
    END IF;
  END IF;
  IF (v_plan.had_uber_rows AND v_plan.approved_at IS NULL) OR v_unheld = 0 THEN
    RETURN 'waiting';
  END IF;
  RETURN 'open';
END;
$$;

-- As 20261224130000 wrote them.
REVOKE ALL ON FUNCTION public.income_invoice_history_state(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.income_invoice_history_state(date) TO authenticated;

-- ─── self-check ─────────────────────────────────────────────────────────────

DO $check$
DECLARE
  c_fn  CONSTANT text := 'public.income_invoice_history_state(date)';
  v_old record;
  v_new record;
BEGIN
  SELECT * INTO v_old FROM _ihp_before;
  IF NOT FOUND THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state was not captured before the replace';
  END IF;
  SELECT p.proowner, p.prosecdef, p.proconfig, coalesce(p.proacl::text, '') AS acl, p.prosrc
    INTO v_new
    FROM pg_proc p
   WHERE p.oid = c_fn::regprocedure;

  -- Compared with what the live function had a moment ago, never with a value
  -- written down here.
  IF v_new.proowner IS DISTINCT FROM v_old.proowner
     OR v_new.prosecdef IS DISTINCT FROM v_old.prosecdef
     OR v_new.proconfig IS DISTINCT FROM v_old.proconfig
     OR v_new.acl IS DISTINCT FROM v_old.acl THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state changed its owner, SECURITY DEFINER, settings or grants';
  END IF;

  IF v_new.prosrc ~* 'uber_history_eligible' THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state still asks whether the company is pulled';
  END IF;
  IF v_new.prosrc !~* 'app_private\.uber_history_plans'
     OR v_new.prosrc !~* 'app_private\.uber_history_weeks'
     OR v_new.prosrc !~* 'app_private\.uber_history_days'
     OR v_new.prosrc !~* 'app_private\.uber_history_week_awaits_reask' THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state no longer reads the plan, its weeks, its days and its re-asks';
  END IF;

  IF v_new.prosecdef IS NOT TRUE
     OR NOT coalesce('search_path=pg_catalog, public' = ANY (v_new.proconfig), false) THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state lost SECURITY DEFINER or its search_path';
  END IF;
  IF has_function_privilege('anon', c_fn, 'EXECUTE')
     OR has_function_privilege('service_role', c_fn, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', c_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '20261224150000 self-check: wrong grant on the history state';
  END IF;

  -- It runs as its owner, which must reach the plan and the re-ask helper.
  IF NOT has_schema_privilege(v_new.proowner, 'app_private', 'USAGE')
     OR NOT has_function_privilege(v_new.proowner,
              'app_private.uber_history_week_awaits_reask(uuid, date)', 'EXECUTE') THEN
    RAISE EXCEPTION '20261224150000 self-check: the history state''s owner cannot reach the rebuild';
  END IF;

  RAISE NOTICE '20261224150000: self-check passed';
END $check$;

DROP TABLE _ihp_before;
