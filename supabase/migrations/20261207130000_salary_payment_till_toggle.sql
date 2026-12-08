/*
  # A cash salary payment can be put into the Kassenbuch, and taken out again

  ## What this is

  Owner, 07.12.2026: a new checkbox "In Kassenbuch eintragen" on a new salary
  payment, and a switch on every row of the payment history, so that the
  administrator decides per payment whether the cash left the till, and can
  change that decision at any time.

  Until now a manual cash salary payment never reached `cash_movements`: the
  receipt issued for it (20261004110000) books nothing on purpose, because "the
  money left whenever it left". This is the owner's answer to that: the
  decision is explicit, per payment, and it is booked on the payment's date.

  ## One RPC does both directions

  `public.salary_payment_till_set(p_payment_id, p_in_till)` answers a jsonb
  `{ok, reason, in_till, movement_id}`. A refusal is a RETURN VALUE with a
  stable `reason`, never an exception, so a screen can map it to a sentence.
  The one exception is a platform context, which raises 42501 with HINT
  `platform_session_not_allowed` before anything is read, like
  `record_cash_movement`: a till entry is a statement about cash that somebody
  in the company witnessed.

  Order of the refusals:

    1. a platform account inside a context, either mode: raises;
    2. no caller, no active company, or `current_role_permits('salaries',
       true)` false: `not_authorized`;
    3. an incomplete request: `invalid_request`;
    4. the payment, locked FOR NO KEY UPDATE and bound to the caller's company,
       missing: `not_found`;
    5. not a cash payment: `not_cash`;
    6. a payment created by a Gehaltsquittung: `receipt_payment`, its receipt
       already booked the till;
    7. a weekly "Bar zurueck" retention: `retained_cash`, that money never
       entered the till (06.10.2026);
    8. a payment whose amount is NULL or not positive: `invalid_amount`. The
       ledger's own CHECK wants a positive amount, so without this answer the
       INSERT would raise 23514 out of the function and the screen could only
       say "unexpected". Production's `salary_payments` carries NOT NULL and
       `salary_payments_amount_check (amount > 0)` today, so no such row exists;
       the branch is the function's own answer should that constraint ever go,
       and the kit proves it with the constraint dropped inside its transaction.

  A payment that carries an ISSUED receipt (`books_cash = false`) is NOT
  refused. That receipt booked nothing, and these payments are exactly the
  overstatement the owner is answering; the movement's description names the
  receipt number.

  Putting in is one INSERT ... ON CONFLICT (source_type, source_id) DO NOTHING:
  the UNIQUE constraint is the lock, so a retry is the same row. The movement is
  an outgoing `salary_payment` of the payment's amount on the payment's date.

  Taking out is one DELETE, bounded to this one kind and this one payment. This
  is the FIRST DELETE on `cash_movements` in the codebase, and it is deliberate:
  the Gehaltsquittung keeps its Storno-row idiom (a receipt is a document that
  stays), while this kind is a toggle the owner asked to be reversible, so a
  Storno pair per click would only fill the ledger. The table still has no write
  policy and no write grant for a client role; the function is the only way.

  ## A booked payment cannot change under its booking

  `salary_payments_till_guard` refuses (42501, HINT `payment_in_till`) a change
  of amount, date, type, salary or company, and any delete, while a
  `salary_payment` movement of that payment exists. A change of the description
  alone passes. It fires at any trigger depth, so deleting a salary cannot
  orphan a till row, and it stands aside once the company row is gone, the
  20261016140000 pattern, so a company hard delete still runs.

  ## Compatibility

  Additive: a wider CHECK, one function, one trigger. The previous release reads
  an unknown source type as `other` and still counts its direction. No
  SCHEMA_EPOCH bump.
*/

-- ─── 1. The CHECK domain ────────────────────────────────────────────────────

ALTER TABLE public.cash_movements
  DROP CONSTRAINT IF EXISTS cash_movements_source_type_check;

ALTER TABLE public.cash_movements
  ADD CONSTRAINT cash_movements_source_type_check
  CHECK (source_type IN ('gehaltsquittung', 'gehaltsquittung_storno', 'manual_in', 'manual_out',
                         'salary_payment'));

