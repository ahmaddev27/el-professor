/*
  Panel R3: the last platform writes the browser made past the audited channel.

  The 03.12.2026 audit of the platform panel found three writes that reached a
  table directly instead of through one of plan 3.5's write RPCs
  (20260916130000). RLS refused the wrong caller, so nothing was open, but such
  a write left no row in the platform audit log, and a refusal reached the
  screen as PostgREST's sentence rather than the database's:

    - ReferralCodesManagement: INSERT, UPDATE (the edit and the active toggle)
      and DELETE on public.referrals, under super_admin_insert|update|delete_
      referrals (20260916110010, codes.manage).
    - GenerateInvoicesModal: generate_invoice_number() then an INSERT on
      public.subscription_invoices per company, under subscription_invoices_
      insert (20260917130000, billing.manage).

  This migration adds the RPCs the two screens call instead:

    public.platform_referral_code_save(p_id, p_ref_code, p_name, p_description, p_is_active)
    public.platform_referral_code_set_active(p_id, p_active)
    public.platform_referral_code_delete(p_id)
    public.platform_invoices_generate(p_month, p_year, p_company_ids)

  in 20260916130000's shape: platform_rpc_authorize(<capability>) first, which
  writes the `denied` row itself and caps it at 30 an actor a minute; exactly
  one app_private.audit_write row per call through platform_rpc_finish, `ok`
  with the values before and after or `error` with the reason; the answer is
  platform_rpc_response's {success, reason, error}; VOLATILE, SECURITY DEFINER,
  search_path pinned, owned by the role that runs the migrations, EXECUTE for
  authenticated alone.

  The referral trio mirrors the discount-code trio of 20260916130000 rule for
  rule: a broken input is a recorded `invalid`, a missing row `not_found`, a
  taken code `code_taken`, none of them an exception. The arguments are typed,
  one per editable column (ref_code, name, description, is_active), not the
  discount save's jsonb: the brief asked for typed arguments, and four columns
  do not need a key allow-list. On edit a NULL argument keeps the stored value;
  a description of '' (after trimming) clears it, which is what the screen's
  `description.trim() || null` did. referrals has no company_id, so there is no
  cross-company row to refuse: every row is the platform's own catalogue.

  The generator does what the modal did, in one transaction:

    - the companies: every subscription with status 'active', in the order the
      modal walked them (the subscription list's created_at DESC, id), narrowed
      to p_company_ids when it is given. The modal passes the companies it
      showed, so a subscription activated after the dialog opened is not
      invoiced behind the operator's back. A company named in p_company_ids
      with no active subscription is reported, never silently dropped.
    - a company that already holds an invoice for the period, in any status, is
      skipped (`already_invoiced`), as the modal skipped it, whether from the
      invoiced-company read or from the period's UNIQUE answering 23505.
    - the amount is app_private.invoice_amount_cents, through
      app_private.invoice_quote_rows below, the same rows platform_invoice_
      quotes now reads, so the quoted and the invoiced amount cannot part. A
      company the quote cannot price is skipped (`quote_unavailable`).
    - the number is public.generate_invoice_number(p_year), under a transaction
      lock per year, so two runs of the generator cannot draw the same number.
      A number another writer took in between is `number_taken` (the modal
      counted every 23505 as skipped; the two causes are told apart now).
    - status 'open', payment method 'cash', due on the subscription's billing
      day of the month (1 when unset, clamped to 1..28), as invoiceDueDate()
      computed it.

  Audit (decided, and pinned in tests/rls/panel-audit-channel.sql): ONE row per
  call, category write, action invoice.generate, before NULL, after = the
  period, the counts, the skips counted by reason, and the ids of the created
  invoices capped at 500, with invoice_ids_truncated saying whether the cap
  cut. 500 ids are about 20 KB of JSON, under audit_write's 32768-byte bound
  with room for the rest; a row per invoice would have made one click write
  hundreds of rows, and one row is the shape every other write RPC has.

  platform_invoice_quotes is restated to read app_private.invoice_quote_rows.
  Every other line of its body is 20261026120000's, the audit row and the order
  of its items included.

  What this migration deliberately does NOT do:

    - drop the direct policies. super_admin_insert|update|delete_referrals and
      subscription_invoices_insert stay for this release, because a rollback
      puts the previous browser back and it writes directly. Retiring them is a
      line in HANDOFF.md for the release after, and moves matrix cells.
    - restate platform_rpc_response. Its newest definition is 20261026120000's;
      the generator's own reasons (already_invoiced and the rest) travel in the
      `skipped` list of a successful answer, and the one refusal it adds,
      price_book_unreadable, takes the generic sentence.

  The platform-staff edge function loses its /set-role route (20260923140000),
  which nothing ever called: the Team page calls platform_staff_set_role
  directly, and that RPC writes its own audit row. Its action,
  platform_staff_role.set, therefore leaves app_private.platform_edge_audit_
  actions(), restated below with the other twelve rows of 20261016140000
  character for character: an action the edge door accepts and nothing sends
  is the drift supabase/functions/_shared/platform-access-actions.test.ts
  fails on. A rollback's edge function would record its /set-role attempt
  against a list that no longer names it and so fail closed, on a route
  nothing calls.

  Additive: four new functions, one helper, two restated bodies (the quotes,
  and the edge list one row shorter). No column, no policy, no drop, so no
  SCHEMA_EPOCH bump.
*/

