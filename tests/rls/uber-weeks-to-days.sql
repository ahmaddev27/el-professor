-- ════════════════════════════════════════════════════════════════════════════
--  Uber weeks become days: income_import_uber_split_week (20261130120000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The function swaps a driver's multi-day source = uber rows inside one
--  business week for day rows, and writes the days through income_import_uber,
--  so every refusal of that import must take the delete with it. What this file
--  separates:
--
--    §1  a Monday-to-Sunday week and a short Monday-to-Wednesday piece are
--        replaced, and the answer's cents before and after are right (one figure
--        is corrected on purpose, so before and after differ).
--    §2  what must NOT go: a hand-typed row (source NULL) of the same driver and
--        day, another driver's weekly row, another company's row with the same
--        key and week.
--    §3  the overlap refusal: a day row already in the span is not deleted (the
--        delete is bounded to multi-day rows), the payload is refused, and the
--        weekly row that WAS deleted comes back - the transaction is one.
--    §4  an unlinked key in the payload refuses the call and undoes the delete
--        of the linked driver's weekly row beside it.
--    §5  the contract: two weeks, a multi-day payload row, a day outside the
--        span, an inverted span, an empty payload - 22023, nothing changed.
--    §6  who may call it: viewer no, a platform account with no context no,
--        another company's administrator finds no link, anon cannot execute.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `2d`.

BEGIN;

CREATE OR REPLACE FUNCTION _wd_call(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_detail text; v_state text; v_constraint text;
BEGIN
  DISCARD PLANS;
  IF p_user IS NULL THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_detail = PG_EXCEPTION_DETAIL,
                          v_state = RETURNED_SQLSTATE, v_constraint = CONSTRAINT_NAME;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_constraint, ''), nullif(v_hint, ''), '(no hint)')
         || CASE WHEN nullif(v_constraint, '') IS NULL THEN coalesce(' ' || nullif(v_detail, ''), '') ELSE '' END;
END $$;

CREATE TEMP TABLE _wd_out (n integer PRIMARY KEY, label text NOT NULL, actual text NOT NULL,
                           expected text NOT NULL, matched boolean NOT NULL);

CREATE OR REPLACE FUNCTION _wd_rec(p_n integer, p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END;
  INSERT INTO _wd_out VALUES (p_n, p_label, p_actual, p_expected, v_ok);
  IF v_ok THEN RAISE NOTICE 'ok  %  %', lpad(p_n::text, 2), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(p_n::text, 2), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION _wd_row(p_ext text, p_type text, p_amount text, p_day text) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_day, 'period_end', p_day)
$$;

CREATE OR REPLACE FUNCTION _wd_split(p_from text, p_to text, p_rows jsonb) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format('SELECT income_import_uber_split_week(%L::date, %L::date, %L::jsonb)::text', p_from, p_to, p_rows::text)
$$;

