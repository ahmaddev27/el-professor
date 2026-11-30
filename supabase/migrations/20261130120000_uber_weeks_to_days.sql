-- ════════════════════════════════════════════════════════════════════════════
--  Uber earnings: a week stored as one multi-day row becomes its day rows
--
--  Owner, 30.11.2026: "it shall have no weeks which have less than 7 days".
--  The old weekly import wrote one row per driver and type for a whole business
--  week, and its first and last piece of a range could be shorter than a week.
--  Every current path writes one-day rows, so the weekly rows are the only ones
--  left that the Umsätze day view cannot place on a day.
--
--  This function swaps them for day rows in ONE transaction. It writes nothing
--  itself: the day rows go through public.income_import_uber(rows, false), so
--  the link check, the overlap refusal, the shape check and the negative-figure
--  rule are that function's, unchanged. Uber's corrected figure wins (owner,
--  14.10.2026), so the answer carries the cents before and after for the screen
--  to list a week whose figures moved.
--
--  ── What the delete may touch ───────────────────────────────────────────────
--
--      company_id = get_active_company_id()      -- the function's own value
--      source = 'uber'                           -- a constant; NULL never equals it
--      source_period_start <> source_period_end  -- multi-day rows only, never a day row
--      source_period_start >= p_from AND source_period_end <= p_to
--      source_driver_key IN the payload's driver keys
--
--  A hand-typed row has source NULL and cannot match. Do not add an OR branch,
--  a COALESCE or a second delete; the self-check below fails a release that does.
--
--  ── Refusals ────────────────────────────────────────────────────────────────
--
--  The inner import RAISES on every refusal (overlap 23505, unlinked key 22023,
--  malformed row 22023). This function does not catch it, so the exception
--  aborts the statement and the delete above it goes with it: a week is either
--  fully converted or untouched. Delete first, insert second, as the replace
--  mode of 20261014100000 does.
-- ════════════════════════════════════════════════════════════════════════════

CREATE FUNCTION public.income_import_uber_split_week(p_from date, p_to date, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_source CONSTANT text := 'uber';
  v_company  uuid := public.get_active_company_id();
  v_member   uuid;
  v_deleted  integer;
  v_before   jsonb;
  v_after    jsonb;
  v_result   jsonb;
BEGIN
  IF v_company IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  SELECT up.company_id INTO v_member
    FROM public.user_profiles up WHERE up.user_id = auth.uid();
  IF v_member IS DISTINCT FROM v_company THEN
    RAISE EXCEPTION 'a platform session imports nothing'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;

  IF NOT public.current_role_permits('income', true) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  -- Both ends inside ONE Monday-to-Sunday week.
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to OR p_to - p_from > 6
     OR date_trunc('week', p_from::timestamp) <> date_trunc('week', p_to::timestamp) THEN
    RAISE EXCEPTION 'the span is not inside one week' USING ERRCODE = '22023', HINT = 'invalid_period';
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array'
     OR jsonb_array_length(p_rows) = 0 OR jsonb_array_length(p_rows) > 2000 THEN
    RAISE EXCEPTION 'invalid rows' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  -- Regexes before casts, so a malformed value is a refusal and not a cast error.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_rows) e
     WHERE NOT (
       jsonb_typeof(e) = 'object'
       AND e->>'external_driver_id' ~ '^[0-9]{1,18}$'
       AND e->>'period_start' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       AND e->>'period_end' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     )
  ) THEN
    RAISE EXCEPTION 'a row is malformed' USING ERRCODE = '22023', HINT = 'invalid_request';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_company::text, 0));

  BEGIN
    -- Day rows only, each inside the span.
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e
       WHERE e->>'period_start' <> e->>'period_end'
          OR (e->>'period_start')::date NOT BETWEEN p_from AND p_to
    ) THEN
      RAISE EXCEPTION 'a row is not a day inside the span' USING ERRCODE = '22023', HINT = 'invalid_period';
    END IF;

    WITH gone AS (
      DELETE FROM public.income i
       WHERE i.company_id = v_company
         AND i.source = c_source
         AND i.source_period_start <> i.source_period_end
         AND i.source_period_start >= p_from
         AND i.source_period_end <= p_to
         AND i.source_driver_key IN (SELECT DISTINCT e->>'external_driver_id'
                                       FROM jsonb_array_elements(p_rows) e)
      RETURNING i.type, i.amount
    )
    SELECT (SELECT count(*) FROM gone)::integer,
           (SELECT jsonb_object_agg(t.type, (SELECT coalesce(sum(round(g.amount * 100)), 0)::bigint
                                               FROM gone g WHERE g.type = t.type))
              FROM (VALUES ('umsatz'), ('aktionen'), ('trinkgeld'), ('bargeld')) t(type))
      INTO v_deleted, v_before;
  EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN
      RAISE EXCEPTION 'a date is not a date' USING ERRCODE = '22023', HINT = 'invalid_request';
  END;

  -- Every refusal of the human import raises, and takes the delete with it.
  v_result := public.income_import_uber(p_rows, false);

  SELECT jsonb_object_agg(t.type, (SELECT coalesce(sum(round((e->>'amount')::numeric * 100)), 0)::bigint
                                     FROM jsonb_array_elements(p_rows) e WHERE e->>'type' = t.type))
    INTO v_after
    FROM (VALUES ('umsatz'), ('aktionen'), ('trinkgeld'), ('bargeld')) t(type);

  RETURN jsonb_build_object('ok', true, 'deleted', v_deleted,
                            'inserted', (v_result->>'inserted')::integer,
                            'before', v_before, 'after', v_after);
