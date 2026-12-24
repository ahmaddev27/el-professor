-- Two review fixes to Umsatzrechnungen (20261224130000), both as whole bodies.
--
--   1. The history state no longer trusts `applied_through`, which is the
--      furthest week applied: a week waiting for its re-ask or held for a new
--      Freigabe is passed over behind it.
--   2. A request id whose document is wholly cancelled answers
--      `request_cancelled` instead of replaying it as newly issued.
--
-- CREATE OR REPLACE keeps the owner and the grants. Nothing is written.

-- SECURITY DEFINER because the plan lives in app_private. It answers one word
-- about the caller's own company:
--   open     the rebuild still has to write or re-ask a week up to the period
--   waiting  it waits for the administrator's Freigabe (nothing moves yet),
--            or every such week is held until the next one
--   none     no rebuild touches the period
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
  IF NOT FOUND OR v_plan.finished_at IS NOT NULL
     OR app_private.uber_history_eligible(v_company) IS NOT TRUE THEN
    -- A company that is no longer pulled has a rebuild that will never run.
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

CREATE OR REPLACE FUNCTION public.income_invoice_issue(
  p_request_id uuid, p_from date, p_to date, p_split text, p_expected jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller      uuid := auth.uid();
  v_company     uuid := public.get_active_company_id();
  v_fingerprint text;
  v_doc         record;
  v_view        jsonb;
  v_shown       jsonb;
  v_count       integer;
  v_first       bigint;
  v_doc_id      uuid;
BEGIN
  -- A company and no membership is a platform account inside a context.
  IF v_company IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.user_profiles up
                      WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rechnungen werden nur im eigenen Unternehmen ausgestellt, nie aus einer Plattform-Sitzung heraus.'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;
  IF v_caller IS NULL OR v_company IS NULL
     OR public.current_role_permits('income', true) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF p_request_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_split IS NULL
     OR p_split NOT IN ('weekly', 'single') OR p_to < p_from
     OR p_expected IS NULL OR jsonb_typeof(p_expected) <> 'array'
     OR jsonb_array_length(p_expected) NOT BETWEEN 1 AND 60 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('income-invoice:' || v_company::text, 0));

  v_fingerprint := md5(concat_ws('|', p_from::text, p_to::text, p_split, p_expected::text));
  SELECT d.id, d.request_fingerprint INTO v_doc
    FROM public.income_invoice_documents d
   WHERE d.company_id = v_company AND d.request_id = p_request_id;
  IF FOUND THEN
    IF v_doc.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'request_id_conflict');
    END IF;
    -- A wholly cancelled document is not the invoice the person is asking for.
    IF NOT EXISTS (SELECT 1 FROM public.income_invoices i
                    WHERE i.document_id = v_doc.id AND i.status = 'issued') THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'request_cancelled');
    END IF;
    RETURN jsonb_build_object('ok', true, 'replay', true, 'document_id', v_doc.id,
      'numbers', (SELECT jsonb_agg(i.number ORDER BY i.position)
                    FROM public.income_invoices i WHERE i.document_id = v_doc.id));
  END IF;

  v_view := public.income_invoice_preview(p_from, p_to, p_split);
  IF (v_view ->> 'ok')::boolean IS NOT TRUE THEN
    RETURN v_view;
  END IF;
  IF p_to > (v_view ->> 'completed_day')::date THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'period_not_over');
  END IF;
  IF p_to > (v_view ->> 'latest_issuable_day')::date THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'period_in_correction_window',
      'issuable_from', v_view -> 'issuable_from');
  END IF;
  IF v_view ->> 'history' = 'open' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'history_open');
  END IF;
  IF v_view ->> 'next_number' IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'series_not_set');
  END IF;
  IF (v_view ->> 'letterhead_complete')::boolean IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'letterhead_incomplete');
  END IF;
  IF jsonb_array_length(v_view -> 'overlapping') > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'overlapping_invoice',
      'overlapping', v_view -> 'overlapping');
  END IF;
  IF jsonb_array_length(v_view -> 'cut_rows') > 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'multi_day_row_cut',
      'cut_rows', v_view -> 'cut_rows');
  END IF;
  IF (v_view ->> 'uber_rows')::integer = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'no_uber_rows');
  END IF;

  -- What the person confirmed, against what is there now.
  SELECT jsonb_agg(jsonb_build_object(
           'start', s -> 'start', 'end', s -> 'end',
           'bargeld_cents', s -> 'bargeld_cents', 'umsatz_cents', s -> 'umsatz_cents',
           'trinkgeld_cents', s -> 'trinkgeld_cents', 'aktionen_cents', s -> 'aktionen_cents')
           ORDER BY n), count(*)
    INTO v_shown, v_count
    FROM jsonb_array_elements(v_view -> 'segments') WITH ORDINALITY AS t(s, n);
  IF v_shown IS DISTINCT FROM p_expected THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'figures_changed');
  END IF;

  -- Gapless: a failure below rolls this update back with everything else.
  UPDATE public.income_invoice_series
     SET next_number = next_number + v_count
   WHERE company_id = v_company
  RETURNING next_number - v_count INTO v_first;

  INSERT INTO public.income_invoice_documents
    (company_id, request_id, request_fingerprint, period_from, period_to, split_mode, rule_version,
     lh_name, lh_street_line, lh_city_line, lh_email, lh_vat_id, lh_logo_path, issued_by)
  VALUES
    (v_company, p_request_id, v_fingerprint, p_from, p_to, p_split, v_view ->> 'rule_version',
     v_view #>> '{letterhead,name}', v_view #>> '{letterhead,street_line}',
     v_view #>> '{letterhead,city_line}', v_view #>> '{letterhead,email}',
     v_view #>> '{letterhead,vat_id}', v_view #>> '{letterhead,logo_path}', v_caller)
  RETURNING id INTO v_doc_id;

  INSERT INTO public.income_invoices
    (company_id, document_id, position, number, period_start, period_end,
     bargeld_cents, umsatz_cents, trinkgeld_cents, aktionen_cents,
     uber_rows, hand_rows_excluded, days_without_uber)
  SELECT v_company, v_doc_id, n, v_first + n - 1, (s ->> 'start')::date, (s ->> 'end')::date,
         (s ->> 'bargeld_cents')::bigint, (s ->> 'umsatz_cents')::bigint,
         (s ->> 'trinkgeld_cents')::bigint, (s ->> 'aktionen_cents')::bigint,
         (s ->> 'uber_rows')::integer, (s ->> 'hand_rows_excluded')::integer,
         (s ->> 'days_without_uber')::integer
    FROM jsonb_array_elements(v_view -> 'segments') WITH ORDINALITY AS t(s, n);

  RETURN jsonb_build_object('ok', true, 'replay', false, 'document_id', v_doc_id,
    'numbers', (SELECT jsonb_agg(i.number ORDER BY i.position)
                  FROM public.income_invoices i WHERE i.document_id = v_doc_id));
END;
$$;

-- self-check

DO $check$
DECLARE
  v_fn   text;
  v_proc record;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY['public.income_invoice_history_state(date)',
                              'public.income_invoice_issue(uuid, date, date, text, jsonb)'] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION '20261224140000 self-check: wrong grant on %', v_fn;
    END IF;
    SELECT p.prosecdef, p.proconfig, p.proowner INTO v_proc FROM pg_proc p WHERE p.oid = v_fn::regprocedure;
    IF v_proc.prosecdef IS NOT TRUE
       OR NOT coalesce('search_path=pg_catalog, public' = ANY (v_proc.proconfig), false) THEN
      RAISE EXCEPTION '20261224140000 self-check: % lost SECURITY DEFINER or its search_path', v_fn;
    END IF;
    IF v_fn LIKE '%history_state%'
       AND NOT has_function_privilege(v_proc.proowner,
             'app_private.uber_history_week_awaits_reask(uuid, date)', 'EXECUTE') THEN
      RAISE EXCEPTION '20261224140000 self-check: the owner cannot ask for the re-asks';
    END IF;
  END LOOP;
END $check$;