-- ─── 2. The RPC ─────────────────────────────────────────────────────────────

CREATE FUNCTION public.salary_payment_till_set(p_payment_id uuid, p_in_till boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_caller  uuid := auth.uid();
  v_company uuid := public.get_active_company_id();
  v_pay     record;
  v_info    record;
  v_gq      text;
  v_desc    text;
  v_mid     uuid;
BEGIN
  -- A platform account inside a context: a company, and no membership.
  IF v_company IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.user_profiles up
                      WHERE up.user_id = v_caller AND up.company_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Kassenbuchungen werden nur im eigenen Unternehmen erfasst, nie aus einer Plattform-Sitzung heraus.'
      USING ERRCODE = '42501', HINT = 'platform_session_not_allowed';
  END IF;

  IF v_caller IS NULL OR v_company IS NULL OR NOT public.current_role_permits('salaries', true) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_authorized', 'in_till', NULL, 'movement_id', NULL);
  END IF;

  IF p_payment_id IS NULL OR p_in_till IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_request', 'in_till', NULL, 'movement_id', NULL);
  END IF;

  SELECT sp.id, sp.salary_id, sp.payment_type, sp.amount, sp.payment_date, sp.source_type
    INTO v_pay
    FROM public.salary_payments sp
   WHERE sp.id = p_payment_id AND sp.company_id = v_company
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found', 'in_till', NULL, 'movement_id', NULL);
  END IF;

  IF v_pay.payment_type IS DISTINCT FROM 'cash' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_cash', 'in_till', NULL, 'movement_id', NULL);
  END IF;
  IF v_pay.source_type IS NOT DISTINCT FROM 'gehaltsquittung' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'receipt_payment', 'in_till', NULL, 'movement_id', NULL);
  END IF;
  IF v_pay.source_type IS NOT DISTINCT FROM 'weekly_cash_difference' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'retained_cash', 'in_till', NULL, 'movement_id', NULL);
  END IF;
  -- cash_movements.amount is CHECK (amount > 0). salary_payments has its own
  -- positive-amount CHECK today, so this is the function's answer for the day
  -- that constraint is loosened, not a case a screen meets now.
  IF v_pay.amount IS NULL OR v_pay.amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_amount', 'in_till', NULL, 'movement_id', NULL);
  END IF;

  IF NOT p_in_till THEN
    DELETE FROM public.cash_movements m
     WHERE m.company_id = v_company
       AND m.source_type = 'salary_payment'
       AND m.source_id = p_payment_id;
    RETURN jsonb_build_object('ok', true, 'reason', NULL, 'in_till', false, 'movement_id', NULL);
  END IF;

  SELECT d.name AS driver_name, s.period_start, s.period_end
    INTO v_info
    FROM public.salaries s
    LEFT JOIN public.drivers d ON d.id = s.driver_id
   WHERE s.id = v_pay.salary_id;

  SELECT r.receipt_number INTO v_gq
    FROM public.salary_cash_receipts r
   WHERE r.salary_payment_id = p_payment_id AND r.status = 'confirmed' AND NOT r.books_cash
   LIMIT 1;

  v_desc := btrim('Gehaltszahlung ' || COALESCE(btrim(v_info.driver_name), '') || ' '
                  || COALESCE(to_char(v_info.period_start, 'DD.MM.YYYY'), '')
                  || '–'
                  || COALESCE(to_char(v_info.period_end, 'DD.MM.YYYY'), '')
                  || COALESCE(' ' || v_gq, ''));

  INSERT INTO public.cash_movements (
    company_id, direction, amount, movement_date, source_type, source_id, description, created_by
  ) VALUES (
    v_company, 'out', v_pay.amount, v_pay.payment_date, 'salary_payment', p_payment_id, v_desc, v_caller
  )
  ON CONFLICT (source_type, source_id) DO NOTHING
  RETURNING id INTO v_mid;

  IF v_mid IS NULL THEN
    SELECT m.id INTO v_mid FROM public.cash_movements m
     WHERE m.company_id = v_company
       AND m.source_type = 'salary_payment' AND m.source_id = p_payment_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'reason', NULL, 'in_till', true, 'movement_id', v_mid);
END;
$$;

