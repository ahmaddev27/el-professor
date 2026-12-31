/*
  Whether the platform has sent the customer the Fahrtenbuch that belongs to a
  request for a month's documents (owner, 31.12.2026). The mail of
  20261231120000 carries the Umsatzübersicht and the Kassenübersicht only; the
  Fahrtenbuch goes out by hand, and the panel's list keeps its state.

    app_private.monthly_document_request_handling
        one row per request once somebody set a state; no row reads as 'open'.
        Kept apart from public.monthly_document_requests because the company
        reads that table, and this is the platform's own note.
    platform_monthly_document_request_set_fahrtenbuch
        the only writer: companies.lifecycle (owner and support), one audit row
        per call. It records a state and sends nothing.
    platform_monthly_document_requests_list
        answers the two new columns through its statement function.

  Additive only: the previous release ignores the two new keys. No SCHEMA_EPOCH
  bump.
*/

CREATE TABLE IF NOT EXISTS app_private.monthly_document_request_handling (
  request_id         uuid PRIMARY KEY REFERENCES public.monthly_document_requests(id) ON DELETE CASCADE,
  fahrtenbuch_status text NOT NULL CHECK (fahrtenbuch_status IN ('open', 'in_progress', 'sent')),
  changed_at         timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON TABLE app_private.monthly_document_request_handling
  FROM PUBLIC, anon, authenticated, service_role;

-- 20261231120000's statement, restated with the two columns.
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
         r.created_at, r.sent_at, r.failure_code, r.notify_outcome,
         coalesce(h.fahrtenbuch_status, 'open') AS fahrtenbuch_status,
         h.changed_at AS fahrtenbuch_changed_at
    FROM public.monthly_document_requests r
    JOIN public.companies c ON c.id = r.company_id
    LEFT JOIN app_private.monthly_document_request_handling h ON h.request_id = r.id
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
                    'notify_outcome', p.notify_outcome,
                    'fahrtenbuch_status', p.fahrtenbuch_status,
                    'fahrtenbuch_changed_at', p.fahrtenbuch_changed_at
                  ) ORDER BY p.created_at DESC, p.id)
             FROM page p), '[]'::jsonb))
$sql$;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.platform_monthly_document_request_set_fahrtenbuch(
  p_request_id uuid,
  p_status     text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action  CONSTANT text := 'monthly_document_request.set_fahrtenbuch';
  c_target  CONSTANT text := 'monthly_document_request';
  v_company uuid;
  v_before  text;
  v_changed timestamptz;
BEGIN
  IF NOT app_private.platform_rpc_authorize('companies.lifecycle', 'write', c_action,
                                            NULL, c_target, p_request_id::text) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  IF p_request_id IS NULL OR p_status IS NULL OR p_status NOT IN ('open', 'in_progress', 'sent') THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'invalid', NULL,
             c_target, p_request_id::text, NULL, NULL);
  END IF;

  -- The request's row serialises two changes of the same request.
  SELECT r.company_id INTO v_company
    FROM public.monthly_document_requests r
   WHERE r.id = p_request_id
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'not_found', NULL,
             c_target, p_request_id::text, NULL, NULL);
  END IF;

  SELECT h.fahrtenbuch_status, h.changed_at INTO v_before, v_changed
    FROM app_private.monthly_document_request_handling h
   WHERE h.request_id = p_request_id;
  v_before := coalesce(v_before, 'open');

  -- The same state again keeps the time it was first set.
  IF v_before IS DISTINCT FROM p_status THEN
    INSERT INTO app_private.monthly_document_request_handling AS h (request_id, fahrtenbuch_status)
    VALUES (p_request_id, p_status)
        ON CONFLICT (request_id) DO UPDATE
           SET fahrtenbuch_status = EXCLUDED.fahrtenbuch_status,
               changed_at         = now()
    RETURNING h.changed_at INTO v_changed;
  END IF;

  RETURN app_private.platform_rpc_finish('write', c_action, NULL, v_company,
           c_target, p_request_id::text,
           jsonb_build_object('fahrtenbuch_status', v_before),
           jsonb_build_object('fahrtenbuch_status', p_status),
           jsonb_build_object('fahrtenbuch_status', p_status, 'fahrtenbuch_changed_at', v_changed));
END;
$$;

ALTER FUNCTION app_private.platform_monthly_document_requests_list_statement() OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_monthly_document_request_set_fahrtenbuch(uuid, text) OWNER TO CURRENT_USER;

REVOKE ALL ON FUNCTION app_private.platform_monthly_document_requests_list_statement()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_monthly_document_request_set_fahrtenbuch(uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_monthly_document_request_set_fahrtenbuch(uuid, text) TO authenticated;

DO $selfcheck$
DECLARE
  c_fn CONSTANT regprocedure :=
    'public.platform_monthly_document_request_set_fahrtenbuch(uuid,text)'::regprocedure;
  v_role text;
BEGIN
  IF has_function_privilege('anon', c_fn, 'EXECUTE')
     OR has_function_privilege('service_role', c_fn, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', c_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '20261231140000 self-check: EXECUTE must be authenticated''s alone';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_table_privilege(v_role, 'app_private.monthly_document_request_handling',
                           'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION '20261231140000 self-check: % holds a privilege on the private table', v_role;
    END IF;
  END LOOP;
END;
$selfcheck$;
