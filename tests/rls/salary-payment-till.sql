/*
  A cash salary payment in the Kassenbuch (20261207130000): the RPC
  salary_payment_till_set and the guard trigger salary_payments_till_guard.

  What this file proves, in order:
    1. the toggle: true books exactly one outgoing salary_payment row (amount,
       date, kind, source_id, description), true twice is still one row, false
       removes that one row and nothing else, false on nothing is a success;
    2. the refusals, in the function's own vocabulary: not_cash,
       receipt_payment, retained_cash, not_found, invalid_request, and
       (2b) invalid_amount;
    3. a payment with an ISSUED receipt is bookable and the description names
       the GQ number (decision 1 of the brief: the receipt booked nothing);
    4. who may: read out of role_permissions, never written down;
    5. a platform context, either mode, is refused before anything is read;
    6. the guard: a booked payment cannot change under its booking, a
       description edit passes, a statement that names a column without
       changing it passes, a salary delete cannot orphan a till row, a company
       hard delete still runs;
    7. 20261003130000's rule still holds: no client role writes cash_movements;
    8. a mutation control for every refusal above: the condition is broken in a
       modified copy of the function (restored afterwards) and the probe must
       notice.

  The kit aborts at the first failure, so every message names its case.
  Runs inside BEGIN ... ROLLBACK. Salary periods in 2023, which no other file
  touches, and fixed ids so a failure names a row.
*/

\set ON_ERROR_STOP on

BEGIN;

