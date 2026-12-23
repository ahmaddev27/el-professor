-- ═══════════════════════════════════════════════════════════════════════════
--  Umsatzrechnungen: a company's own numbered summary of its Uber income
--  (owner, 23.12.2026)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  Uber no longer sends weekly statements, so a company issues its own summary
--  for its Steuerberater. The register below is what was issued: every figure
--  and the letterhead are snapshotted at issue, so a re-print never changes
--  when Uber corrects a day or the settings are edited.
--
--  ## The three tables
--
--    income_invoice_series     one row per company: the start number an
--                              administrator sets once, and the next number
--    income_invoice_documents  one issue: the period, the split, the
--                              letterhead snapshot, the request id
--    income_invoices           one row of the printed table = one number
--
--  Client roles hold SELECT only, as on cash_movements and
--  salary_cash_receipts. The writers are the three SECURITY DEFINER functions
--  below. A later direct write policy is a new decision, not an oversight.
--
--  ## Rules that live on the table, not in one caller
--
--    * two live rows of one company never overlap (BEFORE INSERT trigger,
--      under a per-company advisory lock);
--    * an issued row changes only by being cancelled, once, and its number
--      stays taken;
--    * nothing is deleted while the company exists;
--    * the start number is fixed once any invoice exists.
--
--  ## The figures
--
--  public.income_invoice_preview is SECURITY INVOKER (RLS stays the boundary),
--  answers one jsonb document (no row cap can cut it) and is the only place
--  the sums are formed: integer cents, each row rounded once. The issue
--  function calls the very same function, so what is stored is what was shown.
--  Only rows with source = 'uber' count. Hand-typed rows are reported and
--  never added.
--
--  A period is issuable eight days after its last day, because the morning
--  pull rewrites day D on the seven mornings after it.
--
--  ## Support sessions
--
--  The three writers refuse every platform context before anything is read
--  (42501, platform_session_not_allowed), as the Gehaltsquittung functions do.
--  No audit row of a support write can therefore arise from them, and the
--  redaction pattern is left as it is. The context triggers are on all three
--  tables anyway, because the rule is keyed on the tables, not on who writes
--  today.
--
--  ## Compatible with the previous release
--
--  Additive, no SCHEMA_EPOCH bump. No existing row is written.

-- ─── 1. the tables ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.income_invoice_series (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid NOT NULL UNIQUE REFERENCES public.companies (id) ON DELETE CASCADE,
  start_number bigint NOT NULL,
  next_number  bigint NOT NULL,
  set_by       uuid,
  set_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT income_invoice_series_start_ok
    CHECK ((start_number BETWEEN 1 AND 999999999) IS TRUE),
  CONSTRAINT income_invoice_series_next_ok
    CHECK ((next_number >= start_number) IS TRUE)
);

CREATE TABLE IF NOT EXISTS public.income_invoice_documents (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  request_id          uuid NOT NULL,
  request_fingerprint text NOT NULL,
  period_from         date NOT NULL,
  period_to           date NOT NULL,
  split_mode          text NOT NULL,
  rule_version        text NOT NULL,
  lh_name             text NOT NULL,
  lh_street_line      text,
  lh_city_line        text,
  lh_email            text,
  lh_vat_id           text,
  lh_logo_path        text,
  issued_by           uuid,
  issued_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT income_invoice_documents_request_key UNIQUE (company_id, request_id),
  CONSTRAINT income_invoice_documents_company_key UNIQUE (id, company_id),
  CONSTRAINT income_invoice_documents_split_mode_check
    CHECK ((split_mode IN ('weekly', 'single')) IS TRUE),
  CONSTRAINT income_invoice_documents_period
    CHECK ((period_to >= period_from AND period_to - period_from <= 365) IS TRUE),
  CONSTRAINT income_invoice_documents_name
    CHECK ((char_length(btrim(lh_name)) BETWEEN 1 AND 200) IS TRUE)
);