-- ─── 1. Referral codes (codes.manage) ───────────────────────────────────────

-- ReferralCodesManagement, create (p_id NULL) and edit. A code is upper-cased
-- and trimmed and a name trimmed, as the screen did; both are required.
CREATE OR REPLACE FUNCTION public.platform_referral_code_save(
  p_id          uuid    DEFAULT NULL,
  p_ref_code    text    DEFAULT NULL,
  p_name        text    DEFAULT NULL,
  p_description text    DEFAULT NULL,
  p_is_active   boolean DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_action text := CASE WHEN p_id IS NULL THEN 'referral_code.create' ELSE 'referral_code.update' END;
  v_old    public.referrals%ROWTYPE;
  v_new    public.referrals%ROWTYPE;
  v_row    public.referrals%ROWTYPE;
  v_reason text;
BEGIN
  IF NOT app_private.platform_rpc_authorize('codes.manage', 'write', v_action, NULL, 'referral_code', p_id::text) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_old FROM public.referrals WHERE id = p_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RETURN app_private.platform_rpc_finish('write', v_action, 'not_found', NULL, 'referral_code', p_id::text, NULL, NULL);
    END IF;
    v_new := v_old;
  ELSE
    v_new.is_active := true;
  END IF;

  -- NULL keeps what is stored (on create: the column default or nothing).
  IF p_ref_code IS NOT NULL THEN
    v_new.ref_code := upper(trim(p_ref_code));
  END IF;
  IF p_name IS NOT NULL THEN
    v_new.name := trim(p_name);
  END IF;
  IF p_description IS NOT NULL THEN
    v_new.description := nullif(trim(p_description), '');
  END IF;
  IF p_is_active IS NOT NULL THEN
    v_new.is_active := p_is_active;
  END IF;

  BEGIN
    IF coalesce(v_new.ref_code, '') = '' OR coalesce(v_new.name, '') = '' THEN
      v_reason := 'invalid';
    ELSIF p_id IS NULL THEN
      INSERT INTO public.referrals (ref_code, name, description, is_active, created_by)
      VALUES (v_new.ref_code, v_new.name, v_new.description, v_new.is_active, auth.uid())
      RETURNING * INTO v_row;
    ELSE
      -- referrals has no updated_at trigger: the screen wrote the stamp itself.
      UPDATE public.referrals
         SET ref_code    = v_new.ref_code,
             name        = v_new.name,
             description = v_new.description,
             is_active   = v_new.is_active,
             updated_at  = now()
       WHERE id = p_id
      RETURNING * INTO v_row;
    END IF;
  EXCEPTION
    WHEN unique_violation THEN
      v_reason := 'code_taken';
    WHEN data_exception OR integrity_constraint_violation THEN
      v_reason := 'invalid';
  END;

  IF v_reason IS NOT NULL THEN
    RETURN app_private.platform_rpc_finish('write', v_action, v_reason, NULL, 'referral_code', p_id::text,
                                           NULL, jsonb_build_object('ref_code', v_new.ref_code));
  END IF;

  RETURN app_private.platform_rpc_finish('write', v_action, NULL, NULL, 'referral_code', v_row.id::text,
                                         CASE WHEN p_id IS NULL THEN NULL ELSE to_jsonb(v_old) END, to_jsonb(v_row),
                                         jsonb_build_object('referral_code', to_jsonb(v_row)));
END;
$$;

-- The active toggle.
CREATE OR REPLACE FUNCTION public.platform_referral_code_set_active(p_id uuid, p_active boolean)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action CONSTANT text := 'referral_code.set_active';
  v_code public.referrals%ROWTYPE;
BEGIN
  IF NOT app_private.platform_rpc_authorize('codes.manage', 'write', c_action, NULL, 'referral_code', p_id::text) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  IF p_id IS NULL OR p_active IS NULL THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'invalid', NULL, 'referral_code', p_id::text, NULL, NULL);
  END IF;

  SELECT * INTO v_code FROM public.referrals WHERE id = p_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'not_found', NULL, 'referral_code', p_id::text, NULL, NULL);
  END IF;

  UPDATE public.referrals SET is_active = p_active, updated_at = now() WHERE id = p_id;

  RETURN app_private.platform_rpc_finish('write', c_action, NULL, NULL, 'referral_code', p_id::text,
                                         jsonb_build_object('is_active', v_code.is_active), jsonb_build_object('is_active', p_active));
