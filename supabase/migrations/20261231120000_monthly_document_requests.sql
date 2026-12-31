/*
  A customer requests one month's accountant documents by e-mail (owner,
  31.12.2026). The edge function send-document, kind monthly_documents, mails the
  Umsatzübersicht and the Kassenübersicht to the address the customer names, and
  this migration keeps the record of each request.

    public.monthly_document_requests   one row per request, written before the
                                       mail leaves. The company reads its own
                                       rows; no client writes one.
    monthly_document_request_claim     rate limit and one running request per
      _finish, _notified               company and month; service role only.
    platform_monthly_document_requests_list
                                       the panel's audited read, business.read.
    documents.request_notify_email     the platform setting for the owner's
                                       notification, empty until filled in.

  A 'sending' row older than five minutes is a worker that died: every reader
  shows it as unknown, and it does not stand in the way of another request.

  Additive only: the previous release never reads any of it. No SCHEMA_EPOCH bump.
*/

-- ─── 1. The address rule ────────────────────────────────────────────────────

-- The twin of isAsciiMailAddress() in supabase/functions/_shared/smtp-core.ts:
-- one bare address, so no space, line break, comma or display name.
CREATE OR REPLACE FUNCTION app_private.is_single_mail_address(p_address text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    length(p_address) <= 254
    AND p_address ~ '^[A-Za-z0-9.!#$%&''*+/=?^_`{|}~-]+@[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$',
    false);
$$;

-- ─── 2. The setting ─────────────────────────────────────────────────────────