CREATE OR REPLACE FUNCTION _pt_as(p_user uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

/* The RPC as p_user: 'ok in_till=<t|f>' on success, the reason on a refusal
   returned as a value, 'ERR <sqlstate> <hint>' on an exception. The two
   refusal classes cannot be confused: a reason is a bare word, an exception
   starts with ERR. */
CREATE OR REPLACE FUNCTION _pt_set(p_user uuid, p_pay uuid, p_in boolean) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v       jsonb;
  v_hint  text;
  v_state text;
BEGIN
  PERFORM _pt_as(p_user);
  SELECT public.salary_payment_till_set(p_pay, p_in) INTO v;
  RESET ROLE;
  RETURN CASE WHEN (v ->> 'ok')::boolean THEN 'ok in_till=' || (v ->> 'in_till') ELSE v ->> 'reason' END;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(v_hint, '-');
END $$;

/* The guard's declared shape: definer, search_path pinned, no EXECUTE for a
   client role or PUBLIC. */
CREATE OR REPLACE FUNCTION _pt_guard_shape() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT p.prosecdef
         AND coalesce(p.proconfig::text LIKE '%search_path%', false)
         AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')
         AND NOT has_function_privilege('public', p.oid, 'EXECUTE')
    FROM pg_proc p WHERE p.oid = 'public.guard_salary_payment_in_till()'::regprocedure
$$;

/* A statement as p_user: 'ok' when it affected rows, 'no_rows' when it matched
   none, otherwise the HINT reason or the SQLSTATE. */
CREATE OR REPLACE FUNCTION _pt_try(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  affected integer;
  v_hint   text;
  v_state  text;
BEGIN
  PERFORM _pt_as(p_user);
  EXECUTE p_sql;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RESET ROLE;
  RETURN CASE WHEN affected > 0 THEN 'ok' ELSE 'no_rows' END;
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN CASE WHEN v_hint ~ '^[a-z_]+$' THEN v_hint ELSE v_state END;
END $$;

CREATE OR REPLACE FUNCTION _pt_eq(p_desc text, p_got anyelement, p_want anyelement) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'FAIL: % — expected %, got %', p_desc, p_want, p_got;
  END IF;
  RAISE NOTICE 'ok  %', p_desc;
END $$;

/* Rows in the till for one payment, as the owner. */
CREATE OR REPLACE FUNCTION _pt_rows(p_pay uuid) RETURNS integer
LANGUAGE sql AS $$
  SELECT count(*)::integer FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p_pay
$$;

/* The mutation machinery: a modified copy of a function, restored afterwards. */
CREATE TEMP TABLE _pt_orig (sig text PRIMARY KEY, def text NOT NULL);

CREATE OR REPLACE FUNCTION _pt_mutate(p_sig regprocedure, p_from text, p_to text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  v_def text := (SELECT def FROM _pt_orig WHERE sig = p_sig::text);
  n     integer;
BEGIN
  n := (length(v_def) - length(replace(v_def, p_from, ''))) / length(p_from);
  IF n <> 1 THEN
    RAISE EXCEPTION 'FAIL: mutation pattern "%" matches % times in %, expected exactly 1', p_from, n, p_sig;
  END IF;
  EXECUTE replace(v_def, p_from, p_to);
END $$;

CREATE OR REPLACE FUNCTION _pt_restore(p_sig regprocedure) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE (SELECT def FROM _pt_orig WHERE sig = p_sig::text);
END $$;

INSERT INTO _pt_orig
SELECT p::text, pg_get_functiondef(p)
  FROM (VALUES ('public.salary_payment_till_set(uuid, boolean)'::regprocedure),
               ('public.guard_salary_payment_in_till()'::regprocedure)) AS v(p);

-- ─── fixtures (as the owner, so RLS does not apply) ─────────────────────────
-- S1 due 1000: P1 manual cash 300 (bookable), P2 bank 100, P3 "Bar zurück" 50,
-- P5 manual cash 200 (gets an issued receipt), P6 manual cash 70.
-- S2 due 500: P4 is made by confirm_salary_cash_payment (a Gehaltsquittung).
-- S3 due 400: P7 manual cash 90, for the salary-delete cascade.
-- A decoy till row of ANOTHER kind carries P1's id as its source_id: the one
-- DELETE is bounded to the kind, and only a decoy can show it.

INSERT INTO auth.users (id, email)
VALUES ('a0000000-0000-4000-8000-0000000000a5', 'supervisor-a-till@test.invalid')
ON CONFLICT (id) DO NOTHING;

INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, is_super_admin, status, must_change_password)
SELECT 'a0000000-0000-4000-8000-0000000000a5', 'supervisor-a-till@test.invalid', 'Supervisor A', 'supervisor',
       (SELECT id FROM roles WHERE name = 'supervisor' AND company_id IS NULL LIMIT 1),
       'c0000000-0000-4000-8000-00000000000a', false, 'active', false
ON CONFLICT (user_id) DO NOTHING;

INSERT INTO salaries (id, company_id, driver_id, period_start, period_end, amount_due, netto_salary, created_by)
VALUES
  ('5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a',
   '2023-02-06', '2023-03-05', 1000.00, NULL, 'a0000000-0000-4000-8000-000000000001'),
  ('5a2b0000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a',
   '2023-04-03', '2023-04-30', 500.00, NULL, 'a0000000-0000-4000-8000-000000000001'),
  ('5a2b0000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a',
   '2023-05-01', '2023-05-28', 400.00, NULL, 'a0000000-0000-4000-8000-000000000001');

INSERT INTO salary_payments (id, salary_id, company_id, payment_type, amount, payment_date, description, payment_category, source_type, created_by)
VALUES
  ('9a2b0000-0000-4000-8000-000000000001', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'cash', 300.00, '2023-03-01', 'Bar', 'Bargehalt', 'manual', 'a0000000-0000-4000-8000-000000000001'),
  ('9a2b0000-0000-4000-8000-000000000002', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'bank', 100.00, '2023-03-01', 'Bank', 'Überweisung', 'manual', 'a0000000-0000-4000-8000-000000000001'),
  ('9a2b0000-0000-4000-8000-000000000003', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'cash', 50.00, '2023-03-01', 'Bar zurück', 'Bargehalt', 'weekly_cash_difference', 'a0000000-0000-4000-8000-000000000001'),
  ('9a2b0000-0000-4000-8000-000000000005', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'cash', 200.00, '2023-03-02', 'Bar mit Quittung', 'Bargehalt', 'manual', 'a0000000-0000-4000-8000-000000000001'),
  ('9a2b0000-0000-4000-8000-000000000006', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
   'cash', 70.00, '2023-03-03', 'Bar loeschbar', 'Bargehalt', 'manual', 'a0000000-0000-4000-8000-000000000001'),
  ('9a2b0000-0000-4000-8000-000000000007', '5a2b0000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-00000000000a',
   'cash', 90.00, '2023-05-10', 'Bar Kaskade', 'Bargehalt', 'manual', 'a0000000-0000-4000-8000-000000000001');

INSERT INTO cash_movements (id, company_id, direction, amount, movement_date, source_type, source_id, description)
VALUES ('c2b00000-0000-4000-8000-0000000000d1', 'c0000000-0000-4000-8000-00000000000a', 'out', 1.00, '2023-03-01',
        'manual_out', '9a2b0000-0000-4000-8000-000000000001', 'decoy: same source_id, another kind');

-- P4: a payment made by a Gehaltsquittung (the older guard forbids forging one).
DO $$
DECLARE r salary_cash_receipts;
BEGIN
  PERFORM _pt_as('a0000000-0000-4000-8000-000000000001');
  r := confirm_salary_cash_payment('e2b00000-0000-4000-8000-000000000001', '5a2b0000-0000-4000-8000-000000000002',
                                   120.00, DATE '2023-04-05', 'Berlin');
  RESET ROLE;
  IF r.salary_payment_id IS NULL THEN RAISE EXCEPTION 'FAIL: fixture: confirm made no payment'; END IF;
END $$;

CREATE TEMP TABLE _pt_state (k text PRIMARY KEY, v text);
INSERT INTO _pt_state VALUES
  ('movements', (SELECT count(*)::text FROM cash_movements)),
  ('p4', (SELECT salary_payment_id::text FROM salary_cash_receipts WHERE company_id = 'c0000000-0000-4000-8000-00000000000a'
           AND salary_id = '5a2b0000-0000-4000-8000-000000000002' LIMIT 1));

-- ─── 1. the toggle ──────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  p1 uuid := '9a2b0000-0000-4000-8000-000000000001';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
  m cash_movements;
  first_id uuid;
BEGIN
  PERFORM _pt_eq('1.1 true on a manual cash payment succeeds', _pt_set(admin_a, p1, true), 'ok in_till=true');
  PERFORM _pt_eq('1.2 exactly one salary_payment row for the payment', _pt_rows(p1), 1);
  SELECT * INTO m FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;
  PERFORM _pt_eq('1.3 direction is out', m.direction, 'out');
  PERFORM _pt_eq('1.4 amount is the payment''s', m.amount, 300.00::numeric);
  PERFORM _pt_eq('1.5 date is the payment date', m.movement_date, DATE '2023-03-01');
  PERFORM _pt_eq('1.6 company is the caller''s', m.company_id, 'c0000000-0000-4000-8000-00000000000a'::uuid);
  PERFORM _pt_eq('1.7 created_by is the caller', m.created_by, admin_a);
  PERFORM _pt_eq('1.8 description names driver and period',
    m.description, 'Gehaltszahlung '
      || (SELECT d.name FROM salary_payments sp JOIN salaries s ON s.id = sp.salary_id
            JOIN drivers d ON d.id = s.driver_id WHERE sp.id = p1)
      || ' 06.02.2023–05.03.2023');
  PERFORM _pt_eq('1.9 the till gained exactly one row', (SELECT count(*) FROM cash_movements)::integer, base + 1);
  first_id := m.id;

  PERFORM _pt_eq('1.10 true twice is still ok', _pt_set(admin_a, p1, true), 'ok in_till=true');
  PERFORM _pt_eq('1.11 true twice is still one row', _pt_rows(p1), 1);
  PERFORM _pt_eq('1.12 and it is the same row',
    (SELECT id FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1), first_id);

  PERFORM _pt_eq('1.13 false succeeds', _pt_set(admin_a, p1, false), 'ok in_till=false');
  PERFORM _pt_eq('1.14 false removes that row', _pt_rows(p1), 0);
  PERFORM _pt_eq('1.15 the table''s count is otherwise unchanged', (SELECT count(*) FROM cash_movements)::integer, base);
  PERFORM _pt_eq('1.16 the decoy of another kind with the same source_id is untouched',
    (SELECT count(*) FROM cash_movements WHERE id = 'c2b00000-0000-4000-8000-0000000000d1')::integer, 1);
  PERFORM _pt_eq('1.17 false on nothing is ok', _pt_set(admin_a, p1, false), 'ok in_till=false');
  PERFORM _pt_eq('1.18 and changes nothing', (SELECT count(*) FROM cash_movements)::integer, base);
END $$;

-- ─── 2. the refusals ────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  admin_b uuid := 'b0000000-0000-4000-8000-000000000001';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
BEGIN
  PERFORM _pt_eq('2.1 a bank payment: not_cash', _pt_set(admin_a, '9a2b0000-0000-4000-8000-000000000002', true), 'not_cash');
  PERFORM _pt_eq('2.2 a payment made by a Gehaltsquittung: receipt_payment',
    _pt_set(admin_a, (SELECT v::uuid FROM _pt_state WHERE k = 'p4'), true), 'receipt_payment');
  PERFORM _pt_eq('2.3 a Bar zurück retention: retained_cash',
    _pt_set(admin_a, '9a2b0000-0000-4000-8000-000000000003', true), 'retained_cash');
  PERFORM _pt_eq('2.4 another company''s payment: not_found',
    _pt_set(admin_b, '9a2b0000-0000-4000-8000-000000000001', true), 'not_found');
  PERFORM _pt_eq('2.5 a payment nobody has: not_found', _pt_set(admin_a, gen_random_uuid(), true), 'not_found');
  PERFORM _pt_eq('2.6 a missing payment id: invalid_request', _pt_set(admin_a, NULL, true), 'invalid_request');
  PERFORM _pt_eq('2.7 a missing flag: invalid_request',
    _pt_set(admin_a, '9a2b0000-0000-4000-8000-000000000001', NULL), 'invalid_request');
  PERFORM _pt_eq('2.8 the refused false of another company removes nothing',
    _pt_set(admin_b, '9a2b0000-0000-4000-8000-000000000001', false), 'not_found');
  PERFORM _pt_eq('2.9 refusals left the till alone', (SELECT count(*) FROM cash_movements)::integer, base);
  PERFORM _pt_eq('2.10 anon cannot execute it',
    has_function_privilege('anon', 'public.salary_payment_till_set(uuid,boolean)', 'EXECUTE'), false);
  PERFORM _pt_eq('2.11 service_role cannot execute it',
    has_function_privilege('service_role', 'public.salary_payment_till_set(uuid,boolean)', 'EXECUTE'), false);
END $$;

-- ─── 2b. a payment with no positive amount: invalid_amount ──────────────────
-- production's salary_payments carries salary_payments_amount_check (amount > 0)
-- and NOT NULL, so such a row cannot exist there; the fixture mirrors that. The
-- RPC's own answer is what is probed, so the constraint is dropped inside this
-- transaction for the probe, the row is removed and the constraint put back.

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  p8 uuid := '9a2b0000-0000-4000-8000-000000000008';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
BEGIN
  ALTER TABLE salary_payments DROP CONSTRAINT salary_payments_amount_check;
  INSERT INTO salary_payments (id, salary_id, company_id, payment_type, amount, payment_date, description, payment_category, source_type, created_by)
  VALUES (p8, '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
          'cash', 0.00, '2023-03-04', 'Bar null', 'Bargehalt', 'manual', admin_a);
  PERFORM _pt_eq('2b.1 a cash payment of 0,00: invalid_amount', _pt_set(admin_a, p8, true), 'invalid_amount');
  PERFORM _pt_eq('2b.2 and the till is untouched', (SELECT count(*) FROM cash_movements)::integer, base);
  DELETE FROM salary_payments WHERE id = p8;
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE salary_payments ADD CONSTRAINT salary_payments_amount_check CHECK (amount > (0)::numeric);
  PERFORM _pt_eq('2b.3 the constraint is back and refuses a zero amount again',
    (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.salary_payments'::regclass
        AND conname = 'salary_payments_amount_check')::integer, 1);
END $$;

-- ─── 3. a payment with an issued receipt is bookable ────────────────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  p5 uuid := '9a2b0000-0000-4000-8000-000000000005';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
  r salary_cash_receipts;
  v_gq text;
BEGIN
  PERFORM _pt_as(admin_a);
  r := issue_salary_cash_receipt('e2b00000-0000-4000-8000-000000000002', p5, 'Berlin');
  RESET ROLE;
  PERFORM _pt_eq('3.1 issuing booked nothing', (SELECT count(*) FROM cash_movements)::integer, base);
  v_gq := r.receipt_number;

  PERFORM _pt_eq('3.2 the issued-receipt payment IS bookable', _pt_set(admin_a, p5, true), 'ok in_till=true');
  PERFORM _pt_eq('3.3 one row for it', _pt_rows(p5), 1);
  PERFORM _pt_eq('3.4 its amount', (SELECT amount FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p5), 200.00::numeric);
  PERFORM _pt_eq('3.5 the description names the GQ number',
    (SELECT description FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p5) LIKE '%' || v_gq, true);
  PERFORM _pt_eq('3.6 and it can be taken out again', _pt_set(admin_a, p5, false), 'ok in_till=false');
  PERFORM _pt_eq('3.7 the till is back where it was', (SELECT count(*) FROM cash_movements)::integer, base);
END $$;

-- ─── 4. who may: read out of role_permissions ───────────────────────────────

DO $$
DECLARE
  p1 uuid := '9a2b0000-0000-4000-8000-000000000001';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
  v_user uuid;
  v_name text;
  v_may boolean;
  n_refused integer := 0;
  n_allowed integer := 0;
BEGIN
  FOR v_name, v_user IN
    SELECT * FROM (VALUES
      ('viewer',     'a0000000-0000-4000-8000-000000000003'::uuid),
      ('editor',     'a0000000-0000-4000-8000-000000000002'::uuid),
      ('supervisor', 'a0000000-0000-4000-8000-0000000000a5'::uuid),
      ('admin',      'a0000000-0000-4000-8000-000000000001'::uuid)) AS t(n, u)
  LOOP
    SELECT COALESCE((SELECT rp.can_edit FROM user_profiles up
                      JOIN role_permissions rp ON rp.role_id = up.role_id AND rp.page_key = 'salaries'
                     WHERE up.user_id = v_user), false) INTO v_may;
    IF v_may THEN
      n_allowed := n_allowed + 1;
      PERFORM _pt_eq('4 ' || v_name || ' holds can_edit on salaries, so it may book', _pt_set(v_user, p1, true), 'ok in_till=true');
      PERFORM _pt_eq('4 ' || v_name || ' may take it out again', _pt_set(v_user, p1, false), 'ok in_till=false');
    ELSE
      n_refused := n_refused + 1;
      PERFORM _pt_eq('4 ' || v_name || ' lacks can_edit on salaries: not_authorized (true)', _pt_set(v_user, p1, true), 'not_authorized');
      PERFORM _pt_eq('4 ' || v_name || ' lacks can_edit on salaries: not_authorized (false)', _pt_set(v_user, p1, false), 'not_authorized');
    END IF;
  END LOOP;
  PERFORM _pt_eq('4 the seed has at least one refused role, so the refusal is measured', n_refused >= 1, true);
  PERFORM _pt_eq('4 the seed has at least one allowed role, so the allowance is measured', n_allowed >= 1, true);
  PERFORM _pt_eq('4 nothing was left booked', (SELECT count(*) FROM cash_movements)::integer, base);
  PERFORM _pt_eq('4 the platform account with no context has no company: not_authorized',
    _pt_set('50000000-0000-4000-8000-000000000001', p1, true), 'not_authorized');
END $$;

-- ─── 5. a platform context, either mode ─────────────────────────────────────

-- GoTrue's session table is not in the fixture; platform_context_open resolves
-- the caller's session against it (company-roles.sql and matrix.sql stub it the
-- same way). It goes with this file's ROLLBACK.
CREATE TABLE IF NOT EXISTS auth.sessions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  not_after  timestamptz
);
INSERT INTO auth.sessions (id, user_id)
VALUES ('5e2b0000-0000-4000-8000-000000000001', '50000000-0000-4000-8000-000000000001')
ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  co_a    uuid := 'c0000000-0000-4000-8000-00000000000a';
  super_u uuid := '50000000-0000-4000-8000-000000000001';
  p1      uuid := '9a2b0000-0000-4000-8000-000000000001';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
  v_open jsonb;