COMMENT ON FUNCTION public.salary_payment_till_set(uuid, boolean) IS
  'Books a manual cash salary payment into cash_movements as an outgoing salary_payment on the payment date (p_in_till true), or removes that one row again (false). The only writer of the kind; refuses a platform context; refusals are return values.';

REVOKE ALL ON FUNCTION public.salary_payment_till_set(uuid, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.salary_payment_till_set(uuid, boolean) TO authenticated;

-- ─── 3. A booked payment cannot change under its booking ────────────────────

-- SECURITY DEFINER on purpose, like drivers_delete_guard (20261127130000) and
-- the stand-aside guards of 20261016140000: the two questions below, "is there a
-- till row for this payment" and "is the company row still there", must be
-- answered from the data and not from what the caller's row security lets the
-- caller see. As an invoker, a caller who cannot see the movement or the company
-- row would read "no booking" or "company gone" and the refusal would be
-- skipped. The rule "the trigger function must stay SECURITY INVOKER" belongs to
-- refuse_direct_subscription_write and the audit purge, which tell roles apart
-- by current_user; this guard reads no role, no claim and no setting, so
-- running as its owner changes nothing but what it can see. It names no
-- app_private object and nobody is granted EXECUTE: a trigger needs none.
CREATE FUNCTION public.guard_salary_payment_in_till()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  -- A statement that names a column without changing it (a form that sends the
  -- whole row back with a new description) is not a change.
  IF TG_OP = 'UPDATE'
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.payment_date IS NOT DISTINCT FROM OLD.payment_date
     AND NEW.payment_type IS NOT DISTINCT FROM OLD.payment_type
     AND NEW.salary_id IS NOT DISTINCT FROM OLD.salary_id
     AND NEW.company_id IS NOT DISTINCT FROM OLD.company_id THEN
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM public.cash_movements m
              WHERE m.source_type = 'salary_payment' AND m.source_id = OLD.id)
     -- The refusal protects a live company's record. A company row that is
     -- already gone is a hard delete's cascade, which has to be able to finish.
     AND EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id) THEN
    RAISE EXCEPTION 'Diese Zahlung ist im Kassenbuch eingetragen: zuerst aus dem Kassenbuch entfernen.'
      USING ERRCODE = '42501', HINT = 'payment_in_till';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_salary_payment_in_till()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER salary_payments_till_guard
  BEFORE UPDATE OF amount, payment_date, payment_type, salary_id, company_id
          OR DELETE ON public.salary_payments
  FOR EACH ROW EXECUTE FUNCTION public.guard_salary_payment_in_till();

-- ─── 4. Self-check ──────────────────────────────────────────────────────────
DO $check$
DECLARE
  v_oid  oid := to_regprocedure('public.salary_payment_till_set(uuid, boolean)');
  v_goid oid := to_regprocedure('public.guard_salary_payment_in_till()');
  v_def  text;
  v_list text[];