-- 20261015160000's validator, restated with one key and its branch.
CREATE OR REPLACE FUNCTION app_private.platform_settings_problem(p_key text, p_value jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_max_value_bytes CONSTANT integer := 16384;
  c_max_cents       CONSTANT integer := 1000000;   -- 10.000,00 € per car per month
  c_max_tiers       CONSTANT integer := 20;
  c_max_min_cars    CONSTANT integer := 100000;
  c_max_features    CONSTANT integer := 200;
  -- Open decision D11: the three plans are fixed until the owner decides
  -- otherwise, so a price book names exactly these, in byte order.
  c_plans           CONSTANT text[]  := ARRAY['advanced', 'basic', 'premium'];

  v_part    jsonb;
  v_tier    jsonb;
  v_plan    text;
  v_index   integer;
  v_prev    integer;
  v_entry   record;
  v_missing text[];
BEGIN
  IF p_key IS NULL
     OR p_key NOT IN ('price_book', 'plan_features', 'seller', 'trial', 'invoice',
                      'mail.sender',
                      'mail.template.signup_verify', 'mail.template.password_reset',
                      'mail.template.invite_activate', 'mail.template.email_change',
                      'feature_flags',
                      'legal.impressum', 'legal.privacy',
                      'documents.request_notify_email') THEN
    RETURN 'unknown_key';
  END IF;

  -- 20260921120000: the privacy text carries its own size bound, which is the
  -- one exception to the shared bound below (see that file's header).
  IF p_key = 'legal.privacy' THEN
    RETURN app_private.platform_settings_problem_legal(p_key, p_value);
  END IF;

  IF p_value IS NULL OR octet_length(p_value::text) > c_max_value_bytes THEN
    RETURN 'value_size';
  END IF;

  -- 20260921120000: the Impressum, within the shared bound above.
  IF p_key = 'legal.impressum' THEN
    RETURN app_private.platform_settings_problem_legal(p_key, p_value);
  END IF;

  -- 20261231120000: who is told that a customer requested its monthly
  -- documents. {} is nobody; the address itself is never in the repository.
  IF p_key = 'documents.request_notify_email' THEN
    IF p_value = '{}'::jsonb THEN
      RETURN NULL;
    END IF;
    IF app_private.settings_object_keys(p_value) IS DISTINCT FROM ARRAY['email']
       OR jsonb_typeof(p_value -> 'email') IS DISTINCT FROM 'string'
       OR NOT coalesce(app_private.is_single_mail_address(p_value ->> 'email'), false) THEN
      RETURN 'documents.request_notify_email';
    END IF;
    RETURN NULL;
  END IF;

  -- Plan 3.10, first half. Checked after the size limit above, so every key
  -- shares one bound on how much one row may hold.
  IF p_key IN ('seller', 'trial', 'invoice') THEN
    RETURN app_private.platform_settings_problem_3_10(p_key, p_value);
  END IF;

  -- Plan 3.10, second half, and plan 3.11's flags (20260920130000).
  IF p_key = 'mail.sender' OR left(p_key, 14) = 'mail.template.' THEN
    RETURN app_private.platform_settings_problem_mail(p_key, p_value);
  END IF;
  IF p_key = 'feature_flags' THEN
    RETURN app_private.platform_settings_problem_flags(p_value);
  END IF;

  IF p_key = 'price_book' THEN
    -- 20261015160000: first_month_cents is the one optional key. A book
    -- without it is the three-key book every earlier release saved and reads,
    -- and prices every invoice per car.
    IF app_private.settings_object_keys(p_value)
       IS DISTINCT FROM ARRAY['fleet_discount_tiers', 'price_per_car_cents', 'yearly_discount_percent']
       AND app_private.settings_object_keys(p_value)
       IS DISTINCT FROM ARRAY['first_month_cents', 'fleet_discount_tiers', 'price_per_car_cents', 'yearly_discount_percent'] THEN
      RETURN 'price_book';
    END IF;

    v_part := p_value -> 'price_per_car_cents';
    IF app_private.settings_object_keys(v_part) IS DISTINCT FROM c_plans THEN
      RETURN 'price_book.price_per_car_cents';
    END IF;
    FOREACH v_plan IN ARRAY c_plans LOOP
      IF NOT app_private.settings_integer_between(v_part -> v_plan, 0, c_max_cents) THEN
        RETURN 'price_book.price_per_car_cents.' || v_plan;
      END IF;
    END LOOP;

    v_part := p_value -> 'fleet_discount_tiers';
    IF jsonb_typeof(v_part) IS DISTINCT FROM 'array' THEN
      RETURN 'price_book.fleet_discount_tiers';
    END IF;
    IF jsonb_array_length(v_part) > c_max_tiers THEN
      RETURN 'price_book.fleet_discount_tiers';
    END IF;
    v_prev := 0;
    FOR v_index IN 0 .. jsonb_array_length(v_part) - 1 LOOP
      v_tier := v_part -> v_index;
      IF app_private.settings_object_keys(v_tier) IS DISTINCT FROM ARRAY['min_cars', 'percent'] THEN
        RETURN 'price_book.fleet_discount_tiers.' || v_index;
      END IF;
      IF NOT app_private.settings_integer_between(v_tier -> 'min_cars', 1, c_max_min_cars)
         OR NOT app_private.settings_integer_between(v_tier -> 'percent', 0, 100) THEN
        RETURN 'price_book.fleet_discount_tiers.' || v_index;
      END IF;
      -- Sorted by min_cars, strictly increasing, so the tier a car count
      -- reaches is never ambiguous.
      IF (v_tier ->> 'min_cars')::integer <= v_prev THEN
        RETURN 'price_book.fleet_discount_tiers.' || v_index;
      END IF;
      v_prev := (v_tier ->> 'min_cars')::integer;
    END LOOP;

    IF NOT app_private.settings_integer_between(p_value -> 'yearly_discount_percent', 0, 100) THEN
      RETURN 'price_book.yearly_discount_percent';
    END IF;

    -- 20261015160000: the flat price of a company's first invoice, in integer
    -- cents, whatever its plan or car count. The same bound as a price per car.
    IF p_value ? 'first_month_cents'
       AND NOT app_private.settings_integer_between(p_value -> 'first_month_cents', 0, c_max_cents) THEN
      RETURN 'price_book.first_month_cents';
    END IF;
    RETURN NULL;
  END IF;

  -- plan_features: feature key -> the minimum plan.
  IF jsonb_typeof(p_value) IS DISTINCT FROM 'object' THEN
    RETURN 'plan_features';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_value)) > c_max_features THEN
    RETURN 'plan_features';
  END IF;
  FOR v_entry IN
    SELECT e.key, e.value FROM jsonb_each(p_value) AS e ORDER BY e.key COLLATE "C"
  LOOP
    IF length(v_entry.key) > 60 OR v_entry.key !~ '^[a-z][a-z0-9_]*$' THEN
      RETURN 'plan_features.key';
    END IF;
    IF jsonb_typeof(v_entry.value) IS DISTINCT FROM 'string'
       OR (v_entry.value #>> '{}') <> ALL (c_plans) THEN
      RETURN 'plan_features.' || v_entry.key;
    END IF;
  END LOOP;

  -- Every feature the application knows must be named. The browser reads a
  -- feature the map does not name as premium, so a short map would silently
  -- lock those screens for every non-trial company below premium. Reported
  -- after the shape checks above, so a bad value is still named as a bad value.
  -- Keys this build does not know stay valid: that is how a feature is seeded
  -- before the release that gates it.
  v_missing := app_private.plan_features_missing_keys(p_value);
  IF array_length(v_missing, 1) IS NOT NULL THEN
    RETURN 'plan_features.missing.' || v_missing[1];
  END IF;

  RETURN NULL;
END;
$$;

INSERT INTO app_private.platform_settings (key, value)
VALUES ('documents.request_notify_email', '{}'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- ─── 3. The record ──────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.monthly_document_requests (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id           uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  -- No foreign key: the record of who asked outlives the account.
  requested_by         uuid NOT NULL,
  month                date NOT NULL CHECK (month = date_trunc('month', month)::date),
  recipient_email      text NOT NULL CHECK (app_private.is_single_mail_address(recipient_email)),
  -- When the customer declared that every note of the month was entered, and
  -- which wording they declared it under.
  confirmed_at         timestamptz NOT NULL,
  confirmation_version text NOT NULL CHECK (length(confirmation_version) BETWEEN 1 AND 60),
  status               text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  failure_code         text CHECK (failure_code ~ '^[a-z_]{1,60}$'),
  sent_at              timestamptz,
  notify_outcome       text CHECK (notify_outcome IN ('sent', 'failed', 'not_configured')),
  created_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS monthly_document_requests_company_idx
  ON public.monthly_document_requests (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS monthly_document_requests_created_idx
  ON public.monthly_document_requests (created_at DESC);
-- The claim's cap per recipient, across companies.
CREATE INDEX IF NOT EXISTS monthly_document_requests_recipient_idx
  ON public.monthly_document_requests (lower(recipient_email), created_at DESC);

ALTER TABLE public.monthly_document_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS monthly_document_requests_select ON public.monthly_document_requests;
CREATE POLICY monthly_document_requests_select ON public.monthly_document_requests
  FOR SELECT TO authenticated USING (
    company_id = (SELECT public.get_active_company_id())
    OR (SELECT public.platform_reads_company_data()));

DROP TRIGGER IF EXISTS refuse_read_only_context_write ON public.monthly_document_requests;
CREATE TRIGGER refuse_read_only_context_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.monthly_document_requests
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.refuse_read_only_context_write();

DROP TRIGGER IF EXISTS record_support_write ON public.monthly_document_requests;
CREATE TRIGGER record_support_write
  AFTER INSERT OR UPDATE OR DELETE ON public.monthly_document_requests
  FOR EACH ROW
  WHEN (current_setting('app_private.support_write_context', true) <> '')
  EXECUTE FUNCTION app_private.record_support_write();

REVOKE ALL ON TABLE public.monthly_document_requests FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.monthly_document_requests TO authenticated;

-- ─── 4. The writes, service role only ───────────────────────────────────────

/*
  Records a request before its mail leaves. Two advisory locks serialize the
  checks: the company's, and then the recipient's, so two companies cannot both
  take the last slot of one address. Every caller takes them in that order.
  Limits: one running request per month, five an hour and twenty a day for a
  company, and fifty a day for one recipient across all companies: one tax
  adviser may serve many fleets.
*/
CREATE OR REPLACE FUNCTION public.monthly_document_request_claim(
  p_company_id           uuid,
  p_requested_by         uuid,
  p_month                date,
  p_recipient_email      text,
  p_confirmation_version text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_stale     CONSTANT interval := interval '5 minutes';
  c_per_hour  CONSTANT integer  := 5;
  c_per_day   CONSTANT integer  := 20;
  c_per_recipient_day CONSTANT integer := 50;
  v_id        uuid;
BEGIN
  IF p_company_id IS NULL OR p_requested_by IS NULL OR p_month IS NULL
     OR p_recipient_email IS NULL OR p_confirmation_version IS NULL THEN
    RAISE EXCEPTION 'monthly_document_request_claim: invalid arguments' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('monthly_document_request:' || p_company_id::text, 0));

  IF EXISTS (SELECT 1 FROM public.monthly_document_requests r
              WHERE r.company_id = p_company_id AND r.month = p_month
                AND r.status = 'sending' AND r.created_at > now() - c_stale) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'already_running');
  END IF;

  IF (SELECT count(*) FROM public.monthly_document_requests r
       WHERE r.company_id = p_company_id AND r.created_at > now() - interval '1 hour') >= c_per_hour
     OR (SELECT count(*) FROM public.monthly_document_requests r
          WHERE r.company_id = p_company_id AND r.created_at > now() - interval '24 hours') >= c_per_day THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('monthly_document_recipient:' || lower(p_recipient_email), 0));

  IF (SELECT count(*) FROM public.monthly_document_requests r
       WHERE lower(r.recipient_email) = lower(p_recipient_email)
         AND r.created_at > now() - interval '24 hours') >= c_per_recipient_day THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;

  INSERT INTO public.monthly_document_requests
         (company_id, requested_by, month, recipient_email, confirmed_at, confirmation_version)
  VALUES (p_company_id, p_requested_by, p_month, p_recipient_email, now(), p_confirmation_version)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('ok', true, 'id', v_id,
    'notify_email', (SELECT s.value ->> 'email' FROM app_private.platform_settings s
                      WHERE s.key = 'documents.request_notify_email'));
END;
$$;

-- What became of the customer's mail. Only a running request can be finished.
CREATE OR REPLACE FUNCTION public.monthly_document_request_finish(
  p_id           uuid,
  p_status       text,
  p_failure_code text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_id IS NULL OR p_status IS NULL OR p_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'monthly_document_request_finish: invalid arguments' USING ERRCODE = '22023';
  END IF;
  UPDATE public.monthly_document_requests
     SET status       = p_status,
         failure_code = CASE WHEN p_status = 'failed' THEN p_failure_code END,
         sent_at      = CASE WHEN p_status = 'sent' THEN now() END
   WHERE id = p_id AND status = 'sending';
  RETURN FOUND;
END;
$$;

-- What became of the owner's notification; written once.
CREATE OR REPLACE FUNCTION public.monthly_document_request_notified(
  p_id      uuid,
  p_outcome text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_id IS NULL OR p_outcome IS NULL OR p_outcome NOT IN ('sent', 'failed', 'not_configured') THEN
    RAISE EXCEPTION 'monthly_document_request_notified: invalid arguments' USING ERRCODE = '22023';
  END IF;
  UPDATE public.monthly_document_requests
     SET notify_outcome = p_outcome
   WHERE id = p_id AND notify_outcome IS NULL;
  RETURN FOUND;
END;
$$;

-- ─── 5. The panel's read ────────────────────────────────────────────────────

-- $1 limit, $2 offset. Returns {"total": n, "items": [...]}.
CREATE OR REPLACE FUNCTION app_private.platform_monthly_document_requests_list_statement()
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RETURN $sql$
WITH page AS (
  SELECT r.id, r.company_id, c.name AS company_name, r.month, r.recipient_email,
         CASE WHEN r.status = 'sending' AND r.created_at <= now() - interval '5 minutes'
              THEN 'unknown' ELSE r.status END AS status,
         r.created_at, r.sent_at, r.failure_code, r.notify_outcome
    FROM public.monthly_document_requests r
    JOIN public.companies c ON c.id = r.company_id
   ORDER BY r.created_at DESC, r.id
   LIMIT $1 OFFSET $2
)
SELECT jsonb_build_object(
         'total', (SELECT count(*) FROM public.monthly_document_requests),
         'items', coalesce((
           SELECT jsonb_agg(jsonb_build_object(
                    'id', p.id,
                    'company_id', p.company_id,
                    'company_name', p.company_name,
                    'month', p.month,
                    'recipient_email', p.recipient_email,
                    'status', p.status,
                    'requested_at', p.created_at,
                    'sent_at', p.sent_at,
                    'failure_code', p.failure_code,
                    'notify_outcome', p.notify_outcome
                  ) ORDER BY p.created_at DESC, p.id)
             FROM page p), '[]'::jsonb))
$sql$;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.platform_monthly_document_requests_list(
  p_limit  integer DEFAULT 50,
  p_offset integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action  CONSTANT text := 'platform_read.monthly_document_requests_list';
  v_limit   integer := app_private.platform_read_limit(p_limit);
  v_offset  integer := app_private.platform_read_offset(p_offset);
  v_request jsonb   := jsonb_build_object('limit', v_limit, 'offset', v_offset);
  v_page    jsonb;
BEGIN
  IF NOT coalesce(public.platform_can('business.read'), false) THEN
    PERFORM app_private.platform_read_record(c_action, 'denied', NULL, 'company',
                                             jsonb_build_object('request', v_request));
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  EXECUTE app_private.platform_monthly_document_requests_list_statement() INTO v_page USING v_limit, v_offset;

  PERFORM app_private.platform_read_record(c_action, 'ok', NULL, 'company',
    jsonb_build_object('request', v_request,
                       'returned', jsonb_array_length(v_page -> 'items'),
                       'total', v_page -> 'total'));

  RETURN jsonb_build_object('ok', true, 'total', v_page -> 'total', 'limit', v_limit,
                            'offset', v_offset, 'items', v_page -> 'items');
END;
$$;

-- ─── 6. Ownership and privileges ────────────────────────────────────────────

ALTER FUNCTION app_private.is_single_mail_address(text)                              OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.platform_settings_problem(text, jsonb)                    OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.platform_monthly_document_requests_list_statement()       OWNER TO CURRENT_USER;
ALTER FUNCTION public.monthly_document_request_claim(uuid, uuid, date, text, text)   OWNER TO CURRENT_USER;
ALTER FUNCTION public.monthly_document_request_finish(uuid, text, text)              OWNER TO CURRENT_USER;
ALTER FUNCTION public.monthly_document_request_notified(uuid, text)                  OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_monthly_document_requests_list(integer, integer)      OWNER TO CURRENT_USER;

REVOKE ALL ON FUNCTION app_private.is_single_mail_address(text)                      FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.platform_settings_problem(text, jsonb)            FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.platform_monthly_document_requests_list_statement()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.monthly_document_request_claim(uuid, uuid, date, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.monthly_document_request_finish(uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.monthly_document_request_notified(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_monthly_document_requests_list(integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.monthly_document_request_claim(uuid, uuid, date, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.monthly_document_request_finish(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.monthly_document_request_notified(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.platform_monthly_document_requests_list(integer, integer) TO authenticated;

-- ─── 7. Self-check ──────────────────────────────────────────────────────────

DO $selfcheck$
DECLARE
  v_wrong text;
BEGIN
  SELECT string_agg(v.sig, ', ') INTO v_wrong
    FROM (VALUES
      -- signature                                                       authn  service
      ('public.monthly_document_request_claim(uuid,uuid,date,text,text)', false, true),
      ('public.monthly_document_request_finish(uuid,text,text)',          false, true),
      ('public.monthly_document_request_notified(uuid,text)',             false, true),
      ('public.platform_monthly_document_requests_list(integer,integer)', true,  false)
    ) AS v(sig, authn, service)
   WHERE has_function_privilege('anon', v.sig::regprocedure, 'EXECUTE')
      OR has_function_privilege('authenticated', v.sig::regprocedure, 'EXECUTE') IS DISTINCT FROM v.authn
      OR has_function_privilege('service_role', v.sig::regprocedure, 'EXECUTE') IS DISTINCT FROM v.service;
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION '20261231120000 self-check: wrong EXECUTE grants on %', v_wrong;
  END IF;

  IF has_table_privilege('anon', 'public.monthly_document_requests', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('service_role', 'public.monthly_document_requests', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'public.monthly_document_requests', 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR NOT has_table_privilege('authenticated', 'public.monthly_document_requests', 'SELECT') THEN
    RAISE EXCEPTION '20261231120000 self-check: the table privileges must be authenticated SELECT only';
  END IF;

  IF app_private.platform_settings_problem('documents.request_notify_email', '{}'::jsonb) IS NOT NULL
     OR app_private.platform_settings_problem('documents.request_notify_email', '{"email":"a@example.com"}'::jsonb) IS NOT NULL
     OR app_private.platform_settings_problem('documents.request_notify_email', '{"email":"a@example.com,b@example.com"}'::jsonb) IS NULL
     OR app_private.platform_settings_problem('documents.request_notify_email', '{"email":null}'::jsonb) IS NULL THEN
    RAISE EXCEPTION '20261231120000 self-check: documents.request_notify_email is not validated';
  END IF;
END;
$selfcheck$;