BEGIN
  PERFORM set_config('request.jwt.claim.session_id', '5e2b0000-0000-4000-8000-000000000001', true);

  PERFORM _pt_as(super_u);
  v_open := public.platform_context_open(co_a, 'support', 'PT Ticket');
  RESET ROLE;
  PERFORM _pt_eq('5.1 the owner opens a support session', v_open ->> 'success', 'true');
  PERFORM _pt_eq('5.2 control: inside it the salaries role gate is open',
    _pt_try(super_u, 'SELECT 1 WHERE public.current_role_permits(''salaries'', true)'), 'ok');
  PERFORM _pt_eq('5.3 a support session cannot book',
    _pt_set(super_u, p1, true), 'ERR 42501 platform_session_not_allowed');
  PERFORM _pt_eq('5.4 a support session cannot remove',
    _pt_set(super_u, p1, false), 'ERR 42501 platform_session_not_allowed');
  PERFORM _pt_eq('5.5 refused before the arguments are read',
    _pt_set(super_u, NULL, NULL), 'ERR 42501 platform_session_not_allowed');

  PERFORM _pt_as(super_u);
  v_open := public.platform_context_open(co_a, 'view');
  RESET ROLE;
  PERFORM _pt_eq('5.6 the owner steps down to a view context', v_open ->> 'success', 'true');
  PERFORM _pt_eq('5.7 a view context cannot book, with the same reason',
    _pt_set(super_u, p1, true), 'ERR 42501 platform_session_not_allowed');
  PERFORM _pt_eq('5.8 nor remove', _pt_set(super_u, p1, false), 'ERR 42501 platform_session_not_allowed');
  PERFORM _pt_eq('5.9 the till is untouched', (SELECT count(*) FROM cash_movements)::integer, base);

  PERFORM _pt_as(super_u);
  PERFORM public.platform_context_close();
  RESET ROLE;