CREATE TABLE IF NOT EXISTS public.income_invoices (
  id                    uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            uuid     NOT NULL,
  document_id           uuid     NOT NULL,
  position              smallint NOT NULL,
  number                bigint   NOT NULL,
  period_start          date     NOT NULL,
  period_end            date     NOT NULL,
  bargeld_cents         bigint   NOT NULL,
  umsatz_cents          bigint   NOT NULL,
  trinkgeld_cents       bigint   NOT NULL,
  aktionen_cents        bigint   NOT NULL,
  transferred_cents     bigint GENERATED ALWAYS AS (umsatz_cents + aktionen_cents - bargeld_cents) STORED,
  transfer_total_cents  bigint GENERATED ALWAYS AS (umsatz_cents + aktionen_cents - bargeld_cents + trinkgeld_cents) STORED,
  total_excl_tips_cents bigint GENERATED ALWAYS AS (umsatz_cents + aktionen_cents) STORED,
  uber_rows             integer  NOT NULL,
  hand_rows_excluded    integer  NOT NULL,
  days_without_uber     integer  NOT NULL,
  status                text     NOT NULL DEFAULT 'issued',
  cancelled_at          timestamptz,
  cancelled_by          uuid,
  cancel_reason         text,
  CONSTRAINT income_invoices_document
    FOREIGN KEY (document_id, company_id)
    REFERENCES public.income_invoice_documents (id, company_id) ON DELETE CASCADE,
  CONSTRAINT income_invoices_number_key UNIQUE (company_id, number),
  CONSTRAINT income_invoices_position_key UNIQUE (document_id, position),
  CONSTRAINT income_invoices_position_ok CHECK ((position >= 1) IS TRUE),
  CONSTRAINT income_invoices_number_ok CHECK ((number >= 1) IS TRUE),
  CONSTRAINT income_invoices_period CHECK ((period_end >= period_start) IS TRUE),
  CONSTRAINT income_invoices_bargeld_ok CHECK ((bargeld_cents >= 0) IS TRUE),
  CONSTRAINT income_invoices_status_check CHECK ((status IN ('issued', 'cancelled')) IS TRUE),
  CONSTRAINT income_invoices_cancel_record CHECK ((
    (status = 'issued' AND cancelled_at IS NULL AND cancelled_by IS NULL AND cancel_reason IS NULL)
    OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL
        AND char_length(btrim(cancel_reason)) BETWEEN 1 AND 500)
  ) IS TRUE)
);

CREATE INDEX IF NOT EXISTS income_invoices_company_period
  ON public.income_invoices (company_id, period_start, period_end);
CREATE INDEX IF NOT EXISTS income_invoice_documents_company_issued
  ON public.income_invoice_documents (company_id, issued_at DESC);

COMMENT ON TABLE public.income_invoice_series IS
  'The Umsatzrechnung number series of one company: continuous, gapless, never reused. 20261224130000.';
COMMENT ON TABLE public.income_invoice_documents IS
  'One issue of an Umsatzrechnung with the letterhead as it was. 20261224130000.';
COMMENT ON TABLE public.income_invoices IS
  'One row of an issued Umsatzrechnung: a number and the Uber figures of its stretch, in cents, as they were. 20261224130000.';

-- ─── 2. the guards ──────────────────────────────────────────────────────────

-- SECURITY DEFINER so that "the company row is gone" and "another live row
-- exists" are read past the caller's policies. Nobody holds EXECUTE: a trigger
-- needs none to fire.
CREATE OR REPLACE FUNCTION public.income_invoices_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_free CONSTANT text[] := ARRAY['status', 'cancelled_at', 'cancelled_by', 'cancel_reason',
    'transferred_cents', 'transfer_total_cents', 'total_excl_tips_cents'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('income-invoice:' || NEW.company_id::text, 0));
    IF NEW.status = 'issued' AND EXISTS (
         SELECT 1 FROM public.income_invoices i
          WHERE i.company_id = NEW.company_id AND i.status = 'issued'
            AND i.period_start <= NEW.period_end AND i.period_end >= NEW.period_start) THEN
      RAISE EXCEPTION 'Für diesen Zeitraum gibt es schon eine gültige Rechnung.'
        USING ERRCODE = 'P0001', HINT = 'overlapping_invoice';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Generated columns are not yet computed in NEW, so they are left out.
    IF OLD.status IS DISTINCT FROM 'issued'
       OR NEW.status IS DISTINCT FROM 'cancelled'
       OR (to_jsonb(NEW) - c_free) IS DISTINCT FROM (to_jsonb(OLD) - c_free) THEN
      RAISE EXCEPTION 'Eine ausgestellte Rechnung kann nur storniert werden.'
        USING ERRCODE = 'P0001', HINT = 'income_invoice_immutable';
    END IF;
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RAISE EXCEPTION 'Rechnungen werden nicht gelöscht.'
      USING ERRCODE = 'P0001', HINT = 'income_invoice_immutable';
  END IF;
  RETURN OLD;