BEGIN
  -- 1. The RPC: definer, pinned, granted to authenticated and nobody else.
  IF v_oid IS NULL THEN RAISE EXCEPTION 'till toggle: function missing'; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    RAISE EXCEPTION 'till toggle 1: salary_payment_till_set must be SECURITY DEFINER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_oid AND proconfig IS NOT NULL
                    AND proconfig::text LIKE '%search_path%') THEN
    RAISE EXCEPTION 'till toggle 1: search_path is not pinned';
  END IF;
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('service_role', v_oid, 'EXECUTE')
     OR has_function_privilege('public', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'till toggle 1: anon, service_role or PUBLIC can execute salary_payment_till_set';
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'till toggle 1: authenticated cannot execute salary_payment_till_set';
  END IF;

  -- 2. The gates and the lock are in the body, and the body names no second
  -- cash table and no UPDATE of the ledger.
  v_def := pg_get_functiondef(v_oid);
  IF v_def !~ 'get_active_company_id' OR v_def !~ 'platform_session_not_allowed'
     OR v_def !~ 'current_role_permits' OR v_def !~ 'FOR NO KEY UPDATE' THEN
    RAISE EXCEPTION 'till toggle 2: a gate or the row lock is missing from salary_payment_till_set';
  END IF;
  IF v_def ~* 'FOR UPDATE' THEN
    RAISE EXCEPTION 'till toggle 2: the payment must be locked FOR NO KEY UPDATE, never FOR UPDATE';
  END IF;
  IF v_def ~* 'cash_transactions' OR v_def ~* 'UPDATE\s+public\.cash_movements' THEN
    RAISE EXCEPTION 'till toggle 2: the body names a second cash table or updates the ledger';
  END IF;
  IF v_def ~* 'DELETE\s+FROM\s+(?!public\.cash_movements)' THEN
    RAISE EXCEPTION 'till toggle 2: the only DELETE allowed is the one on cash_movements';
  END IF;

  -- 3. The CHECK domain is exactly the five kinds.
  SELECT array_agg(m.g[1] ORDER BY m.g[1]) INTO v_list
    FROM regexp_matches(
           (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
             WHERE c.conrelid = 'public.cash_movements'::regclass
               AND c.conname = 'cash_movements_source_type_check'),
           '''([a-z_]+)''', 'g') AS m(g);
  IF v_list IS DISTINCT FROM ARRAY['gehaltsquittung', 'gehaltsquittung_storno', 'manual_in',
                                   'manual_out', 'salary_payment']::text[] THEN
    RAISE EXCEPTION 'till toggle 3: cash_movements_source_type_check lists %', v_list;
  END IF;

  -- 4. A client role still cannot write the ledger directly.
  IF has_table_privilege('authenticated', 'public.cash_movements', 'INSERT')
     OR has_table_privilege('authenticated', 'public.cash_movements', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.cash_movements', 'DELETE')
     OR has_table_privilege('anon', 'public.cash_movements', 'INSERT')
     OR has_table_privilege('anon', 'public.cash_movements', 'DELETE') THEN
    RAISE EXCEPTION 'till toggle 4: a client role can write cash_movements directly';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cash_movements'
              AND cmd <> 'SELECT') THEN
    RAISE EXCEPTION 'till toggle 4: cash_movements has a write policy';
  END IF;

  -- 5. The guard: definer, pinned, nobody holds EXECUTE, on the right events,
  -- names nothing private.
  IF v_goid IS NULL THEN RAISE EXCEPTION 'till toggle 5: guard function missing'; END IF;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_goid) THEN
    RAISE EXCEPTION 'till toggle 5: the guard must be SECURITY DEFINER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_goid AND proconfig IS NOT NULL
                    AND proconfig::text LIKE '%search_path%') THEN
    RAISE EXCEPTION 'till toggle 5: the guard''s search_path is not pinned';
  END IF;
  IF has_function_privilege('anon', v_goid, 'EXECUTE')
     OR has_function_privilege('authenticated', v_goid, 'EXECUTE')
     OR has_function_privilege('service_role', v_goid, 'EXECUTE')
     OR has_function_privilege('public', v_goid, 'EXECUTE') THEN
    RAISE EXCEPTION 'till toggle 5: a client role or PUBLIC can execute the guard function';
  END IF;
  IF pg_get_functiondef(v_goid) ~* 'app_private' THEN
    RAISE EXCEPTION 'till toggle 5: the guard names an app_private object';
  END IF;
  SELECT pg_get_triggerdef(t.oid) INTO v_def FROM pg_trigger t
   WHERE t.tgrelid = 'public.salary_payments'::regclass
     AND t.tgname = 'salary_payments_till_guard' AND NOT t.tgisinternal;
  IF v_def IS NULL OR v_def !~ 'UPDATE OF' OR v_def !~ 'DELETE' OR v_def !~ 'BEFORE'
     OR v_def !~ 'amount' OR v_def !~ 'payment_date' OR v_def !~ 'payment_type'
     OR v_def !~ 'salary_id' OR v_def !~ 'FOR EACH ROW' THEN
    RAISE EXCEPTION 'till toggle 5: salary_payments_till_guard is missing or has the wrong shape: %', v_def;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = 'public.salary_payments'::regclass
                  AND t.tgname = 'salary_payments_issued_receipt_guard' AND NOT t.tgisinternal) THEN
    RAISE EXCEPTION 'till toggle 5: the issued-receipt guard is gone';
  END IF;

  RAISE NOTICE 'till toggle: self-check passed';
END
$check$;