END $$;

-- ─── 6. the guard ───────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  p1 uuid := '9a2b0000-0000-4000-8000-000000000001';
  p6 uuid := '9a2b0000-0000-4000-8000-000000000006';
  p7 uuid := '9a2b0000-0000-4000-8000-000000000007';
  s1 uuid := '5a2b0000-0000-4000-8000-000000000001';
  s2 uuid := '5a2b0000-0000-4000-8000-000000000002';
  s3 uuid := '5a2b0000-0000-4000-8000-000000000003';
BEGIN
  PERFORM _pt_eq('6.0 book P1', _pt_set(admin_a, p1, true), 'ok in_till=true');

  PERFORM _pt_eq('6.1 amount edit refused',
    _pt_try(admin_a, format('UPDATE salary_payments SET amount = 301 WHERE id = %L', p1)), 'payment_in_till');
  PERFORM _pt_eq('6.2 and the amount is unchanged', (SELECT amount FROM salary_payments WHERE id = p1), 300.00::numeric);
  PERFORM _pt_eq('6.3 date edit refused',
    _pt_try(admin_a, format('UPDATE salary_payments SET payment_date = ''2023-03-02'' WHERE id = %L', p1)), 'payment_in_till');
  PERFORM _pt_eq('6.4 type edit refused',
    _pt_try(admin_a, format('UPDATE salary_payments SET payment_type = ''bank'' WHERE id = %L', p1)), 'payment_in_till');
  PERFORM _pt_eq('6.5 moving it to another salary refused',
    _pt_try(admin_a, format('UPDATE salary_payments SET salary_id = %L WHERE id = %L', s2, p1)), 'payment_in_till');
  PERFORM _pt_eq('6.6 delete refused',
    _pt_try(admin_a, format('DELETE FROM salary_payments WHERE id = %L', p1)), 'payment_in_till');
  PERFORM _pt_eq('6.7 and the payment is still there', (SELECT count(*) FROM salary_payments WHERE id = p1)::integer, 1);
  PERFORM _pt_eq('6.8 a description edit passes',
    _pt_try(admin_a, format('UPDATE salary_payments SET description = ''Bar, korrigiert'' WHERE id = %L', p1)), 'ok');
  PERFORM _pt_eq('6.9 a statement that names the amount without changing it passes',
    _pt_try(admin_a, format('UPDATE salary_payments SET amount = amount, description = ''Bar 2'' WHERE id = %L', p1)), 'ok');

  -- A salary delete cascades to its payments (trigger depth 2) and must not orphan a till row.
  PERFORM _pt_eq('6.10 book P7', _pt_set(admin_a, p7, true), 'ok in_till=true');
  PERFORM _pt_eq('6.11 deleting its salary is refused at any depth',
    _pt_try(admin_a, format('DELETE FROM salaries WHERE id = %L', s3)), 'payment_in_till');
  PERFORM _pt_eq('6.12 and the salary is still there', (SELECT count(*) FROM salaries WHERE id = s3)::integer, 1);
  PERFORM _pt_eq('6.13 and the till row is still there', _pt_rows(p7), 1);

  -- Taking it out lifts the guard.
  PERFORM _pt_eq('6.14 take P7 out', _pt_set(admin_a, p7, false), 'ok in_till=false');
  PERFORM _pt_eq('6.15 now its salary can be deleted',
    _pt_try(admin_a, format('DELETE FROM salaries WHERE id = %L', s3)), 'ok');
  PERFORM _pt_eq('6.16 and the payment went with it', (SELECT count(*) FROM salary_payments WHERE id = p7)::integer, 0);

  PERFORM _pt_eq('6.17 take P1 out', _pt_set(admin_a, p1, false), 'ok in_till=false');
  PERFORM _pt_eq('6.18 the amount edit now passes',
    _pt_try(admin_a, format('UPDATE salary_payments SET amount = 301 WHERE id = %L', p1)), 'ok');
  PERFORM _pt_eq('6.19 an unbooked payment can be deleted',
    _pt_try(admin_a, format('DELETE FROM salary_payments WHERE id = %L', p6)), 'ok');
  PERFORM _pt_eq('6.20 control: booking it again after the edit books the new amount',
    _pt_set(admin_a, p1, true), 'ok in_till=true');
  PERFORM _pt_eq('6.21 the booked amount is 301',
    (SELECT amount FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1), 301.00::numeric);
  PERFORM _pt_eq('6.22 put it back', _pt_set(admin_a, p1, false), 'ok in_till=false');
  UPDATE salary_payments SET amount = 300.00 WHERE id = p1;