END;
$$;

CREATE OR REPLACE FUNCTION public.income_invoice_records_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- The series moves forward; its start is fixed once an invoice exists.
    IF TG_TABLE_NAME = 'income_invoice_series' THEN
      IF NEW.company_id IS NOT DISTINCT FROM OLD.company_id
         AND (NOT EXISTS (SELECT 1 FROM public.income_invoices i WHERE i.company_id = OLD.company_id)
              OR (NEW.start_number IS NOT DISTINCT FROM OLD.start_number
                  AND NEW.next_number >= OLD.next_number)) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'Die Angaben einer ausgestellten Rechnung bleiben unverändert.'
      USING ERRCODE = 'P0001', HINT = 'income_invoice_immutable';
  END IF;

  IF EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RAISE EXCEPTION 'Rechnungen werden nicht gelöscht.'
      USING ERRCODE = 'P0001', HINT = 'income_invoice_immutable';
  END IF;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.income_invoices_guard() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.income_invoice_records_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS income_invoices_guard ON public.income_invoices;
CREATE TRIGGER income_invoices_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.income_invoices
  FOR EACH ROW EXECUTE FUNCTION public.income_invoices_guard();
ALTER TABLE public.income_invoices ENABLE ALWAYS TRIGGER income_invoices_guard;

DROP TRIGGER IF EXISTS income_invoice_records_guard ON public.income_invoice_documents;
CREATE TRIGGER income_invoice_records_guard
  BEFORE UPDATE OR DELETE ON public.income_invoice_documents
  FOR EACH ROW EXECUTE FUNCTION public.income_invoice_records_guard();
ALTER TABLE public.income_invoice_documents ENABLE ALWAYS TRIGGER income_invoice_records_guard;

DROP TRIGGER IF EXISTS income_invoice_records_guard ON public.income_invoice_series;
CREATE TRIGGER income_invoice_records_guard
  BEFORE UPDATE OR DELETE ON public.income_invoice_series
  FOR EACH ROW EXECUTE FUNCTION public.income_invoice_records_guard();
ALTER TABLE public.income_invoice_series ENABLE ALWAYS TRIGGER income_invoice_records_guard;

-- ─── 3. access: SELECT only, and the context triggers ───────────────────────

DO $mig$
DECLARE
  v_tbl    text;
  p        record;
  v_tenant constant text := 'company_id = (SELECT public.get_active_company_id())';
  v_reads  constant text := '(SELECT public.platform_reads_company_data())';
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['income_invoice_series', 'income_invoice_documents', 'income_invoices'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
    FOR p IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl LOOP
      EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, v_tbl);
    END LOOP;
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s OR %s)',
      v_tbl || '_select', v_tbl, v_tenant, v_reads);

    EXECUTE format('DROP TRIGGER IF EXISTS refuse_read_only_context_write ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE TRIGGER refuse_read_only_context_write '
      'BEFORE INSERT OR UPDATE OR DELETE ON public.%I '
      'FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_read_only_context_write()', v_tbl);
    EXECUTE format('DROP TRIGGER IF EXISTS record_support_write ON public.%I', v_tbl);
    EXECUTE format(
      'CREATE TRIGGER record_support_write '
      'AFTER INSERT OR UPDATE OR DELETE ON public.%I '
      'FOR EACH ROW '
      'WHEN (current_setting(%L, true) <> %L) '
      'EXECUTE FUNCTION app_private.record_support_write()',
      v_tbl, 'app_private.support_write_context', '');

    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', v_tbl);
    EXECUTE format('GRANT SELECT ON TABLE public.%I TO authenticated', v_tbl);
  END LOOP;
END $mig$;

-- ─── 4. is an Uber history rebuild still rewriting this period? ─────────────