END;
$$;

-- Deleting a code removes it. companies.referral_id is ON DELETE SET NULL, so
-- the companies it referred lose the attribution, exactly as the screen's
-- DELETE did; the audit row keeps the code's values and how many companies
-- named it, because that attribution is gone from every other place.
CREATE OR REPLACE FUNCTION public.platform_referral_code_delete(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action CONSTANT text := 'referral_code.delete';
  v_code     public.referrals%ROWTYPE;
  v_referred integer;
BEGIN
  IF NOT app_private.platform_rpc_authorize('codes.manage', 'write', c_action, NULL, 'referral_code', p_id::text) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  SELECT * INTO v_code FROM public.referrals WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'not_found', NULL, 'referral_code', p_id::text, NULL, NULL);
  END IF;

  SELECT count(*)::integer INTO v_referred FROM public.companies WHERE referral_id = p_id;

  DELETE FROM public.referrals WHERE id = p_id;

  RETURN app_private.platform_rpc_finish('write', c_action, NULL, NULL, 'referral_code', p_id::text,
                                         to_jsonb(v_code) || jsonb_build_object('companies_referred', v_referred), NULL);
END;
$$;

-- ─── 2. One source for what an invoice of a period costs ────────────────────

/*
  Every active subscription with what its invoice for one period costs. This is
  20261026120000's quote query, moved out of platform_invoice_quotes so the
  generator reads the same rows instead of a copy: the fleet (cars not
  'inactive'), the first-invoice rule (no earlier invoice that is not
  'canceled'), and app_private.invoice_amount_cents, which decides the price.
  Two columns are new and only the generator reads them: the subscription's
  billing day and creation time.

  SECURITY INVOKER with no EXECUTE for any API role: only the two SECURITY
  DEFINER functions below call it, as their owner.
*/
CREATE OR REPLACE FUNCTION app_private.invoice_quote_rows(
  p_book  jsonb,
  p_month integer,
  p_year  integer
)
RETURNS TABLE (
  subscription_id         uuid,
  company_id              uuid,
  company_name            text,
  plan                    text,
  car_limit               integer,
  active_cars             integer,
  billing_cycle           text,
  first_invoice           boolean,
  amount_cents            integer,
  billing_day             integer,
  subscription_created_at timestamptz
)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  WITH fleet AS (
    SELECT cr.company_id, count(*)::integer AS active_cars
      FROM public.cars cr
     WHERE cr.status IS DISTINCT FROM 'inactive'
     GROUP BY cr.company_id
  )
  SELECT q.subscription_id, q.company_id, q.company_name, q.plan, q.car_limit, q.active_cars,
         q.billing_cycle, q.first_invoice,
         app_private.invoice_amount_cents(p_book, q.plan, q.active_cars, q.billing_cycle, q.first_invoice),
         q.billing_day, q.subscription_created_at
    FROM (
      SELECT s.id AS subscription_id, s.company_id, c.name AS company_name,
             c.plan, c.subscription_car_limit AS car_limit, c.billing_cycle,
             coalesce(f.active_cars, 0) AS active_cars,
             NOT EXISTS (
               SELECT 1
                 FROM public.subscription_invoices i
                WHERE i.company_id = s.company_id
                  AND i.status <> 'canceled'
                  AND (i.invoice_year * 12 + i.invoice_month) < (p_year * 12 + p_month)
             ) AS first_invoice,
             s.billing_day, s.created_at AS subscription_created_at
        FROM public.company_subscriptions s
        JOIN public.companies c ON c.id = s.company_id
        LEFT JOIN fleet f ON f.company_id = s.company_id
       WHERE s.status = 'active'
    ) q;