END $$;

-- A company hard delete with a booked payment still succeeds.
DO $$
DECLARE
  co_c    uuid := 'cc2b0000-0000-4000-8000-0000000000c1';
  user_c  uuid := 'cc2b0000-0000-4000-8000-000000000001';
  drv_c   uuid := 'cc2b0000-0000-4000-8000-0000000000d1';
  sal_c   uuid := 'cc2b0000-0000-4000-8000-0000000000e1';
  pay_c   uuid := 'cc2b0000-0000-4000-8000-0000000000f1';
BEGIN
  -- Fixtures are written as the owner: a JWT subject left set by an earlier
  -- section would make the profile guard refuse the insert.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
  VALUES (co_c, 'Test C', 'test-c-till', 'approved', 'active', 'basic', 'active');
  INSERT INTO auth.users (id, email) VALUES (user_c, 'admin-c-till@test.invalid');
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, is_super_admin, status, must_change_password)
  VALUES (user_c, 'admin-c-till@test.invalid', 'Admin C', 'admin',
          (SELECT id FROM roles WHERE name = 'admin' AND company_id IS NULL LIMIT 1), co_c, false, 'active', false);
  INSERT INTO drivers (id, company_id, name) VALUES (drv_c, co_c, 'Driver C');
  INSERT INTO salaries (id, company_id, driver_id, period_start, period_end, amount_due, created_by)
  VALUES (sal_c, co_c, drv_c, '2023-06-05', '2023-07-02', 100.00, user_c);
  INSERT INTO salary_payments (id, salary_id, company_id, payment_type, amount, payment_date, description, payment_category, source_type, created_by)
  VALUES (pay_c, sal_c, co_c, 'cash', 40.00, '2023-06-20', 'Bar C', 'Bargehalt', 'manual', user_c);

  PERFORM _pt_eq('6.23 company C books its payment', _pt_set(user_c, pay_c, true), 'ok in_till=true');
  PERFORM _pt_eq('6.24 a salary_payment row exists for it', _pt_rows(pay_c), 1);
  PERFORM _pt_eq('6.25 control: while the company stands, its payment cannot be deleted',
    _pt_try(user_c, format('DELETE FROM salary_payments WHERE id = %L', pay_c)), 'payment_in_till');

  DELETE FROM user_profiles WHERE company_id = co_c;
  DELETE FROM companies WHERE id = co_c;
  PERFORM _pt_eq('6.26 the company hard delete ran, booked payment and all',
    (SELECT count(*) FROM companies WHERE id = co_c)::integer, 0);
  PERFORM _pt_eq('6.27 its payment went', (SELECT count(*) FROM salary_payments WHERE id = pay_c)::integer, 0);
  PERFORM _pt_eq('6.28 and its till row went', (SELECT count(*) FROM cash_movements WHERE company_id = co_c)::integer, 0);