-- SECURITY DEFINER because the plan lives in app_private. It answers one word
-- about the caller's own company:
--   open     the rebuild still has to write or re-ask a week up to the period
--   waiting  it waits for the administrator's Freigabe (nothing moves yet),
--            or every such week is held until the next one
--   none     no rebuild touches the period
-- Read per week: `applied_through` is the furthest week applied, and a week
-- held or waiting for its re-ask is passed over behind it.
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

-- ─── 5. the figures ─────────────────────────────────────────────────────────

-- SECURITY INVOKER and naming nothing private. Every read also filters by the
-- company, because the issue function calls this one as its owner, past RLS.
CREATE OR REPLACE FUNCTION public.income_invoice_preview(p_from date, p_to date, p_split text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_rule    CONSTANT text := 'v1';
  -- company_settings.company_name carries this as its column default. A row
  -- that never set its own name must not print it.
  c_default CONSTANT text := 'Y&A Mobility';
  v_company   uuid := public.get_active_company_id();
  v_now       timestamp := now() AT TIME ZONE 'Europe/Berlin';
  v_completed date := (v_now - interval '4 hours')::date - 1;
  v_latest    date := (v_now - interval '6 hours')::date - 8;
  v_head      jsonb;
  v_figures   jsonb;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_split IS NULL
     OR p_split NOT IN ('weekly', 'single') OR p_to < p_from THEN
    RAISE EXCEPTION 'income_invoice_preview: invalid arguments' USING ERRCODE = '22023';
  END IF;
  IF v_company IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF p_to - p_from > 365 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'range_too_long');
  END IF;

  SELECT jsonb_build_object(
           'name', coalesce(
              nullif(btrim(s.legal_company_name), ''),
              nullif(nullif(btrim(s.company_name), ''), c_default),
              btrim(c.name)),
           'street_line', nullif(btrim(concat_ws(' ', nullif(btrim(s.street), ''), nullif(btrim(s.house_number), ''))), ''),
           'city_line', nullif(btrim(concat_ws(' ', nullif(btrim(s.postal_code), ''), nullif(btrim(s.city), ''))), ''),
           'email', nullif(btrim(s.email), ''),
           'vat_id', nullif(btrim(s.vat_id), ''),
           'logo_path', nullif(btrim(s.logo_url), ''))
    INTO v_head
    FROM public.companies c
    LEFT JOIN public.company_settings s ON s.company_id = c.id
   WHERE c.id = v_company;

  WITH days AS (
    SELECT g::date AS d FROM generate_series(p_from::timestamp, p_to::timestamp, interval '1 day') AS g
  ), segs AS (
    SELECT min(d) AS s, max(d) AS e FROM days
     GROUP BY CASE WHEN p_split = 'weekly' THEN date_trunc('week', d::timestamp) ELSE p_from::timestamp END
  ), uber AS (
    -- A day row counts on its date. An older weekly row carries its stretch.
    SELECT CASE WHEN i.source_period_start = i.source_period_end THEN i.date ELSE i.source_period_start END AS s,
           CASE WHEN i.source_period_start = i.source_period_end THEN i.date ELSE i.source_period_end END AS e,
           i.type, round(i.amount * 100)::bigint AS cents, i.source_driver_key AS driver_key
      FROM public.income i
     WHERE i.company_id = v_company AND i.source = 'uber'
       AND CASE WHEN i.source_period_start = i.source_period_end
                THEN i.date BETWEEN p_from AND p_to
                ELSE i.source_period_start <= p_to AND i.source_period_end >= p_from END
  ), hand AS (
    SELECT i.date AS d, i.type, round(i.amount * 100)::bigint AS cents
      FROM public.income i
     WHERE i.company_id = v_company AND i.source IS NULL AND i.date BETWEEN p_from AND p_to
  ), empty_days AS (
    SELECT d.d FROM days d WHERE NOT EXISTS (SELECT 1 FROM uber u WHERE d.d BETWEEN u.s AND u.e)
  ), per_seg AS (
    SELECT g.s, g.e,
      coalesce(sum(u.cents) FILTER (WHERE u.type = 'bargeld'), 0)::bigint   AS bargeld,
      coalesce(sum(u.cents) FILTER (WHERE u.type = 'umsatz'), 0)::bigint    AS umsatz,
      coalesce(sum(u.cents) FILTER (WHERE u.type = 'trinkgeld'), 0)::bigint AS trinkgeld,
      coalesce(sum(u.cents) FILTER (WHERE u.type = 'aktionen'), 0)::bigint  AS aktionen,
      count(u.cents)::integer AS uber_rows
      FROM segs g LEFT JOIN uber u ON u.s >= g.s AND u.e <= g.e
     GROUP BY g.s, g.e
  )
  SELECT jsonb_build_object(
    'segments', (SELECT jsonb_agg(jsonb_build_object(
        'start', p.s, 'end', p.e,
        'bargeld_cents', p.bargeld, 'umsatz_cents', p.umsatz,
        'trinkgeld_cents', p.trinkgeld, 'aktionen_cents', p.aktionen,
        'uber_rows', p.uber_rows,
        'hand_rows_excluded', (SELECT count(*) FROM hand h WHERE h.d BETWEEN p.s AND p.e),
        'days_without_uber', (SELECT count(*) FROM empty_days x WHERE x.d BETWEEN p.s AND p.e))
        ORDER BY p.s) FROM per_seg p),
    'cut_rows', coalesce((SELECT jsonb_agg(jsonb_build_object('start', c.s, 'end', c.e) ORDER BY c.s, c.e)
        FROM (SELECT DISTINCT u.s, u.e FROM uber u
               WHERE NOT EXISTS (SELECT 1 FROM segs g WHERE u.s >= g.s AND u.e <= g.e)) c), '[]'::jsonb),
    'hand', (SELECT jsonb_build_object(
        'rows', count(*),
        'bargeld_cents', coalesce(sum(cents) FILTER (WHERE type = 'bargeld'), 0),
        'umsatz_cents', coalesce(sum(cents) FILTER (WHERE type = 'umsatz'), 0),
        'trinkgeld_cents', coalesce(sum(cents) FILTER (WHERE type = 'trinkgeld'), 0),
        'aktionen_cents', coalesce(sum(cents) FILTER (WHERE type = 'aktionen'), 0)) FROM hand),
    'uber_rows', (SELECT count(*) FROM uber),
    'unmatched_rows', (SELECT count(*) FROM uber u WHERE u.driver_key LIKE 'uber:%'),
    'days_without_uber', coalesce((SELECT jsonb_agg(x.d ORDER BY x.d) FROM empty_days x), '[]'::jsonb),
    'overlapping', coalesce((SELECT jsonb_agg(jsonb_build_object(
        'number', i.number, 'period_start', i.period_start, 'period_end', i.period_end) ORDER BY i.number)
        FROM public.income_invoices i
       WHERE i.company_id = v_company AND i.status = 'issued'
         AND i.period_start <= p_to AND i.period_end >= p_from), '[]'::jsonb))
    INTO v_figures;

  RETURN v_figures || jsonb_build_object(
    'ok', true,
    'completed_day', v_completed,
    'latest_issuable_day', v_latest,
    'issuable_from', p_to + 8,
    'history', public.income_invoice_history_state(p_to),
    'letterhead', v_head,
    'letterhead_complete', coalesce(v_head ->> 'name', '') <> ''
        AND v_head ->> 'street_line' IS NOT NULL AND v_head ->> 'city_line' IS NOT NULL,
    'next_number', (SELECT s.next_number FROM public.income_invoice_series s WHERE s.company_id = v_company),
    'rule_version', c_rule);