END;
$$;

-- 20261026120000's body, with the quote rows read from the helper above.
CREATE OR REPLACE FUNCTION public.platform_invoice_quotes(
  p_month integer,
  p_year  integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action   CONSTANT text := 'platform_read.invoice_quotes';
  c_min_year CONSTANT integer := 2020;
  c_max_year CONSTANT integer := 2100;
  v_book     jsonb;
  v_items    jsonb;
  v_request  jsonb;
BEGIN
  IF p_month IS NULL OR p_month < 1 OR p_month > 12
     OR p_year IS NULL OR p_year < c_min_year OR p_year > c_max_year THEN
    RAISE EXCEPTION 'platform_invoice_quotes: invalid arguments' USING ERRCODE = '22023';
  END IF;

  v_request := jsonb_build_object('month', p_month, 'year', p_year);

  IF NOT coalesce(public.platform_can('billing.manage'), false) THEN
    PERFORM app_private.platform_read_record(c_action, 'denied', NULL, 'invoice',
                                             jsonb_build_object('request', v_request));
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  v_book := app_private.plan_price_book();
  IF v_book IS NULL OR app_private.platform_settings_problem('price_book', v_book) IS NOT NULL THEN
    PERFORM app_private.platform_read_record(c_action, 'error', NULL, 'invoice',
                                             jsonb_build_object('request', v_request, 'reason', 'price_book_unreadable'));
    RETURN jsonb_build_object('ok', false, 'reason', 'price_book_unreadable');
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'subscription_id', q.subscription_id,
           'company_id',      q.company_id,
           'company_name',    q.company_name,
           'plan',            q.plan,
           -- The stored allowance. Informational since 20261026110000: it
           -- prices nothing and caps nothing.
           'car_limit',       q.car_limit,
           -- What the amount IS computed from.
           'active_cars',     q.active_cars,
           'billing_cycle',   q.billing_cycle,
           'first_invoice',   q.first_invoice,
           'amount_cents',    q.amount_cents
         ) ORDER BY q.company_name, q.subscription_id), '[]'::jsonb)
    INTO v_items
    FROM app_private.invoice_quote_rows(v_book, p_month, p_year) q;

  PERFORM app_private.platform_read_record(c_action, 'ok', NULL, 'invoice',
    jsonb_build_object('request', v_request, 'returned', jsonb_array_length(v_items)));

  RETURN jsonb_build_object('ok', true, 'month', p_month, 'year', p_year, 'items', v_items);
END;
$$;

-- ─── 3. Invoice generation (billing.manage) ─────────────────────────────────