/* A compact reading of the answer, so a probe compares figures and not jsonb's key order. */
CREATE OR REPLACE FUNCTION _wd_read(p_answer text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_answer LIKE 'ERR%' THEN p_answer ELSE
    (p_answer::jsonb->>'ok') || ' del=' || (p_answer::jsonb->>'deleted') || ' ins=' || (p_answer::jsonb->>'inserted')
    || ' before=' || (p_answer::jsonb#>>'{before,umsatz}') || '/' || (p_answer::jsonb#>>'{before,aktionen}') || '/'
    || (p_answer::jsonb#>>'{before,trinkgeld}') || '/' || (p_answer::jsonb#>>'{before,bargeld}')
    || ' after=' || (p_answer::jsonb#>>'{after,umsatz}') || '/' || (p_answer::jsonb#>>'{after,aktionen}') || '/'
    || (p_answer::jsonb#>>'{after,trinkgeld}') || '/' || (p_answer::jsonb#>>'{after,bargeld}') END
$$;

-- ─── fixtures (as the owner) ────────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
BEGIN
  INSERT INTO drivers (id, company_id, name) VALUES
    ('2d000000-0000-4000-8000-000000000001', co_a, 'Zoë  Müller'),
    ('2d000000-0000-4000-8000-000000000002', co_a, 'Omar Khalil'),
    ('2d000000-0000-4000-8000-0000000000b1', co_b, 'Zoë  Müller');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  VALUES (co_a, 'reidey', '1001', '2d000000-0000-4000-8000-000000000001', 'linked', now()),
         (co_a, 'reidey', '1002', '2d000000-0000-4000-8000-000000000002', 'linked', now()),
         (co_b, 'reidey', '2001', '2d000000-0000-4000-8000-0000000000b1', 'linked', now());

  -- Driver 1001: a whole week, a Monday-to-Wednesday piece, and a week that
  -- already holds one day row beside its weekly row (the overlap case).
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key) VALUES
    ('w', 500.00, 'umsatz',    E'Zoë  Müller', '2026-10-05', co_a, 'uber', '2026-10-05', '2026-10-11', '1001'),
    ('w',  30.00, 'trinkgeld', E'Zoë  Müller', '2026-10-05', co_a, 'uber', '2026-10-05', '2026-10-11', '1001'),
    ('w', 200.00, 'bargeld',   E'Zoë  Müller', '2026-10-05', co_a, 'uber', '2026-10-05', '2026-10-11', '1001'),
    ('w',  40.00, 'umsatz',    E'Zoë  Müller', '2026-10-12', co_a, 'uber', '2026-10-12', '2026-10-14', '1001'),
    ('w',  11.00, 'umsatz',    E'Zoë  Müller', '2026-10-19', co_a, 'uber', '2026-10-19', '2026-10-25', '1001'),
    ('d',   2.00, 'umsatz',    E'Zoë  Müller', '2026-10-21', co_a, 'uber', '2026-10-21', '2026-10-21', '1001'),
    ('w',  33.00, 'umsatz',    E'Zoë  Müller', '2026-09-28', co_a, 'uber', '2026-09-28', '2026-10-04', '1001'),
    -- Another driver of the same company, same week.
    ('w',  70.00, 'umsatz',    'Omar Khalil',  '2026-10-05', co_a, 'uber', '2026-10-05', '2026-10-11', '1002'),
    ('w',  80.00, 'umsatz',    'Omar Khalil',  '2026-10-26', co_a, 'uber', '2026-10-26', '2026-11-01', '1002'),
    -- Another company, the SAME driver key and week.
    ('w',   9.00, 'umsatz',    E'Zoë  Müller', '2026-10-05', co_b, 'uber', '2026-10-05', '2026-10-11', '1001');
  -- A row somebody typed, same driver and day as a day the split will write.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('hand typed', 7.00, 'umsatz', E'Zoë  Müller', '2026-10-06', co_a);
END $$;

-- ─── 1. a week becomes days ─────────────────────────────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  -- Bargeld is corrected 200 -> 210 on purpose: the new figure wins.
  PERFORM _wd_rec(1, 'a Mon-Sun week is replaced by day rows; the answer carries the cents before and after',
    _wd_read(_wd_call(admin_a, _wd_split('2026-10-05', '2026-10-11', jsonb_build_array(
      _wd_row('1001', 'umsatz',    '100.00', '2026-10-05'),
      _wd_row('1001', 'umsatz',    '150.00', '2026-10-06'),
      _wd_row('1001', 'umsatz',    '250.00', '2026-10-07'),
      _wd_row('1001', 'trinkgeld',  '30.00', '2026-10-05'),
      _wd_row('1001', 'bargeld',   '210.00', '2026-10-06'))))),
    'true del=3 ins=5 before=50000/0/3000/20000 after=50000/0/3000/21000');

  PERFORM _wd_rec(2, 'the week now holds five one-day rows and no multi-day row for that driver',
    (SELECT count(*) FILTER (WHERE source_period_start = source_period_end)::text || '/'
         || count(*) FILTER (WHERE source_period_start <> source_period_end)::text
       FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000a' AND source = 'uber'
        AND source_driver_key = '1001' AND source_period_start BETWEEN '2026-10-05' AND '2026-10-11'),
    '5/0');

  PERFORM _wd_rec(3, 'the day rows carry OUR drivers row''s name, character for character',
    (SELECT string_agg(DISTINCT driver_name, '|') FROM income
      WHERE company_id = 'c0000000-0000-4000-8000-00000000000a' AND source = 'uber'
        AND source_driver_key = '1001' AND source_period_start = source_period_end
        AND source_period_start BETWEEN '2026-10-05' AND '2026-10-11'),
    E'Zoë  Müller');

  PERFORM _wd_rec(4, 'a Monday-to-Wednesday piece is converted too (fewer than seven days is not special)',
    _wd_read(_wd_call(admin_a, _wd_split('2026-10-12', '2026-10-14', jsonb_build_array(
      _wd_row('1001', 'umsatz', '15.00', '2026-10-12'),
      _wd_row('1001', 'umsatz', '25.00', '2026-10-13'))))),
    'true del=1 ins=2 before=4000/0/0/0 after=4000/0/0/0');
END $$;

-- ─── 2. what must survive ───────────────────────────────────────────────────

DO $$
BEGIN
  PERFORM _wd_rec(5, 'a HAND-TYPED row of the same driver and day survives (source NULL never matches)',
    coalesce((SELECT description || ':' || amount::text FROM income
               WHERE source IS NULL AND date = '2026-10-06'
                 AND company_id = 'c0000000-0000-4000-8000-00000000000a'), 'none'),
    'hand typed:7.00');

  PERFORM _wd_rec(6, 'another DRIVER''s weekly row in the same span survives',
    coalesce((SELECT amount::text FROM income WHERE source_driver_key = '1002'
               AND source_period_start = '2026-10-05' AND source_period_end = '2026-10-11'
               AND company_id = 'c0000000-0000-4000-8000-00000000000a'), 'none'),
    '70.00');

  PERFORM _wd_rec(7, 'another COMPANY''s row with the same key and week survives',
    coalesce((SELECT amount::text FROM income WHERE source_driver_key = '1001'
               AND company_id = 'c0000000-0000-4000-8000-00000000000b'), 'none'),
    '9.00');

  PERFORM _wd_rec(8, 'the same driver''s weekly row OUTSIDE the span survives (10-19 week)',
    coalesce((SELECT amount::text FROM income WHERE source_driver_key = '1001'
               AND source_period_start = '2026-10-19' AND source_period_end = '2026-10-25'
               AND company_id = 'c0000000-0000-4000-8000-00000000000a'), 'none'),
    '11.00');

  PERFORM _wd_rec(29, 'the same driver''s weekly row BEFORE the span survives (09-28 week)',
    coalesce((SELECT amount::text FROM income WHERE source_driver_key = '1001'
               AND source_period_start = '2026-09-28' AND source_period_end = '2026-10-04'
               AND company_id = 'c0000000-0000-4000-8000-00000000000a'), 'none'),
    '33.00');
END $$;

-- ─── 3. overlap: refused, and the delete is undone ──────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_all integer := (SELECT count(*) FROM income);
BEGIN
  PERFORM _wd_rec(9, 'a day row already in the span makes the call refuse with 23505 already_imported',
    _wd_call(admin_a, _wd_split('2026-10-19', '2026-10-25', jsonb_build_array(
      _wd_row('1001', 'umsatz', '5.00', '2026-10-20'),
      _wd_row('1001', 'umsatz', '6.00', '2026-10-21')))),
    'ERR 23505 already_imported');

  PERFORM _wd_rec(10, 'the weekly row that was deleted before the refusal is back, and the day row stands',
    (SELECT count(*)::text || ':' || string_agg(amount::text, ',' ORDER BY amount) FROM income
      WHERE source_driver_key = '1001' AND company_id = 'c0000000-0000-4000-8000-00000000000a'
        AND source_period_start BETWEEN '2026-10-19' AND '2026-10-25'),
    '2:2.00,11.00');

  PERFORM _wd_rec(11, 'the refusal changed no row anywhere', (SELECT count(*)::text FROM income), v_all::text);
END $$;

-- ─── 4. an unlinked key undoes the delete beside it ─────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_all integer := (SELECT count(*) FROM income);
BEGIN
  PERFORM _wd_rec(12, 'a payload naming a linked and an unlinked key is refused and names the unlinked one',
    _wd_call(admin_a, _wd_split('2026-10-26', '2026-11-01', jsonb_build_array(
      _wd_row('1002', 'umsatz', '80.00', '2026-10-26'),
      _wd_row('9999', 'umsatz', '1.00',  '2026-10-27')))),
    'ERR 22023 driver_not_linked 9999');

  PERFORM _wd_rec(13, 'the linked driver''s weekly row, deleted before the refusal, is still there',
    coalesce((SELECT amount::text FROM income WHERE source_driver_key = '1002'
               AND source_period_start = '2026-10-26' AND source_period_end = '2026-11-01'
               AND company_id = 'c0000000-0000-4000-8000-00000000000a'), 'none'),
    '80.00');

  PERFORM _wd_rec(14, 'nothing else moved', (SELECT count(*)::text FROM income), v_all::text);
END $$;

-- ─── 5. the contract ────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  v_all integer := (SELECT count(*) FROM income);
BEGIN
  PERFORM _wd_rec(15, 'a span over two weeks is refused 22023',
    _wd_call(admin_a, _wd_split('2026-10-11', '2026-10-12', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-10-11')))),
    'ERR 22023 invalid_period');

  PERFORM _wd_rec(16, 'seven days that straddle two Mondays are refused (Tuesday to Monday)',
    _wd_call(admin_a, _wd_split('2026-10-06', '2026-10-12', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-10-06')))),
    'ERR 22023 invalid_period');

  PERFORM _wd_rec(17, 'an inverted span is refused',
    _wd_call(admin_a, _wd_split('2026-10-11', '2026-10-05', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-10-06')))),
    'ERR 22023 invalid_period');

  PERFORM _wd_rec(18, 'a multi-day payload row is refused',
    _wd_call(admin_a, _wd_split('2026-10-05', '2026-10-11', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-10-06')
        || '{"period_end": "2026-10-07"}'::jsonb))),
    'ERR 22023 invalid_period');

  PERFORM _wd_rec(19, 'a day outside the span is refused',
    _wd_call(admin_a, _wd_split('2026-10-05', '2026-10-11', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-10-12')))),
    'ERR 22023 invalid_period');

  PERFORM _wd_rec(20, 'an empty payload is refused',
    _wd_call(admin_a, _wd_split('2026-10-05', '2026-10-11', '[]'::jsonb)),
    'ERR 22023 invalid_request');

  PERFORM _wd_rec(21, 'a day that is no date is refused, not a cast error',
    _wd_call(admin_a, _wd_split('2026-10-05', '2026-10-11', jsonb_build_array(
      _wd_row('1002', 'umsatz', '1.00', '2026-02-31')))),
    'ERR 22023 invalid_request');

  PERFORM _wd_rec(22, 'none of those refusals changed a row', (SELECT count(*)::text FROM income), v_all::text);
END $$;

-- ─── 6. who may call it ─────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a  constant uuid := 'a0000000-0000-4000-8000-000000000001';
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  admin_b  constant uuid := 'b0000000-0000-4000-8000-000000000001';
  v_rows   jsonb := jsonb_build_array(_wd_row('1002', 'umsatz', '70.00', '2026-10-05'));
  v_all integer := (SELECT count(*) FROM income);
BEGIN
  PERFORM _wd_rec(23, 'a viewer is refused by the gate before anything is deleted',
    _wd_call(viewer_a, _wd_split('2026-10-05', '2026-10-11', v_rows)), 'ERR 42501 not_authorized');

  PERFORM _wd_rec(24, 'a platform account with no context is refused',
    _wd_call('50000000-0000-4000-8000-000000000001', _wd_split('2026-10-05', '2026-10-11', v_rows)),
    'ERR 42501 not_authorized');

  PERFORM _wd_rec(25, 'company B''s administrator finds no link of its own for key 1002 and deletes nothing',
    _wd_call(admin_b, _wd_split('2026-10-05', '2026-10-11', v_rows)), 'ERR 22023 driver_not_linked 1002');

  PERFORM _wd_rec(26, 'company B''s administrator splitting its own key 1001 week cannot reach company A''s rows',
    _wd_call(admin_b, _wd_split('2026-10-05', '2026-10-11', jsonb_build_array(
      _wd_row('1001', 'umsatz', '9.00', '2026-10-05')))),
    'ERR 22023 driver_not_linked 1001');

  PERFORM _wd_rec(27, 'anon holds no EXECUTE, and a call is refused',
    has_function_privilege('anon', 'income_import_uber_split_week(date, date, jsonb)', 'EXECUTE')::text || ' '
    || (_wd_call(NULL, _wd_split('2026-10-05', '2026-10-11', v_rows)) LIKE 'ERR 42501%')::text,
    'false true');

  PERFORM _wd_rec(28, 'none of those refusals changed a row (B''s own 9,00 row included)',
    (SELECT count(*)::text FROM income) || ' ' ||
    (SELECT amount::text FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000b'),
    v_all::text || ' 9.00');
END $$;

-- ─── the verdict ────────────────────────────────────────────────────────────

DO $$
DECLARE v_bad int; v_all int;
BEGIN
  SELECT count(*) FILTER (WHERE NOT matched), count(*) INTO v_bad, v_all FROM _wd_out;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber weeks to days: % of % probe(s) did not match - read the XX lines above', v_bad, v_all;
  END IF;
  RAISE NOTICE '── uber weeks to days: all % probes matched ──', v_all;
END $$;

ROLLBACK;