END;
$$;

-- ─── 6. the three writers ───────────────────────────────────────────────────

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

CREATE OR REPLACE FUNCTION public.income_invoice_cancel(p_invoice_ids uuid[], p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller    uuid := auth.uid();
  v_company   uuid := public.get_active_company_id();
  v_reason    text := btrim(p_reason);
  v_wanted    integer;
  v_found     integer;
  v_cancelled integer;
BEGIN
  IF v_company IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.user_profiles up
                      WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rechnungen werden nur im eigenen Unternehmen storniert, nie aus einer Plattform-Sitzung heraus.'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;
  IF v_caller IS NULL OR v_company IS NULL OR public.is_company_admin() IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  SELECT count(DISTINCT x) INTO v_wanted FROM unnest(p_invoice_ids) AS x;
  IF v_wanted NOT BETWEEN 1 AND 100 OR v_reason IS NULL
     OR char_length(v_reason) NOT BETWEEN 1 AND 500 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('income-invoice:' || v_company::text, 0));
  SELECT count(*) INTO v_found FROM public.income_invoices i
   WHERE i.company_id = v_company AND i.id = ANY (p_invoice_ids);
  IF v_found IS DISTINCT FROM v_wanted THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  UPDATE public.income_invoices
     SET status = 'cancelled', cancelled_at = now(), cancelled_by = v_caller, cancel_reason = v_reason
   WHERE company_id = v_company AND id = ANY (p_invoice_ids) AND status = 'issued';
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;

  RETURN jsonb_build_object('ok', true, 'cancelled', v_cancelled,
    'already_cancelled', v_wanted - v_cancelled);