END $$;

-- 6.29: the guard is a SECURITY DEFINER with a pinned search_path and no
-- EXECUTE for anybody a client can be, because it must read the movement and
-- the company row whatever the caller's row security shows. (M15 breaks it.)
DO $$
BEGIN
  PERFORM _pt_eq('6.29 the guard function is SECURITY DEFINER, pinned, with no client EXECUTE', _pt_guard_shape(), true);
END $$;

-- ─── 7. 20261003130000's rule: no client role writes the ledger ─────────────

DO $$
DECLARE
  admin_a uuid := 'a0000000-0000-4000-8000-000000000001';
  p1 uuid := '9a2b0000-0000-4000-8000-000000000001';
  v_mid uuid;
BEGIN
  PERFORM _pt_eq('7.1 book P1', _pt_set(admin_a, p1, true), 'ok in_till=true');
  SELECT id INTO v_mid FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;

  PERFORM _pt_eq('7.2 authenticated holds no INSERT, UPDATE or DELETE on cash_movements',
    has_table_privilege('authenticated', 'public.cash_movements', 'INSERT')
      OR has_table_privilege('authenticated', 'public.cash_movements', 'UPDATE')
      OR has_table_privilege('authenticated', 'public.cash_movements', 'DELETE'), false);
  PERFORM _pt_eq('7.3 anon holds no INSERT or DELETE on cash_movements',
    has_table_privilege('anon', 'public.cash_movements', 'INSERT')
      OR has_table_privilege('anon', 'public.cash_movements', 'DELETE'), false);
  PERFORM _pt_eq('7.4 cash_movements has no write policy',
    (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'cash_movements' AND cmd <> 'SELECT')::integer, 0);
  PERFORM _pt_eq('7.5 a direct INSERT is refused',
    _pt_try(admin_a, format('INSERT INTO cash_movements (company_id, direction, amount, movement_date, source_type, source_id) '
                            'VALUES (%L, ''out'', 5, ''2023-03-01'', ''salary_payment'', gen_random_uuid())',
                            'c0000000-0000-4000-8000-00000000000a')), '42501');
  PERFORM _pt_eq('7.6 a direct DELETE of the booked row is refused',
    _pt_try(admin_a, format('DELETE FROM cash_movements WHERE id = %L', v_mid)), '42501');
  PERFORM _pt_eq('7.7 a direct UPDATE of the booked row is refused',
    _pt_try(admin_a, format('UPDATE cash_movements SET amount = 1 WHERE id = %L', v_mid)), '42501');
  PERFORM _pt_eq('7.8 the booked row is untouched', _pt_rows(p1), 1);
  PERFORM _pt_eq('7.9 put it back', _pt_set(admin_a, p1, false), 'ok in_till=false');
END $$;

-- ─── 8. mutation controls ───────────────────────────────────────────────────
-- Each one breaks ONE condition in a modified copy of the function, requires
-- the probe to notice, and restores the original before the next. A refusal
-- whose control passes with the condition removed measures nothing.

DO $$
DECLARE
  admin_a  uuid := 'a0000000-0000-4000-8000-000000000001';
  admin_b  uuid := 'b0000000-0000-4000-8000-000000000001';
  viewer_a uuid := 'a0000000-0000-4000-8000-000000000003';
  super_u  uuid := '50000000-0000-4000-8000-000000000001';
  co_a     uuid := 'c0000000-0000-4000-8000-00000000000a';
  p1 uuid := '9a2b0000-0000-4000-8000-000000000001';
  p2 uuid := '9a2b0000-0000-4000-8000-000000000002';
  p3 uuid := '9a2b0000-0000-4000-8000-000000000003';
  p4 uuid := (SELECT v::uuid FROM _pt_state WHERE k = 'p4');
  rpc regprocedure := 'public.salary_payment_till_set(uuid, boolean)';
  grd regprocedure := 'public.guard_salary_payment_in_till()';
  base integer := (SELECT v::integer FROM _pt_state WHERE k = 'movements');
  v_got text;
  v_open jsonb;