END;
$$;

COMMENT ON FUNCTION public.income_import_uber_split_week(date, date, jsonb) IS
  'Replaces this company''s multi-day source = uber income rows inside one '
  'business week span, for the payload''s driver keys, by the payload''s one-day '
  'rows, in one transaction. The rows are written by income_import_uber(rows, '
  'false), so every refusal of that import raises and undoes the delete. Never '
  'touches a hand-typed row or a day row. Answers deleted, inserted and the cents '
  'per type before and after. Asks get_active_company_id() and '
  'current_role_permits(income, true), and refuses a platform session.';

REVOKE ALL ON FUNCTION public.income_import_uber_split_week(date, date, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.income_import_uber_split_week(date, date, jsonb) TO authenticated;

-- ─── self-check: a release that loses any of this fails ────────────────────

DO $$
DECLARE
  v_fn  oid := 'public.income_import_uber_split_week(date, date, jsonb)'::regprocedure;
  v_src text;
  v_del text;
BEGIN
  IF NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = v_fn)
     OR NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_fn
                     AND p.proconfig @> ARRAY['search_path=pg_catalog, public']) THEN
    RAISE EXCEPTION 'self-check: income_import_uber_split_week lost SECURITY DEFINER or its pinned search_path';
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE')
     OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = v_fn AND a.grantee = 0)
     OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'self-check: income_import_uber_split_week grants are wrong';
  END IF;

  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = v_fn;
  IF v_src NOT LIKE '%current_role_permits(''income'', true)%'
     OR v_src NOT LIKE '%get_active_company_id()%'
     OR v_src NOT LIKE '%platform_session_not_allowed%'
     OR v_src NOT LIKE '%public.income_import_uber(p_rows, false)%'
     OR v_src LIKE '%SQLERRM%' OR v_src LIKE '%EXCEPTION WHEN OTHERS%' THEN
    RAISE EXCEPTION 'self-check: income_import_uber_split_week lost a gate or the call of the human import';
  END IF;
  -- The gates come first, in the import's order.
  IF position('platform_session_not_allowed' IN v_src) > position('current_role_permits' IN v_src)
     OR position('current_role_permits' IN v_src) > position('DELETE FROM' IN v_src)
     OR position('DELETE FROM' IN v_src) > position('income_import_uber(p_rows, false)' IN v_src) THEN
    RAISE EXCEPTION 'self-check: gates, delete and import are out of order';
  END IF;

  IF (length(v_src) - length(replace(v_src, 'DELETE FROM', ''))) / length('DELETE FROM') <> 1 THEN
    RAISE EXCEPTION 'self-check: income_import_uber_split_week must contain exactly one DELETE';
  END IF;
  v_del := substring(v_src FROM 'DELETE FROM public\.income.*?RETURNING');
  IF v_del IS NULL
     OR v_del NOT LIKE '%i.company_id = v_company%'
     OR v_del NOT LIKE '%i.source = c_source%'
     OR v_del NOT LIKE '%i.source_period_start <> i.source_period_end%'
     OR v_del NOT LIKE '%i.source_period_start >= p_from%'
     OR v_del NOT LIKE '%i.source_period_end <= p_to%'
     OR v_del NOT LIKE '%i.source_driver_key IN%' THEN
    RAISE EXCEPTION 'self-check: the delete lost the company, the source constant, the multi-day term, a span term or the driver keys: %', v_del;
  END IF;
  IF v_del ILIKE '%IS NULL%' OR v_del ILIKE '% OR %' OR v_del ILIKE '%coalesce%'
     OR v_del LIKE '%''source''%' THEN
    RAISE EXCEPTION 'self-check: the delete may match a hand-typed row or read the source from the payload: %', v_del;
  END IF;
  IF position('c_source CONSTANT text := ''uber''' IN v_src) = 0 THEN
    RAISE EXCEPTION 'self-check: the source constant is gone';
  END IF;
END $$;