CREATE OR REPLACE FUNCTION public.platform_invoices_generate(
  p_month       integer,
  p_year        integer,
  p_company_ids uuid[] DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action        CONSTANT text    := 'invoice.generate';
  c_min_year      CONSTANT integer := 2020;
  c_max_year      CONSTANT integer := 2100;
  -- How many created invoice ids the audit row lists. 500 uuids are about
  -- 20 KB of JSON, under audit_write's 32768-byte bound with room for the rest.
  c_audit_max_ids CONSTANT integer := 500;
  v_book      jsonb;
  q           record;
  v_number    text;
  v_invoice   uuid;
  v_reason    text;
  v_created   jsonb := '[]'::jsonb;
  v_skipped   jsonb := '[]'::jsonb;
  v_after     jsonb;
BEGIN
  IF NOT app_private.platform_rpc_authorize('billing.manage', 'write', c_action, NULL, 'invoice', NULL) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  IF p_month IS NULL OR p_month < 1 OR p_month > 12
     OR p_year IS NULL OR p_year < c_min_year OR p_year > c_max_year
     OR array_position(p_company_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'platform_invoices_generate: invalid arguments' USING ERRCODE = '22023';
  END IF;

  v_book := app_private.plan_price_book();
  IF v_book IS NULL OR app_private.platform_settings_problem('price_book', v_book) IS NOT NULL THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'price_book_unreadable', NULL, 'invoice', NULL,
                                           NULL, jsonb_build_object('month', p_month, 'year', p_year));
  END IF;

  -- generate_invoice_number() takes the year's highest number plus one and
  -- locks nothing; one generator at a time per year keeps two runs from
  -- drawing the same number.
  PERFORM pg_advisory_xact_lock(hashtextextended('platform_invoices_generate:' || p_year::text, 0));

  FOR q IN
    SELECT r.subscription_id, r.company_id, r.amount_cents, r.billing_day
      FROM app_private.invoice_quote_rows(v_book, p_month, p_year) r
     WHERE p_company_ids IS NULL OR r.company_id = ANY (p_company_ids)
     ORDER BY r.subscription_created_at DESC, r.subscription_id
  LOOP
    v_reason := NULL;

    IF EXISTS (SELECT 1 FROM public.subscription_invoices i
                WHERE i.company_id = q.company_id
                  AND i.invoice_month = p_month
                  AND i.invoice_year = p_year) THEN
      v_reason := 'already_invoiced';
    ELSIF q.amount_cents IS NULL THEN
      v_reason := 'quote_unavailable';
    ELSE
      v_number := public.generate_invoice_number(p_year);
      IF v_number IS NULL THEN
        v_reason := 'number_unavailable';
      ELSE
        BEGIN
          INSERT INTO public.subscription_invoices
            (company_id, subscription_id, invoice_month, invoice_year, invoice_number,
             amount, status, payment_method, due_date)
          VALUES
            (q.company_id, q.subscription_id, p_month, p_year, v_number,
             round(q.amount_cents::numeric / 100, 2), 'open', 'cash',
             make_date(p_year, p_month, least(greatest(coalesce(q.billing_day, 1), 1), 28)))
          RETURNING id INTO v_invoice;
        EXCEPTION
          WHEN unique_violation THEN
            -- The period's UNIQUE or the number's: a writer outside this lock
            -- got there first. Which one is read back, not parsed from a name.
            v_reason := CASE WHEN EXISTS (SELECT 1 FROM public.subscription_invoices i
                                            WHERE i.company_id = q.company_id
                                              AND i.invoice_month = p_month
                                              AND i.invoice_year = p_year)
                             THEN 'already_invoiced' ELSE 'number_taken' END;
          WHEN data_exception OR integrity_constraint_violation THEN
            v_reason := 'invalid';
        END;
      END IF;
    END IF;

    IF v_reason IS NULL THEN
      v_created := v_created || jsonb_build_array(jsonb_build_object(
        'company_id', q.company_id, 'subscription_id', q.subscription_id,
        'invoice_id', v_invoice, 'invoice_number', v_number));
    ELSE
      v_skipped := v_skipped || jsonb_build_array(jsonb_build_object(
        'company_id', q.company_id, 'subscription_id', q.subscription_id, 'reason', v_reason));
    END IF;
  END LOOP;

  -- A company the caller named that holds no active subscription is said, not
  -- dropped: the modal showed it, so the operator expects an answer for it.
  SELECT v_skipped || coalesce(jsonb_agg(jsonb_build_object(
           'company_id', x.company_id, 'subscription_id', NULL, 'reason', 'no_active_subscription')
           ORDER BY x.company_id), '[]'::jsonb)
    INTO v_skipped
    FROM (SELECT DISTINCT u.company_id
            FROM unnest(p_company_ids) AS u(company_id)
           WHERE NOT EXISTS (SELECT 1 FROM public.company_subscriptions s
                              WHERE s.company_id = u.company_id AND s.status = 'active')) x;

  v_after := jsonb_build_object(
    'month',                 p_month,
    'year',                  p_year,
    'requested_companies',   cardinality(p_company_ids),
    'created',               jsonb_array_length(v_created),
    'skipped',               jsonb_array_length(v_skipped),
    'skipped_by_reason',     (SELECT coalesce(jsonb_object_agg(k.reason, k.n), '{}'::jsonb)
                                FROM (SELECT e ->> 'reason' AS reason, count(*) AS n
                                        FROM jsonb_array_elements(v_skipped) e
                                       GROUP BY 1) k),
    'invoice_ids',           (SELECT coalesce(jsonb_agg(e -> 'invoice_id' ORDER BY o), '[]'::jsonb)
                                FROM jsonb_array_elements(v_created) WITH ORDINALITY AS t(e, o)
                               WHERE o <= c_audit_max_ids),
    'invoice_ids_truncated', jsonb_array_length(v_created) > c_audit_max_ids);

  RETURN app_private.platform_rpc_finish('write', c_action, NULL, NULL, 'invoice', NULL, NULL, v_after,
                                         jsonb_build_object('created', v_created, 'skipped', v_skipped));
END;
$$;

-- ─── 3b. platform_edge_audit_actions: the /set-role row goes ────────────────

-- 20261016140000's list without ('platform_staff_role.set', 'write',
-- 'staff.manage'). Self-check 8 re-asserts the twelve rows that stay, and
-- supabase/functions/_shared/platform-access-actions.test.ts reads this
-- definition, the newest, against the route tables.
CREATE OR REPLACE FUNCTION app_private.platform_edge_audit_actions()
RETURNS TABLE (action text, category text, capability text)
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT a.action, a.category, a.capability
    FROM (VALUES
      ('manage_users.list',            'read',  'business.read'),
      ('manage_users.create',          'write', 'company_users.manage'),
      ('manage_users.update',          'write', 'company_users.manage'),
      ('manage_users.set_status',      'write', 'company_users.manage'),
      ('manage_users.resend_invite',   'write', 'company_users.manage'),
      ('manage_users.reset_password',  'write', 'company_users.manage'),
      ('manage_users.delete',          'write', 'company_users.manage'),
      ('manage_users.unknown',         'write', NULL),
      ('activation_code.generate',     'write', 'codes.manage'),
      ('platform_staff_invite.create', 'write', 'staff.manage'),
      ('platform_staff_invite.resend', 'write', 'staff.manage'),
      -- 20261016140000: the platform-staff function's /delete-company route. Its
      -- attempt row is written before the first thing is deleted.
      ('platform_company_hard_delete.execute', 'write', 'companies.hard_delete')
    ) AS a(action, category, capability);