BEGIN
  -- M1: the role gate.
  PERFORM _pt_mutate(rpc, 'NOT public.current_role_permits(''salaries'', true)', 'false');
  v_got := _pt_set(viewer_a, p1, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M1 without the role gate a viewer books (the not_authorized probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M1 restored: refused again', _pt_set(viewer_a, p1, true), 'not_authorized');

  -- M2: the company bound of the lookup.
  PERFORM _pt_mutate(rpc, 'AND sp.company_id = v_company', '');
  v_got := _pt_set(admin_b, p1, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M2 without the company bound another company''s payment is found (not_found probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M2 restored: not_found again', _pt_set(admin_b, p1, true), 'not_found');

  -- M3: not_cash.
  PERFORM _pt_mutate(rpc, 'IF v_pay.payment_type IS DISTINCT FROM ''cash'' THEN', 'IF false THEN');
  v_got := _pt_set(admin_a, p2, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p2;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M3 without the cash test a bank payment is booked (not_cash probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M3 restored: not_cash again', _pt_set(admin_a, p2, true), 'not_cash');

  -- M4: receipt_payment.
  PERFORM _pt_mutate(rpc, 'IF v_pay.source_type IS NOT DISTINCT FROM ''gehaltsquittung'' THEN', 'IF false THEN');
  v_got := _pt_set(admin_a, p4, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p4;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M4 without the receipt test a receipt''s payment is booked a second time (receipt_payment probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M4 restored: receipt_payment again', _pt_set(admin_a, p4, true), 'receipt_payment');

  -- M5: retained_cash.
  PERFORM _pt_mutate(rpc, 'IF v_pay.source_type IS NOT DISTINCT FROM ''weekly_cash_difference'' THEN', 'IF false THEN');
  v_got := _pt_set(admin_a, p3, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p3;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M5 without the retention test a Bar zurück payment is booked (retained_cash probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M5 restored: retained_cash again', _pt_set(admin_a, p3, true), 'retained_cash');

  -- M6: idempotency (the UNIQUE is the lock; without DO NOTHING the retry raises).
  PERFORM _pt_mutate(rpc, 'ON CONFLICT (source_type, source_id) DO NOTHING', '');
  PERFORM _pt_set(admin_a, p1, true);
  v_got := _pt_set(admin_a, p1, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M6 without ON CONFLICT the second true raises (the idempotency probe notices)', v_got ~ '^ERR 23505', true);

  -- M7: the one DELETE is bounded to its kind (the decoy shares P1's source_id).
  PERFORM _pt_mutate(rpc, 'AND m.source_type = ''salary_payment''
       AND m.source_id = p_payment_id;
    RETURN', 'AND m.source_id = p_payment_id;
    RETURN');
  PERFORM _pt_set(admin_a, p1, true);
  PERFORM _pt_set(admin_a, p1, false);
  v_got := (SELECT count(*)::text FROM cash_movements WHERE id = 'c2b00000-0000-4000-8000-0000000000d1');
  INSERT INTO cash_movements (id, company_id, direction, amount, movement_date, source_type, source_id, description)
  VALUES ('c2b00000-0000-4000-8000-0000000000d1', co_a, 'out', 1.00, '2023-03-01', 'manual_out', p1, 'decoy: same source_id, another kind')
  ON CONFLICT DO NOTHING;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M7 without the kind bound the DELETE takes the decoy (the bounded-DELETE probe notices)', v_got, '0');
  PERFORM _pt_eq('M7 restored: the decoy survives a false', (_pt_set(admin_a, p1, true), _pt_set(admin_a, p1, false))::text, '("ok in_till=true","ok in_till=false")');
  PERFORM _pt_eq('M7 restored: and is still there',
    (SELECT count(*) FROM cash_movements WHERE id = 'c2b00000-0000-4000-8000-0000000000d1')::integer, 1);

  -- M8: the platform-context refusal.
  PERFORM _pt_as(super_u);
  v_open := public.platform_context_open(co_a, 'support', 'PT mutation');
  RESET ROLE;
  PERFORM _pt_mutate(rpc, 'AND NOT EXISTS (SELECT 1 FROM public.user_profiles up', 'AND false AND NOT EXISTS (SELECT 1 FROM public.user_profiles up');
  v_got := _pt_set(super_u, p1, true);
  DELETE FROM cash_movements WHERE source_type = 'salary_payment' AND source_id = p1;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M8 without the platform check a support session books (the platform probe notices)', v_got, 'ok in_till=true');
  PERFORM _pt_eq('M8 restored: refused again', _pt_set(super_u, p1, true), 'ERR 42501 platform_session_not_allowed');
  PERFORM _pt_as(super_u);
  PERFORM public.platform_context_close();
  RESET ROLE;

  -- M9: the guard's refusal.
  PERFORM _pt_eq('M9 book P1', _pt_set(admin_a, p1, true), 'ok in_till=true');
  PERFORM _pt_mutate(grd, 'IF EXISTS (SELECT 1 FROM public.cash_movements m', 'IF false AND EXISTS (SELECT 1 FROM public.cash_movements m');
  v_got := _pt_try(admin_a, format('UPDATE salary_payments SET amount = 302 WHERE id = %L', p1));
  UPDATE salary_payments SET amount = 300.00 WHERE id = p1;
  PERFORM _pt_restore(grd);
  PERFORM _pt_eq('M9 without the movement test the amount edit passes (the payment_in_till probe notices)', v_got, 'ok');
  PERFORM _pt_eq('M9 restored: refused again',
    _pt_try(admin_a, format('UPDATE salary_payments SET amount = 302 WHERE id = %L', p1)), 'payment_in_till');

  -- M10: a statement that names a column without changing it.
  PERFORM _pt_mutate(grd, 'IF TG_OP = ''UPDATE''', 'IF false');
  v_got := _pt_try(admin_a, format('UPDATE salary_payments SET amount = amount WHERE id = %L', p1));
  PERFORM _pt_restore(grd);
  PERFORM _pt_eq('M10 without the unchanged-value pass a no-op naming the amount is refused (the 6.9 probe notices)', v_got, 'payment_in_till');
  PERFORM _pt_eq('M10 restored: it passes again',
    _pt_try(admin_a, format('UPDATE salary_payments SET amount = amount WHERE id = %L', p1)), 'ok');

  -- M11: the stand-aside once the company is gone.
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
  VALUES ('cd2b0000-0000-4000-8000-0000000000c1', 'Test D', 'test-d-till', 'approved', 'active', 'basic', 'active');
  INSERT INTO drivers (id, company_id, name) VALUES ('cd2b0000-0000-4000-8000-0000000000d1', 'cd2b0000-0000-4000-8000-0000000000c1', 'Driver D');
  INSERT INTO salaries (id, company_id, driver_id, period_start, period_end, amount_due, created_by)
  VALUES ('cd2b0000-0000-4000-8000-0000000000e1', 'cd2b0000-0000-4000-8000-0000000000c1', 'cd2b0000-0000-4000-8000-0000000000d1',
          '2023-06-05', '2023-07-02', 100.00, 'a0000000-0000-4000-8000-000000000001');
  INSERT INTO salary_payments (id, salary_id, company_id, payment_type, amount, payment_date, description, payment_category, source_type)
  VALUES ('cd2b0000-0000-4000-8000-0000000000f1', 'cd2b0000-0000-4000-8000-0000000000e1', 'cd2b0000-0000-4000-8000-0000000000c1',
          'cash', 40.00, '2023-06-20', 'Bar D', 'Bargehalt', 'manual');
  INSERT INTO cash_movements (company_id, direction, amount, movement_date, source_type, source_id, description)
  VALUES ('cd2b0000-0000-4000-8000-0000000000c1', 'out', 40.00, '2023-06-20', 'salary_payment', 'cd2b0000-0000-4000-8000-0000000000f1', 'Gehaltszahlung D');
  PERFORM _pt_mutate(grd, 'AND EXISTS (SELECT 1 FROM public.companies c WHERE c.id = OLD.company_id)', 'AND true');
  BEGIN
    DELETE FROM companies WHERE id = 'cd2b0000-0000-4000-8000-0000000000c1';
    v_got := 'deleted';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_got = PG_EXCEPTION_HINT;
  END;
  PERFORM _pt_restore(grd);
  PERFORM _pt_eq('M11 without the stand-aside the company hard delete is refused (the 6.26 probe notices)', v_got, 'payment_in_till');
  DELETE FROM companies WHERE id = 'cd2b0000-0000-4000-8000-0000000000c1';
  PERFORM _pt_eq('M11 restored: the company hard delete runs',
    (SELECT count(*) FROM companies WHERE id = 'cd2b0000-0000-4000-8000-0000000000c1')::integer, 0);

  -- M13: invalid_amount. Without the branch the ledger's own CHECK raises 23514
  -- out of the function; the control asserts that exact class, so it cannot
  -- pass on a different error.
  ALTER TABLE salary_payments DROP CONSTRAINT salary_payments_amount_check;
  INSERT INTO salary_payments (id, salary_id, company_id, payment_type, amount, payment_date, description, payment_category, source_type, created_by)
  VALUES ('9a2b0000-0000-4000-8000-000000000008', '5a2b0000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
          'cash', 0.00, '2023-03-04', 'Bar null', 'Bargehalt', 'manual', admin_a);
  PERFORM _pt_mutate(rpc, 'IF v_pay.amount IS NULL OR v_pay.amount <= 0 THEN', 'IF false THEN');
  v_got := _pt_set(admin_a, '9a2b0000-0000-4000-8000-000000000008', true);
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M13 without the amount test the ledger CHECK raises 23514 out of the function (the 2b.1 probe notices)', left(v_got, 9), 'ERR 23514');
  PERFORM _pt_eq('M13 restored: invalid_amount again',
    _pt_set(admin_a, '9a2b0000-0000-4000-8000-000000000008', true), 'invalid_amount');
  DELETE FROM salary_payments WHERE id = '9a2b0000-0000-4000-8000-000000000008';
  SET CONSTRAINTS ALL IMMEDIATE;
  ALTER TABLE salary_payments ADD CONSTRAINT salary_payments_amount_check CHECK (amount > (0)::numeric);

  -- M14: the idempotent re-read of the movement is bounded by the company. The
  -- key (source_type, source_id) is global, so a row of ANOTHER company on P1's
  -- key makes the INSERT do nothing and the re-read is all that is left; it must
  -- not hand that company's movement id to the caller.
  PERFORM _pt_eq('M14 take P1 out so its key is free', _pt_set(admin_a, p1, false), 'ok in_till=false');
  INSERT INTO cash_movements (id, company_id, direction, amount, movement_date, source_type, source_id, description)
  VALUES ('c2b00000-0000-4000-8000-0000000000d2', 'c0000000-0000-4000-8000-00000000000b', 'out', 1.00, '2023-03-01',
          'salary_payment', p1, 'foreign row on the same key');
  PERFORM _pt_as(admin_a);
  v_open := public.salary_payment_till_set(p1, true);
  RESET ROLE;
  PERFORM _pt_eq('M14.1 the re-read never returns another company''s movement id', v_open ->> 'movement_id', NULL::text);
  PERFORM _pt_mutate(rpc, 'WHERE m.company_id = v_company
       AND m.source_type = ''salary_payment'' AND m.source_id', 'WHERE m.source_type = ''salary_payment'' AND m.source_id');
  PERFORM _pt_as(admin_a);
  v_open := public.salary_payment_till_set(p1, true);
  RESET ROLE;
  PERFORM _pt_restore(rpc);
  PERFORM _pt_eq('M14 without the company bound the re-read returns the foreign id (the M14.1 probe notices)',
    v_open ->> 'movement_id', 'c2b00000-0000-4000-8000-0000000000d2');
  DELETE FROM cash_movements WHERE id = 'c2b00000-0000-4000-8000-0000000000d2';

  -- M15: the guard's shape assertion (6.29) breaks when the function stops being
  -- a definer.
  ALTER FUNCTION public.guard_salary_payment_in_till() SECURITY INVOKER;
  PERFORM _pt_eq('M15 as an invoker the shape check reads false (the 6.29 probe notices)', _pt_guard_shape(), false);
  ALTER FUNCTION public.guard_salary_payment_in_till() SECURITY DEFINER;
  PERFORM _pt_eq('M15 restored: the shape check reads true again', _pt_guard_shape(), true);

  -- Clean-up and a final look at the till.
  PERFORM _pt_eq('M12 put P1 back', _pt_set(admin_a, p1, false), 'ok in_till=false');
  PERFORM _pt_eq('M12 the till is where the fixtures left it', (SELECT count(*) FROM cash_movements)::integer, base);
END $$;

ROLLBACK;