END;
$$;

CREATE OR REPLACE FUNCTION public.income_invoice_series_set(p_start_number bigint)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller  uuid := auth.uid();
  v_company uuid := public.get_active_company_id();
BEGIN
  IF v_company IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.user_profiles up
                      WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Die Startnummer wird nur im eigenen Unternehmen festgelegt, nie aus einer Plattform-Sitzung heraus.'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;
  IF v_caller IS NULL OR v_company IS NULL OR public.is_company_admin() IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;
  IF p_start_number IS NULL OR p_start_number NOT BETWEEN 1 AND 999999999 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('income-invoice:' || v_company::text, 0));
  IF EXISTS (SELECT 1 FROM public.income_invoices i WHERE i.company_id = v_company) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'series_in_use');
  END IF;
  INSERT INTO public.income_invoice_series (company_id, start_number, next_number, set_by)
  VALUES (v_company, p_start_number, p_start_number, v_caller)
  ON CONFLICT (company_id) DO UPDATE
     SET start_number = excluded.start_number, next_number = excluded.next_number,
         set_by = excluded.set_by, set_at = now();
  RETURN jsonb_build_object('ok', true, 'next_number', p_start_number);
END;
$$;

REVOKE ALL ON FUNCTION public.income_invoice_history_state(date) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.income_invoice_preview(date, date, text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.income_invoice_issue(uuid, date, date, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.income_invoice_cancel(uuid[], text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.income_invoice_series_set(bigint) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.income_invoice_history_state(date) TO authenticated;
GRANT EXECUTE ON FUNCTION public.income_invoice_preview(date, date, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.income_invoice_issue(uuid, date, date, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.income_invoice_cancel(uuid[], text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.income_invoice_series_set(bigint) TO authenticated;

-- ─── 7. self-check ──────────────────────────────────────────────────────────

DO $check$
DECLARE
  c_co   CONSTANT uuid := '0d0e0000-0000-4000-8000-00000000d0c1';
  c_doc  CONSTANT uuid := '0d0e0000-0000-4000-8000-00000000d0d1';
  c_tbls CONSTANT text[] := ARRAY['income_invoice_series', 'income_invoice_documents', 'income_invoices'];
  c_fns  CONSTANT text[] := ARRAY[
    'public.income_invoice_history_state(date)',
    'public.income_invoice_preview(date, date, text)',
    'public.income_invoice_issue(uuid, date, date, text, jsonb)',
    'public.income_invoice_cancel(uuid[], text)',
    'public.income_invoice_series_set(bigint)'];
  v_fn   text;
  v_tbl  text;
  v_role text;
  v_n    integer;
  v_proc record;
BEGIN
  FOREACH v_fn IN ARRAY c_fns LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION '20261224130000 self-check: wrong grant on %', v_fn;
    END IF;
    SELECT p.prosecdef, p.proconfig, p.prosrc INTO v_proc
      FROM pg_proc p WHERE p.oid = v_fn::regprocedure;
    IF coalesce(v_proc.proconfig::text, '') NOT LIKE '%search_path=pg_catalog, public%' THEN
      RAISE EXCEPTION '20261224130000 self-check: % has no pinned search_path', v_fn;
    END IF;
    IF v_proc.prosecdef IS DISTINCT FROM (v_fn NOT LIKE '%_preview(%') THEN
      RAISE EXCEPTION '20261224130000 self-check: % has the wrong security mode', v_fn;
    END IF;
    IF v_fn LIKE '%_preview(%' AND v_proc.prosrc LIKE '%app_private.%' THEN
      RAISE EXCEPTION '20261224130000 self-check: the preview names app_private';
    END IF;
  END LOOP;

  FOREACH v_fn IN ARRAY ARRAY['public.income_invoices_guard()', 'public.income_invoice_records_guard()'] LOOP
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
        RAISE EXCEPTION '20261224130000 self-check: % may execute %', v_role, v_fn;
      END IF;
    END LOOP;
  END LOOP;

  FOREACH v_tbl IN ARRAY c_tbls LOOP
    FOREACH v_role IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
      IF has_table_privilege('anon', 'public.' || v_tbl, v_role)
         OR (v_role <> 'SELECT' AND has_table_privilege('authenticated', 'public.' || v_tbl, v_role)) THEN
        RAISE EXCEPTION '20261224130000 self-check: a client role holds % on %', v_role, v_tbl;
      END IF;
    END LOOP;
    SELECT count(*) INTO v_n FROM pg_policies
     WHERE schemaname = 'public' AND tablename = v_tbl AND cmd = 'SELECT';
    IF v_n <> 1 OR (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl) <> 1 THEN
      RAISE EXCEPTION '20261224130000 self-check: % needs exactly one SELECT policy', v_tbl;
    END IF;
    IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = ('public.' || v_tbl)::regclass) THEN
      RAISE EXCEPTION '20261224130000 self-check: row level security is off on %', v_tbl;
    END IF;
    SELECT count(*) INTO v_n FROM pg_trigger g
     WHERE g.tgrelid = ('public.' || v_tbl)::regclass AND NOT g.tgisinternal
       AND g.tgname IN ('refuse_read_only_context_write', 'record_support_write');
    IF v_n <> 2 THEN
      RAISE EXCEPTION '20261224130000 self-check: the context triggers are missing on %', v_tbl;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_attribute a
                WHERE a.attrelid = ('public.' || v_tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped
                  AND (a.atttypid IN ('json'::regtype, 'jsonb'::regtype) OR a.attname LIKE '%driver%')) THEN
      RAISE EXCEPTION '20261224130000 self-check: % holds a json or driver column', v_tbl;
    END IF;
  END LOOP;

  -- Rows each CHECK must refuse, made here and rolled back.
  BEGIN
    INSERT INTO public.companies (id, name, slug) VALUES (c_co, 'SC invoices', 'sc-invoices');
    INSERT INTO public.income_invoice_documents
      (id, company_id, request_id, request_fingerprint, period_from, period_to, split_mode, rule_version, lh_name)
    VALUES (c_doc, c_co, gen_random_uuid(), 'x', '2026-01-05', '2026-01-11', 'single', 'v1', 'SC');
    FOR v_n IN 1 .. 4 LOOP
      BEGIN
        INSERT INTO public.income_invoices
          (company_id, document_id, position, number, period_start, period_end, bargeld_cents,
           umsatz_cents, trinkgeld_cents, aktionen_cents, uber_rows, hand_rows_excluded,
           days_without_uber, status, cancelled_at, cancel_reason)
        VALUES (c_co, c_doc, 1, 1, '2026-01-05', '2026-01-11',
                CASE WHEN v_n = 1 THEN NULL WHEN v_n = 2 THEN -1 ELSE 0 END, 0, 0, 0, 1, 0, 0,
                CASE WHEN v_n >= 3 THEN 'cancelled' ELSE 'issued' END,
                CASE WHEN v_n = 3 THEN now() END,
                CASE WHEN v_n = 4 THEN 'x' END);
        RAISE EXCEPTION '20261224130000 self-check: refusal % did not refuse', v_n;
      EXCEPTION
        WHEN check_violation OR not_null_violation THEN NULL;
      END;
    END LOOP;
    RAISE EXCEPTION USING ERRCODE = 'ZZ0DE', MESSAGE = 'rolled back';
  EXCEPTION WHEN SQLSTATE 'ZZ0DE' THEN
    NULL;
  END;

  RAISE NOTICE '20261224130000: self-check passed';
END
$check$;