$$;

-- ─── 4. Ownership and privileges ────────────────────────────────────────────

-- Each reaches app_private, so each belongs to the role that runs the
-- migrations (20260916110010); CREATE OR REPLACE keeps an existing owner.
ALTER FUNCTION public.platform_referral_code_save(uuid, text, text, text, boolean) OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_referral_code_set_active(uuid, boolean)              OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_referral_code_delete(uuid)                           OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.invoice_quote_rows(jsonb, integer, integer)              OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_invoice_quotes(integer, integer)                     OWNER TO CURRENT_USER;
ALTER FUNCTION public.platform_invoices_generate(integer, integer, uuid[])          OWNER TO CURRENT_USER;
ALTER FUNCTION app_private.platform_edge_audit_actions()                            OWNER TO CURRENT_USER;

-- Supabase's default privileges grant EXECUTE on every new function to PUBLIC,
-- anon, authenticated and service_role, so each gets its own REVOKE. The
-- service role has no auth.uid() to be authorized or recorded as.
REVOKE ALL ON FUNCTION public.platform_referral_code_save(uuid, text, text, text, boolean) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_referral_code_set_active(uuid, boolean)              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_referral_code_delete(uuid)                           FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.invoice_quote_rows(jsonb, integer, integer)              FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_invoice_quotes(integer, integer)                     FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.platform_invoices_generate(integer, integer, uuid[])          FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION app_private.platform_edge_audit_actions()                            FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.platform_referral_code_save(uuid, text, text, text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_referral_code_set_active(uuid, boolean)              TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_referral_code_delete(uuid)                           TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_invoice_quotes(integer, integer)                     TO authenticated;
GRANT EXECUTE ON FUNCTION public.platform_invoices_generate(integer, integer, uuid[])          TO authenticated;

-- ─── 5. Self-check ──────────────────────────────────────────────────────────

DO $$
DECLARE
  c_rpcs CONSTANT text[] := ARRAY[
    'public.platform_referral_code_save(uuid,text,text,text,boolean)',
    'public.platform_referral_code_set_active(uuid,boolean)',
    'public.platform_referral_code_delete(uuid)',
    'public.platform_invoices_generate(integer,integer,uuid[])',
    'public.platform_invoice_quotes(integer,integer)'];
  v_sig     text;
  v_fn      regprocedure;
  v_owner   oid;
  v_helper  oid;
  v_missing text;
  v_wrong   text;
BEGIN
  -- The owner every app_private-reaching function must have: the owner of the
  -- helper they all call.
  SELECT p.proowner INTO v_owner FROM pg_proc p
   WHERE p.oid = 'app_private.platform_rpc_authorize(text,text,text,uuid,text,text)'::regprocedure;

  FOREACH v_sig IN ARRAY c_rpcs LOOP
    v_fn := v_sig::regprocedure;

    -- 1. SECURITY DEFINER, VOLATILE, search_path pinned, the helpers' owner.
    IF NOT EXISTS (SELECT 1 FROM pg_proc p
                    WHERE p.oid = v_fn
                      AND p.prosecdef
                      AND p.provolatile = 'v'
                      AND p.proconfig @> ARRAY['search_path=pg_catalog, public']
                      AND p.proowner = v_owner) THEN
      RAISE EXCEPTION '20261203100000 self-check 1: % is not SECURITY DEFINER, VOLATILE, search_path-pinned and owned like the helpers', v_sig;
    END IF;

    -- 2. EXECUTE for authenticated alone: not PUBLIC, not anon, not the service role.
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('service_role', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
                   WHERE p.oid = v_fn AND a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION '20261203100000 self-check 2: EXECUTE on % is not authenticated alone', v_sig;
    END IF;
  END LOOP;

  -- 3. The quote helper: invoker, the helpers' owner, nobody the API serves.
  v_helper := 'app_private.invoice_quote_rows(jsonb,integer,integer)'::regprocedure;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = v_helper AND (p.prosecdef OR p.proowner <> v_owner))
     OR has_function_privilege('anon', v_helper, 'EXECUTE')
     OR has_function_privilege('authenticated', v_helper, 'EXECUTE')
     OR has_function_privilege('service_role', v_helper, 'EXECUTE') THEN
    RAISE EXCEPTION '20261203100000 self-check 3: app_private.invoice_quote_rows is a definer, owned otherwise, or reachable';
  END IF;

  -- 4. One source for the price: the quotes and the generator read the helper,
  -- and neither computes an amount of its own.
  IF EXISTS (SELECT 1 FROM pg_proc p
              WHERE p.oid IN ('public.platform_invoice_quotes(integer,integer)'::regprocedure,
                              'public.platform_invoices_generate(integer,integer,uuid[])'::regprocedure)
                AND (p.prosrc NOT LIKE '%app_private.invoice_quote_rows(v_book, p_month, p_year)%'
                     OR p.prosrc LIKE '%invoice_amount_cents%')) THEN
    RAISE EXCEPTION '20261203100000 self-check 4: the quotes or the generator does not price through app_private.invoice_quote_rows';
  END IF;

  -- 5. The direct write policies stay for this release: a rollback's browser
  -- still writes through them. Retiring them is the next release's.
  SELECT string_agg(w.tbl || '.' || w.pol, ', ') INTO v_missing
    FROM (VALUES ('referrals', 'super_admin_insert_referrals'),
                 ('referrals', 'super_admin_update_referrals'),
                 ('referrals', 'super_admin_delete_referrals'),
                 ('subscription_invoices', 'subscription_invoices_insert')) AS w(tbl, pol)
   WHERE NOT EXISTS (SELECT 1 FROM pg_policies p
                      WHERE p.schemaname = 'public' AND p.tablename = w.tbl AND p.policyname = w.pol);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION '20261203100000 self-check 5: the direct write policies must stay this release, missing: %', v_missing;
  END IF;

  -- 6. Exactly one function body INSERTs an invoice: the generator. No
  -- function did before it (the modal inserted from the browser), and a second
  -- writer would number and price invoices by a rule of its own.
  SELECT string_agg(p.oid::regprocedure::text, ', ' ORDER BY p.oid::regprocedure::text) INTO v_wrong
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname IN ('public', 'app_private')
     AND p.prosrc ~* 'insert\s+into\s+(public\.)?subscription_invoices\M'
     AND p.oid <> 'public.platform_invoices_generate(integer,integer,uuid[])'::regprocedure;
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION '20261203100000 self-check 6: a function other than platform_invoices_generate inserts invoices: %', v_wrong;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = 'public.platform_invoices_generate(integer,integer,uuid[])'::regprocedure
                    AND p.prosrc ~* 'insert\s+into\s+(public\.)?subscription_invoices\M') THEN
    RAISE EXCEPTION '20261203100000 self-check 6b: the inserter sweep no longer recognises the generator, so it would pass anything';
  END IF;

  -- 7. The audit cap stays where the bound is: audit_write refuses a value
  -- above 32768 bytes, and the listed ids must fit with room for the rest.
  IF NOT EXISTS (SELECT 1 FROM pg_proc p
                  WHERE p.oid = 'public.platform_invoices_generate(integer,integer,uuid[])'::regprocedure
                    AND p.prosrc LIKE '%c_audit_max_ids CONSTANT integer := 500;%') THEN
    RAISE EXCEPTION '20261203100000 self-check 7: the generator''s audit id cap moved; re-measure it against audit_write''s bound';
  END IF;

  -- 8. The edge list lost the /set-role row and nothing else: the twelve
  -- rows of 20261016140000 that stay, exactly, with their category and
  -- capability.
  SELECT string_agg(format('%s/%s/%s', d.action, d.category, coalesce(d.capability, 'NULL')), ', ')
    INTO v_wrong
    FROM ((SELECT * FROM app_private.platform_edge_audit_actions()
           EXCEPT
           SELECT * FROM (VALUES
             ('manage_users.list',            'read',  'business.read'),
             ('manage_users.create',          'write', 'company_users.manage'),
             ('manage_users.update',          'write', 'company_users.manage'),
             ('manage_users.set_status',      'write', 'company_users.manage'),
             ('manage_users.resend_invite',   'write', 'company_users.manage'),
             ('manage_users.reset_password',  'write', 'company_users.manage'),
             ('manage_users.delete',          'write', 'company_users.manage'),
             ('manage_users.unknown',         'write', NULL),
             ('activation_code.generate',     'write', 'codes.manage'),
             ('platform_staff_invite.create', 'write', 'staff.manage'),
             ('platform_staff_invite.resend', 'write', 'staff.manage'),
             ('platform_company_hard_delete.execute', 'write', 'companies.hard_delete')
           ) AS k(action, category, capability))
          UNION ALL
          (SELECT * FROM (VALUES
             ('manage_users.list',            'read',  'business.read'),
             ('manage_users.create',          'write', 'company_users.manage'),
             ('manage_users.update',          'write', 'company_users.manage'),
             ('manage_users.set_status',      'write', 'company_users.manage'),
             ('manage_users.resend_invite',   'write', 'company_users.manage'),
             ('manage_users.reset_password',  'write', 'company_users.manage'),
             ('manage_users.delete',          'write', 'company_users.manage'),
             ('manage_users.unknown',         'write', NULL),
             ('activation_code.generate',     'write', 'codes.manage'),
             ('platform_staff_invite.create', 'write', 'staff.manage'),
             ('platform_staff_invite.resend', 'write', 'staff.manage'),
             ('platform_company_hard_delete.execute', 'write', 'companies.hard_delete')
           ) AS k(action, category, capability)
           EXCEPT
           SELECT * FROM app_private.platform_edge_audit_actions())) d;
  IF v_wrong IS NOT NULL
     OR (SELECT count(*) FROM app_private.platform_edge_audit_actions()) <> 12 THEN
    RAISE EXCEPTION '20261203100000 self-check 8: the edge action list differs from 20261016140000''s less /set-role: %', v_wrong;
  END IF;
  IF has_function_privilege('authenticated', 'app_private.platform_edge_audit_actions()', 'EXECUTE')
     OR has_function_privilege('anon', 'app_private.platform_edge_audit_actions()', 'EXECUTE') THEN
    RAISE EXCEPTION '20261203100000 self-check 8b: app_private.platform_edge_audit_actions() is executable by an API role';
  END IF;
END $$;
