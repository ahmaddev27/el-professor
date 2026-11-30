-- ════════════════════════════════════════════════════════════════════════════
--  The scheduled Uber pull: the system writer, the claim, and the schedule
--  (20261015100000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  Written by the author of the migration, NOT RUN by him: the RLS kit is the
--  coordinator's to run on the VPS. Every expectation below is derived from the
--  migration's text and the human path's own kit file (income-import-uber.sql);
--  if a line fails, read the actual value before touching the expectation.
--
--  What this file separates:
--
--    §1  who may call what. The four functions answer service_role and nobody
--        else: anon and authenticated (an administrator included) are refused
--        by a missing privilege, not by a gate inside. The runs table cannot be
--        written by a client at all, and since 20261130100000 neither can the
--        schedule: an administrator no longer switches the pull on or off.
--    §2  the claim: a completed day, once. The running day, today and a day
--        beyond the window are refused; a second claim of the same (day, pass)
--        answers NULL.
--    §3  the writer's happy path writes OUR drivers row's name (the seed's
--        double space is the probe), source = 'uber', one day, and settles the
--        claim IN THE SAME CALL. A settled claim cannot be written to again.
--    §4  a day already imported is not written twice. A period that overlaps
--        an earlier import is refused with a stable reason, as a returned
--        value, nothing is written and the claim stays open for the job to
--        settle.
--    §5  an unlinked driver stops the whole day, the linked one beside it
--        included. Rows dated another day than the claim's are refused.
--    §6  the recheck: the replace is the CLAIM'S, never an argument. The new
--        figure replaces the old for the payload's drivers; a hand-typed row of
--        the same driver and day, and another company's row of the same key,
--        survive; a recheck refused halfway leaves the old rows standing.
--    §7  the human path is unchanged: an editor still imports, a viewer is
--        still refused, anon still cannot execute.
--    §8  the old candidates (kept for a rollback): only a company with a
--        schedule row the platform has not paused, with its runs.
--   §12  (20261130100000) the morning's candidates: every approved, active,
--        subscribed company with a live sealed Reidey token, no switch; only
--        the platform's pause takes one out.
--   §13  the morning's claim: one (company, day, morning), the seven completed
--        days before the morning, beside the old passes.
--   §14  the morning's writer: a driver's day is replaced only when its figures
--        changed, a reported driver with nothing loses the day, an unreported
--        one is never touched, a hand-typed week and a week imported by the
--        button hold the driver back with a reason, and a refusal writes
--        nothing. A control removes the hand-typed row and the driver is written.
--   §15  `held_back` is a record of names: the driver delete guard excludes it
--        with a reason and still searches the run's two other json columns, and
--        the table refuses any shape that could carry an id. A control stores
--        a well-formed value, so the refusals are the CHECK and nothing else.
--
--  A refusal of the writer is a returned value ({ok:false, reason}); a refusal
--  of a privilege is an error. They are read apart on purpose.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `2f` so a failure names a row.

BEGIN;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _ud_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service' THEN
    -- The service key carries a role and nothing else: no sub, no amr.
    PERFORM set_config('request.jwt.claim.role', 'service_role', true);
    EXECUTE 'SET LOCAL ROLE service_role';
  ELSE
    PERFORM set_config('request.jwt.claim.sub', p_who, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
    EXECUTE 'SET LOCAL ROLE authenticated';
  END IF;
END $$;

/* Runs p_sql as p_who ('owner', 'anon', 'service' or a user id), returns the
   scalar or `ERR <sqlstate> <hint-or-constraint>[ <detail>]`. */
CREATE OR REPLACE FUNCTION _ud_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_detail text; v_state text; v_constraint text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _ud_as(p_who); END IF;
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

CREATE TEMP TABLE _ud_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _ud_rec(p_n integer, p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END;
  INSERT INTO _ud_out VALUES (p_n, p_label, p_actual, p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(p_n::text, 4), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(p_n::text, 4), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

/* The completed operating day `p_back` days before the latest completed one. */
CREATE OR REPLACE FUNCTION _ud_day(p_back integer DEFAULT 0) RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT (((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date - 1 - p_back)
$$;

CREATE OR REPLACE FUNCTION _ud_row(p_ext text, p_type text, p_amount text, p_day date,
                                   p_trips int DEFAULT NULL) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', p_trips, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

CREATE OR REPLACE FUNCTION _ud_claim(p_company uuid, p_day date, p_pass text DEFAULT 'first') RETURNS text
LANGUAGE sql AS $$
  SELECT _ud_call('service', format('SELECT uber_pull_claim(%L, %L, %L)::text', p_company, p_day, p_pass))
$$;

CREATE OR REPLACE FUNCTION _ud_sys(p_run text, p_rows jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT _ud_call('service', format('SELECT income_import_uber_system(%L::uuid, %L::jsonb)::text', p_run, p_rows::text))
$$;

-- ─── fixtures (as the owner, so RLS does not apply) ─────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
BEGIN
  -- The writer and the candidate query judge the company's state themselves.
  UPDATE companies SET approval_status = 'approved', status = 'active',
                       subscription_status = 'active', subscription_expires_at = NULL
   WHERE id IN (co_a, co_b);

  -- A name with a double space inside: written back unchanged, or the probe sees.
  INSERT INTO drivers (id, company_id, name) VALUES
    ('2f000000-0000-4000-8000-000000000001', co_a, 'Zoë  Müller'),
    ('2f000000-0000-4000-8000-000000000002', co_a, 'Omar Khalil'),
    ('2f000000-0000-4000-8000-0000000000b1', co_b, 'Zoë  Müller');

  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  VALUES (co_a, 'reidey', '1001', '2f000000-0000-4000-8000-000000000001', 'linked', now()),
         (co_a, 'reidey', '1002', '2f000000-0000-4000-8000-000000000002', 'linked', now()),
         (co_b, 'reidey', '1001', '2f000000-0000-4000-8000-0000000000b1', 'linked', now());
  -- Proposed by the partner and not confirmed by a person: not a link.
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, status, proposed_name)
  VALUES (co_a, 'reidey', '1003', 'pending', 'Pending Person');
END $$;

-- ─── 1. who may call what ───────────────────────────────────────────────────

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  admin_b constant text := 'b0000000-0000-4000-8000-000000000001';
  v_fn    text;
  v_n     integer := 0;
BEGIN
  -- Each of the four, as anon and as an administrator. A missing privilege is
  -- 42501 with no hint: it is the GRANT that refuses, not a gate inside.
  FOREACH v_fn IN ARRAY ARRAY[
    $q$SELECT uber_pull_candidates(1, NULL)::text$q$,
    $q$SELECT uber_pull_claim('c0000000-0000-4000-8000-00000000000a', current_date - 1, 'first')::text$q$,
    $q$SELECT uber_pull_settle(gen_random_uuid(), 'failed', NULL, 0)::text$q$,
    $q$SELECT income_import_uber_system(gen_random_uuid(), '[]'::jsonb)::text$q$
  ] LOOP
    v_n := v_n + 1;
    PERFORM _ud_rec(100 + v_n, 'anon cannot execute function ' || v_n,
      _ud_call('anon', v_fn), 'ERR 42501%', true);
    PERFORM _ud_rec(110 + v_n, 'an administrator cannot execute function ' || v_n,
      _ud_call(admin_a, v_fn), 'ERR 42501%', true);
  END LOOP;

  PERFORM _ud_rec(120, 'service_role can execute the writer (an unknown run is a returned refusal)',
    _ud_sys(gen_random_uuid()::text, '[]'::jsonb), '%"reason": "run_not_open"%', true);

  -- The runs are the job's: a client cannot write them, whoever it is.
  PERFORM _ud_rec(121, 'an administrator cannot insert a run',
    _ud_call(admin_a, format($q$INSERT INTO uber_pull_runs (company_id, day_key, pass) VALUES (%L, %L, 'first') RETURNING 'x'$q$, co_a, _ud_day())),
    'ERR 42501%', true);
  PERFORM _ud_rec(122, 'nor can the service role write the table directly (functions only)',
    _ud_call('service', format($q$INSERT INTO uber_pull_runs (company_id, day_key, pass) VALUES (%L, %L, 'first') RETURNING 'x'$q$, co_a, _ud_day())),
    'ERR 42501%', true);

  -- The schedule (20261130100000): no client writes it. A company cannot switch
  -- the morning pull off; the platform pauses one from the database.
  PERFORM _ud_rec(123, 'an administrator of A cannot write A''s schedule',
    _ud_call(admin_a, format($q$INSERT INTO uber_pull_schedules (company_id, enabled, run_time) VALUES (%L, false, '06:00') RETURNING 'ok'$q$, co_a)),
    'ERR 42501%', true);
  PERFORM _ud_rec(124, 'nor switch it off, and neither can an administrator of B',
    _ud_call(admin_a, format($q$UPDATE uber_pull_schedules SET enabled = false WHERE company_id = %L RETURNING 'changed'$q$, co_a))
    || ' | ' ||
    _ud_call(admin_b, format($q$DELETE FROM uber_pull_schedules WHERE company_id = %L RETURNING 'deleted'$q$, co_a)),
    'ERR 42501% | ERR 42501%', true);
  PERFORM _ud_rec(125, 'and no schedule row was written',
    (SELECT count(*)::text FROM uber_pull_schedules WHERE company_id = co_a), '0');

  -- The old candidates (§8, kept for a rollback) list a company by its row,
  -- so the platform writes one, as the owner.
  INSERT INTO uber_pull_schedules (company_id) VALUES (co_a);
END $$;

-- ─── 2. the claim ───────────────────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
BEGIN
  PERFORM _ud_rec(201, 'the running operating day cannot be claimed',
    _ud_claim(co_a, _ud_day(-1)), 'ERR 22023 (no hint)', false);
  PERFORM _ud_rec(202, 'nor a day in the future',
    _ud_claim(co_a, _ud_day(-5)), 'ERR 22023 (no hint)', false);
  PERFORM _ud_rec(203, 'nor one beyond the ten-day window',
    _ud_claim(co_a, _ud_day(11)), 'ERR 22023 (no hint)', false);
  PERFORM _ud_rec(204, 'an unknown pass is refused',
    _ud_call('service', format($q$SELECT uber_pull_claim(%L, %L, 'again')::text$q$, co_a, _ud_day())),
    'ERR 22023 (no hint)', false);

  PERFORM _ud_rec(205, 'the latest completed day is claimed: a uuid comes back',
    _ud_claim(co_a, _ud_day(0)), '________-____-____-____-____________', true);
  PERFORM _ud_rec(206, 'the same (day, pass) again answers NULL, whatever became of it',
    _ud_claim(co_a, _ud_day(0)), 'null', false);
  PERFORM _ud_rec(207, 'the same day under the other pass is its own claim',
    _ud_claim(co_a, _ud_day(0), 'recheck'), '________-____-____-____-____________', true);
  PERFORM _ud_rec(208, 'exactly one first-pass row exists for the day',
    (SELECT count(*)::text FROM uber_pull_runs WHERE company_id = co_a AND day_key = _ud_day(0) AND pass = 'first'), '1');
END $$;

-- ─── 3. the writer: the happy path ──────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_run text;
BEGIN
  v_run := _ud_claim(co_a, _ud_day(1));
  PERFORM _ud_rec(301, 'a first pass writes one driver''s day: three rows, one driver, nothing replaced',
    _ud_sys(v_run, jsonb_build_array(
      _ud_row('1001', 'umsatz',    '664.19', _ud_day(1), 67),
      _ud_row('1001', 'trinkgeld', '28.00',  _ud_day(1)),
      _ud_row('1001', 'bargeld',   '226.26', _ud_day(1)))),
    '%"ok": true%"deleted": 0%"drivers": 1%"inserted": 3%"replaced": false%', true);

  PERFORM _ud_rec(302, 'driver_name is OUR drivers row''s name, double space included',
    (SELECT string_agg(DISTINCT driver_name, '|') FROM income WHERE company_id = co_a AND source = 'uber' AND date = _ud_day(1)),
    E'Zoë  Müller');
  PERFORM _ud_rec(303, 'the rows say where they came from and which day they cover',
    (SELECT DISTINCT source || ' ' || source_driver_key || ' ' || (source_period_start = _ud_day(1))::text
                   || ' ' || (source_period_end = _ud_day(1))::text
       FROM income WHERE company_id = co_a AND source = 'uber' AND date = _ud_day(1)),
    'uber 1001 true true');
  PERFORM _ud_rec(304, 'the amounts are exact and the trips ride on the umsatz row only',
    (SELECT string_agg(type || ':' || amount::text || ':' || coalesce(trip_count::text, '-'), ' ' ORDER BY type)
       FROM income WHERE company_id = co_a AND source = 'uber' AND date = _ud_day(1)),
    'bargeld:226.26:- trinkgeld:28.00:- umsatz:664.19:67');

  PERFORM _ud_rec(305, 'the claim was settled by the writer, in the same call',
    (SELECT outcome || ' ' || rows_written || ' ' || driver_count || ' ' || (settled_at IS NOT NULL)::text
       FROM uber_pull_runs WHERE id = v_run::uuid),
    'imported 3 1 true');
  PERFORM _ud_rec(306, 'a settled claim cannot be written to again',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1001', 'umsatz', '1.00', _ud_day(1)))),
    '%"reason": "run_not_open"%', true);
  PERFORM _ud_rec(307, 'and settling it with a made-up outcome does nothing (already settled)',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'failed', 'x', 0)::text$q$, v_run)), 'false');
  PERFORM _ud_rec(308, 'imported cannot be settled by the job: only the writer says it',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'imported', NULL, 0)::text$q$, v_run)),
    'ERR 22023 (no hint)');
END $$;

-- ─── 4. a day already imported is not written twice ─────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_run text;
  v_settled text;
  v_before integer;
BEGIN
  -- An earlier import for driver 1002 whose period COVERS the day: a weekly
  -- pull by the button, as a person would have made it.
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', 300, 'umsatz', 'Omar Khalil', _ud_day(2) - 3, co_a,
          'uber', _ud_day(2) - 3, _ud_day(2) + 3, '1002');
  v_before := (SELECT count(*) FROM income WHERE company_id = co_a AND source = 'uber');

  v_run := _ud_claim(co_a, _ud_day(2));
  PERFORM _ud_rec(401, 'a day inside a period already imported is refused as a returned value',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1002', 'umsatz', '50.00', _ud_day(2)))),
    '{"ok": false, "reason": "already_imported"}');
  PERFORM _ud_rec(402, 'nothing was written',
    (SELECT count(*)::text FROM income WHERE company_id = co_a AND source = 'uber'), v_before::text);
  PERFORM _ud_rec(403, 'the claim stays open for the job to settle with the reason',
    (SELECT (settled_at IS NULL)::text FROM uber_pull_runs WHERE id = v_run::uuid), 'true');
  -- The call and the state it leaves are recorded SEPARATELY. The two operands
  -- of `||` have no guaranteed order of evaluation, so an aggregate written
  -- beside _ud_call can be planned against the snapshot BEFORE the call --
  -- here the outcome was still NULL, and one NULL swallowed the whole string,
  -- so the probe reported no value at all rather than a wrong one. The same
  -- shape was found and fixed in tests/rls/income-import-uber.sql.
  v_settled := _ud_call('service',
    format($q$SELECT uber_pull_settle(%L::uuid, 'already_imported', 'already_imported', 0)::text$q$, v_run));
  PERFORM _ud_rec(404, 'the job settles it as already_imported',
    v_settled, 'true');
  PERFORM _ud_rec(406, '...and the screen can read that outcome',
    coalesce((SELECT outcome FROM uber_pull_runs WHERE id = v_run::uuid), '<null>'),
    'already_imported');

  -- Past the function, the INDEX still refuses the exact key (the human path's backstop).
  PERFORM _ud_rec(405, 'the unique index refuses the duplicate key even with the writer bypassed',
    _ud_call('owner', format($q$INSERT INTO income (description, amount, type, driver_name, date, company_id,
        source, source_period_start, source_period_end, source_driver_key)
      VALUES ('x', 1, 'umsatz', 'x', %L, %L, 'uber', %L, %L, '1001') RETURNING 'inserted'$q$,
      _ud_day(1), co_a, _ud_day(1), _ud_day(1))),
    'ERR 23505 income_source_period_key');
END $$;

-- ─── 5. an unlinked driver, and a row of another day ────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_run text;
  v_before integer := (SELECT count(*) FROM income WHERE source = 'uber');
BEGIN
  v_run := _ud_claim(co_a, _ud_day(3));
  PERFORM _ud_rec(501, 'a pending link is not a link: the whole day is refused',
    _ud_sys(v_run, jsonb_build_array(
      _ud_row('1002', 'umsatz', '50.00', _ud_day(3)),
      _ud_row('1003', 'umsatz', '60.00', _ud_day(3)))),
    '{"ok": false, "reason": "driver_not_linked"}');
  PERFORM _ud_rec(502, 'the linked driver beside it was NOT written',
    (SELECT count(*)::text FROM income WHERE source = 'uber'), v_before::text);
  PERFORM _ud_rec(503, 'an id no link of A names is refused',
    _ud_sys(v_run, jsonb_build_array(_ud_row('4040', 'umsatz', '1.00', _ud_day(3)))),
    '{"ok": false, "reason": "driver_not_linked"}');

  PERFORM _ud_rec(504, 'a row dated another day than the claim''s is refused',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1002', 'umsatz', '50.00', _ud_day(4)))),
    '{"ok": false, "reason": "wrong_day"}');
  PERFORM _ud_rec(505, 'a period of more than the claimed day is refused',
    _ud_sys(v_run, jsonb_build_array(
      _ud_row('1002', 'umsatz', '50.00', _ud_day(3)) || jsonb_build_object('period_end', (_ud_day(3) + 1)::text))),
    '{"ok": false, "reason": "wrong_day"}');
  PERFORM _ud_rec(506, 'a malformed amount is refused as invalid_request',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1002', 'umsatz', '50,00', _ud_day(3)))),
    '{"ok": false, "reason": "invalid_request"}');
  PERFORM _ud_rec(507, 'an empty payload is refused as invalid_request',
    _ud_sys(v_run, '[]'::jsonb), '{"ok": false, "reason": "invalid_request"}');
END $$;

-- ─── 6. the recheck: replace belongs to the claim ───────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_first text;
  v_recheck text;
  v_bystanders integer;
BEGIN
  -- The first pass of day 5 writes 400 EUR for driver 1001.
  v_first := _ud_claim(co_a, _ud_day(5));
  PERFORM _ud_rec(601, 'the first pass of the day writes 400,00',
    _ud_sys(v_first, jsonb_build_array(_ud_row('1001', 'umsatz', '400.00', _ud_day(5), 20))),
    '%"inserted": 1%"replaced": false%', true);

  -- Bystanders the replace must not reach: a typed row of the SAME driver and
  -- day (source NULL), and company B's row under the SAME key and day.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('hand typed', 7.00, 'umsatz', E'Zoë  Müller', _ud_day(5), co_a);
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', 9.00, 'umsatz', E'Zoë  Müller', _ud_day(5), co_b,
          'uber', _ud_day(5), _ud_day(5), '1001');
  v_bystanders := (SELECT count(*) FROM income WHERE date = _ud_day(5) AND (source IS NULL OR company_id = co_b));

  -- A replace can never be asked for by an argument: there is none.
  v_recheck := _ud_claim(co_a, _ud_day(5), 'recheck');
  PERFORM _ud_rec(602, 'the writer has no replace argument: naming one does not resolve',
    _ud_call('service', format($q$SELECT income_import_uber_system(%L::uuid, '[]'::jsonb, true)::text$q$, v_recheck)),
    'ERR 42883%', true);
  PERFORM _ud_rec(603, 'a FIRST pass is refused when the day is held (it never deletes to make room)',
    _ud_call('service', format($q$SELECT uber_pull_claim(%L, %L, 'first')::text$q$, co_a, _ud_day(5))), 'null');

  PERFORM _ud_rec(604, 'the recheck replaces: one old row went, one new one stands',
    _ud_sys(v_recheck, jsonb_build_array(_ud_row('1001', 'umsatz', '500.00', _ud_day(5), 21))),
    '%"deleted": 1%"inserted": 1%"replaced": true%', true);
  PERFORM _ud_rec(605, 'the figure is the NEW one only',
    (SELECT string_agg(amount::text, ' ') FROM income
      WHERE company_id = co_a AND source = 'uber' AND source_driver_key = '1001' AND date = _ud_day(5)),
    '500.00');
  PERFORM _ud_rec(606, 'the hand-typed row and company B''s row of the same key both survived',
    (SELECT count(*)::text FROM income WHERE date = _ud_day(5) AND (source IS NULL OR company_id = co_b)),
    v_bystanders::text);
  PERFORM _ud_rec(607, 'the recheck claim was settled as imported with the deleted count',
    (SELECT outcome || ' ' || rows_deleted FROM uber_pull_runs WHERE id = v_recheck::uuid), 'imported 1');
END $$;

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_first text;
  v_recheck text;
  v_other text;
BEGIN
  v_first := _ud_claim(co_a, _ud_day(6));
  PERFORM _ud_sys(v_first, jsonb_build_array(_ud_row('1001', 'umsatz', '400.00', _ud_day(6), 20)));

  -- An earlier import of the same driver whose period COVERS the day but starts
  -- earlier: the replace does not key on it, so it survives the delete and the
  -- overlap check then refuses the call AFTER the delete has run.
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', 12, 'umsatz', E'Zoë  Müller', _ud_day(6) - 2, co_a,
          'uber', _ud_day(6) - 2, _ud_day(6) + 1, '1001');

  v_recheck := _ud_claim(co_a, _ud_day(6), 'recheck');
  PERFORM _ud_rec(608, 'a recheck refused AFTER its delete is a returned refusal',
    _ud_sys(v_recheck, jsonb_build_array(_ud_row('1001', 'umsatz', '999.00', _ud_day(6)))),
    '{"ok": false, "reason": "already_imported"}');
  PERFORM _ud_rec(609, 'the delete was rolled back: the old figure is still there, untouched',
    (SELECT string_agg(amount::text, ' ') FROM income
      WHERE company_id = co_a AND source = 'uber' AND source_driver_key = '1001' AND date = _ud_day(6)),
    '400.00');
  PERFORM _ud_rec(610, 'and the recheck claim is still open',
    (SELECT (settled_at IS NULL)::text FROM uber_pull_runs WHERE id = v_recheck::uuid), 'true');

  -- Refused before any delete: one unlinked driver stops the whole recheck.
  v_other := _ud_claim(co_a, _ud_day(8), 'recheck');
  PERFORM _ud_rec(611, 'a recheck with one unlinked driver is refused and deletes nothing',
    _ud_sys(v_other, jsonb_build_array(
      _ud_row('1001', 'umsatz', '1.00', _ud_day(8)),
      _ud_row('1003', 'umsatz', '1.00', _ud_day(8)))),
    '{"ok": false, "reason": "driver_not_linked"}');
END $$;

-- ─── 7. the human path is unchanged ─────────────────────────────────────────

DO $$
DECLARE
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  v_rows  constant text := $q$jsonb_build_array(jsonb_build_object(
      'external_driver_id', '1002', 'type', 'umsatz', 'amount', '10.00',
      'date', '2020-01-06', 'week', 1, 'description', 'Woche 1 - Uber',
      'trip_count', NULL, 'period_start', '2020-01-06', 'period_end', '2020-01-12'))$q$;
BEGIN
  PERFORM _ud_rec(701, 'an administrator still imports a week by the button',
    _ud_call(admin_a, 'SELECT income_import_uber(' || v_rows || ')::text'),
    '{"ok": true, "drivers": 1, "inserted": 1}');
  PERFORM _ud_rec(702, 'the same week again is still refused with 23505 already_imported',
    _ud_call(admin_a, 'SELECT income_import_uber(' || v_rows || ')::text'),
    'ERR 23505 already_imported');
  PERFORM _ud_rec(703, 'anon still cannot execute the human function',
    _ud_call('anon', 'SELECT income_import_uber(' || v_rows || ')::text'), 'ERR 42501%', true);
  PERFORM _ud_rec(704, 'and a session with no company is still not authorized',
    _ud_call('2f000000-0000-4000-8000-0000000000ff', 'SELECT income_import_uber(' || v_rows || ')::text'),
    'ERR 42501 not_authorized');
END $$;

-- ─── 8. the candidates ──────────────────────────────────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_open text;
BEGIN
  PERFORM _ud_rec(801, 'the old candidates list only the company with a schedule row',
    _ud_call('service', $q$SELECT string_agg(company_id::text, ',' ORDER BY company_id) FROM uber_pull_candidates(100, NULL)$q$),
    co_a::text);

  PERFORM _ud_rec(802, 'its runs of the last days come with their outcomes',
    _ud_call('service', $q$SELECT (SELECT count(*) FROM jsonb_array_elements(runs) r
                                    WHERE r->>'outcome' = 'imported')::text
                             FROM uber_pull_candidates(100, NULL)$q$),
    '4');

  UPDATE uber_pull_schedules SET enabled = false WHERE company_id = co_a;
  PERFORM _ud_rec(803, 'paused by the platform, it is no candidate',
    _ud_call('service', $q$SELECT count(*)::text FROM uber_pull_candidates(100, NULL)$q$), '0');
  UPDATE uber_pull_schedules SET enabled = true WHERE company_id = co_a;
  v_open := _ud_claim(co_a, _ud_day(7));
  UPDATE companies SET approval_status = 'pending' WHERE id = co_a;
  PERFORM _ud_rec(804, 'a company that is not approved is no candidate, paused or not',
    _ud_call('service', $q$SELECT count(*)::text FROM uber_pull_candidates(100, NULL)$q$), '0');
  PERFORM _ud_rec(805, 'and the writer refuses it too, as a returned reason',
    _ud_sys(v_open, jsonb_build_array(_ud_row('1002', 'umsatz', '1.00', _ud_day(7)))),
    '{"ok": false, "reason": "company_blocked"}');
  UPDATE companies SET approval_status = 'approved' WHERE id = co_a;

  PERFORM _ud_rec(806, 'a limit of 0 is a broken contract',
    _ud_call('service', $q$SELECT count(*)::text FROM uber_pull_candidates(0, NULL)$q$), 'ERR 22023 (no hint)');

  PERFORM _ud_rec(807, 'company B sees none of company A''s runs',
    _ud_call('b0000000-0000-4000-8000-000000000001',
      'SELECT count(*)::text FROM uber_pull_runs WHERE company_id = ' || quote_literal(co_a)), '0');
  PERFORM _ud_rec(808, 'company A''s administrator sees its own',
    _ud_call('a0000000-0000-4000-8000-000000000001',
      'SELECT (count(*) > 0)::text FROM uber_pull_runs WHERE company_id = ' || quote_literal(co_a)), 'true');
END $$;

-- ─── 9. a day with an earner Reidey could not place (20261016130000) ────────
--
--  The earner sends no money, so the day is written for the others and the
--  earner is recorded on the run. Two terms, read by separate probes:
--    the ROWS: the matched earner's rows are in the table (902, 903);
--    the NAMES: the earner is on the run, and the run says gap (904, 905, 906).

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  admin_b constant text := 'b0000000-0000-4000-8000-000000000001';
  v_run   text;
  v_only  text;
  v_noted text;
  v_sys   text;
BEGIN
  v_run := _ud_claim(co_a, _ud_day(9));
  v_noted := _ud_call('service', format(
    $q$SELECT uber_pull_note_unmatched(%L::uuid,
         '[{"name": " Nobody Known ", "trips": 12, "extra": "dropped"}, {"name": "Second Person", "trips": null}]'::jsonb)::text$q$, v_run));
  PERFORM _ud_rec(901, 'the names are recorded on the open claim',
    v_noted, 'true');

  v_sys := _ud_sys(v_run, jsonb_build_array(
    _ud_row('1001', 'umsatz', '100.00', _ud_day(9), 5),
    _ud_row('1001', 'trinkgeld', '4.00', _ud_day(9))));
  PERFORM _ud_rec(902, 'ROWS: the matched earner''s day is written although unmatched earners exist',
    v_sys, '%"ok": true%"inserted": 2%', true);
  PERFORM _ud_rec(903, 'ROWS: and the income table holds them under our driver''s name',
    (SELECT count(*)::text || ' ' || min(driver_name) FROM income
      WHERE company_id = co_a AND source = 'uber' AND date = _ud_day(9)),
    E'2 Zoë  Müller');

  PERFORM _ud_rec(904, 'NAMES: the run settled as a gap, in the same call, with its rows',
    (SELECT outcome || ' ' || rows_written || ' ' || (settled_at IS NOT NULL)::text
       FROM uber_pull_runs WHERE id = v_run::uuid),
    'imported_with_gap 2 true');
  PERFORM _ud_rec(905, 'NAMES: the earners are on the run: trimmed, two keys only, trips kept or null',
    coalesce((SELECT unmatched::text FROM uber_pull_runs WHERE id = v_run::uuid), '<null>'),
    '[{"name": "Nobody Known", "trips": 12}, {"name": "Second Person", "trips": null}]');
  PERFORM _ud_rec(906, 'NAMES: the company''s own administrator reads them, another company''s reads nothing',
    _ud_call(admin_a, format($q$SELECT jsonb_array_length(unmatched)::text FROM uber_pull_runs WHERE id = %L$q$, v_run))
    || ' / ' ||
    _ud_call(admin_b, format($q$SELECT jsonb_array_length(unmatched)::text FROM uber_pull_runs WHERE id = %L$q$, v_run)),
    '2 / null');

  -- A day with nothing to write but an earner without earnings.
  v_only := _ud_claim(co_a, _ud_day(9), 'recheck');
  PERFORM _ud_rec(907, 'a gap cannot be settled for a claim that carries no names',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'imported_with_gap', NULL, 0)::text$q$, v_only)),
    'false');
  PERFORM _ud_call('service', format(
    $q$SELECT uber_pull_note_unmatched(%L::uuid, '[{"name": "Only Person", "trips": 3}]'::jsonb)::text$q$, v_only));
  PERFORM _ud_rec(908, 'with names it settles, and writes no rows',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'imported_with_gap', NULL, 0)::text$q$, v_only)),
    'true');
  PERFORM _ud_rec(909, '...as a gap with 0 rows',
    coalesce((SELECT outcome || ' ' || rows_written FROM uber_pull_runs WHERE id = v_only::uuid), '<null>'),
    'imported_with_gap 0');

  PERFORM _ud_rec(910, 'names cannot be noted on a settled claim',
    _ud_call('service', format($q$SELECT uber_pull_note_unmatched(%L::uuid, '[{"name": "Late", "trips": 1}]'::jsonb)::text$q$, v_run)),
    'false');
  PERFORM _ud_rec(911, 'a malformed entry is refused',
    _ud_call('service', format($q$SELECT uber_pull_note_unmatched(%L::uuid, '[{"name": ""}]'::jsonb)::text$q$, v_only)),
    'ERR 22023 (no hint)');
  PERFORM _ud_rec(912, 'so is a payload that is not an array',
    _ud_call('service', format($q$SELECT uber_pull_note_unmatched(%L::uuid, '{"name": "x"}'::jsonb)::text$q$, v_only)),
    'ERR 22023 (no hint)');
  PERFORM _ud_rec(913, 'and more than 200 entries',
    _ud_call('service', format($q$SELECT uber_pull_note_unmatched(%L::uuid,
       (SELECT jsonb_agg(jsonb_build_object('name', 'p' || g)) FROM generate_series(1, 201) g))::text$q$, v_only)),
    'ERR 22023 (no hint)');
  PERFORM _ud_rec(914, 'anon cannot note',
    _ud_call('anon', format($q$SELECT uber_pull_note_unmatched(%L::uuid, '[]'::jsonb)::text$q$, v_only)),
    'ERR 42501%', true);
  PERFORM _ud_rec(915, 'an administrator cannot note',
    _ud_call(admin_a, format($q$SELECT uber_pull_note_unmatched(%L::uuid, '[]'::jsonb)::text$q$, v_only)),
    'ERR 42501%', true);

  PERFORM _ud_rec(916, 'the outcome set admits the gap and still refuses an unknown value',
    _ud_call('owner', format($q$UPDATE uber_pull_runs SET outcome = 'bogus' WHERE id = %L RETURNING 'x'$q$, v_run)),
    'ERR 23514 uber_pull_runs_outcome_check');
END $$;

-- ─── 10. a figure below zero is recorded, not dropped (20261016150000) ──────
--
--  income.amount cannot hold a negative, so the row builder skips it; the run
--  records it, and a run with skipped figures is a gap exactly like one with
--  unmatched earners. Company B is used because company A's days are claimed.

DO $$
DECLARE
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  v_run   text;
  v_only  text;
BEGIN
  v_run := _ud_claim(co_b, _ud_day(9));
  PERFORM _ud_rec(1001, 'skipped figures are recorded on the open claim',
    _ud_call('service', format(
      $q$SELECT uber_pull_note_skipped(%L::uuid,
         '[{"name": " Anna ", "type": "aktionen", "cents": -1200, "extra": "dropped"}]'::jsonb)::text$q$, v_run)),
    'true');
  PERFORM _ud_rec(1002, 'ROWS: the day is still written for the positive figures',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1001', 'umsatz', '80.00', _ud_day(9), 4))),
    '%"ok": true%"inserted": 1%', true);
  PERFORM _ud_rec(1003, 'RECORD: the run settled as a gap with only skipped figures, and holds them',
    coalesce((SELECT outcome || ' ' || skipped::text FROM uber_pull_runs WHERE id = v_run::uuid), '<null>'),
    'imported_with_gap [{"name": "Anna", "type": "aktionen", "cents": -1200}]');
  PERFORM _ud_rec(1004, 'no negative row exists in income',
    (SELECT count(*)::text FROM income WHERE company_id = co_b AND source = 'uber' AND amount < 0), '0');

  v_only := _ud_claim(co_b, _ud_day(9), 'recheck');
  PERFORM _ud_rec(1005, 'a gap cannot be settled for a claim that left nothing out',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'imported_with_gap', NULL, 0)::text$q$, v_only)),
    'false');
  PERFORM _ud_call('service', format(
    $q$SELECT uber_pull_note_skipped(%L::uuid, '[{"name": "Only", "type": "bargeld", "cents": -5}]'::jsonb)::text$q$, v_only));
  PERFORM _ud_rec(1006, 'with a skipped figure it settles',
    _ud_call('service', format($q$SELECT uber_pull_settle(%L::uuid, 'imported_with_gap', NULL, 0)::text$q$, v_only)),
    'true');

  PERFORM _ud_rec(1007, 'a non-negative amount is refused',
    _ud_call('service', format($q$SELECT uber_pull_note_skipped(%L::uuid, '[{"name": "x", "type": "umsatz", "cents": 5}]'::jsonb)::text$q$, v_run)),
    'ERR 22023 (no hint)');
  PERFORM _ud_rec(1008, 'so is an unknown type',
    _ud_call('service', format($q$SELECT uber_pull_note_skipped(%L::uuid, '[{"name": "x", "type": "tax", "cents": -5}]'::jsonb)::text$q$, v_run)),
    'ERR 22023 (no hint)');
  PERFORM _ud_rec(1009, 'a settled claim takes no more',
    _ud_call('service', format($q$SELECT uber_pull_note_skipped(%L::uuid, '[{"name": "x", "type": "umsatz", "cents": -5}]'::jsonb)::text$q$, v_run)),
    'false');
  PERFORM _ud_rec(1010, 'anon and an administrator cannot note',
    _ud_call('anon', format($q$SELECT uber_pull_note_skipped(%L::uuid, '[]'::jsonb)::text$q$, v_run))
    || ' | ' ||
    _ud_call(admin_a, format($q$SELECT uber_pull_note_skipped(%L::uuid, '[]'::jsonb)::text$q$, v_run)),
    'ERR 42501 (no hint) | ERR 42501 (no hint)');
END $$;

-- ─── 11. the scheduled writer stores a negative fare, promotion and tip ────
--
--  (20261016170000) The same rule as income-import-uber.sql section 8, through
--  the system writer, which carries its own copy of the amount clause.

DO $$
DECLARE
  co_b  constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_run text;
  v_cnt integer;
BEGIN
  v_run := _ud_claim(co_b, _ud_day(8));
  PERFORM _ud_rec(1101, 'a negative promotion and a negative tip are written beside a positive fare',
    _ud_sys(v_run, jsonb_build_array(
      _ud_row('1001', 'umsatz',    '80.00',  _ud_day(8), 4),
      _ud_row('1001', 'aktionen',  '-20.00', _ud_day(8)),
      _ud_row('1001', 'trinkgeld', '-5.50',  _ud_day(8)))),
    '%"ok": true%"inserted": 3%', true);
  PERFORM _ud_rec(1102, 'they are stored with their sign, and the day sums to what Uber kept',
    (SELECT string_agg(type || ':' || amount::text, ' ' ORDER BY type) || ' = ' || sum(amount)::text
       FROM income WHERE company_id = co_b AND source = 'uber' AND date = _ud_day(8)),
    'aktionen:-20.00 trinkgeld:-5.50 umsatz:80.00 = 54.50');

  v_run := _ud_claim(co_b, _ud_day(8), 'recheck');
  v_cnt := (SELECT count(*) FROM income WHERE company_id = co_b);
  PERFORM _ud_rec(1103, 'a negative cash figure is still refused by the writer, and nothing is written',
    _ud_sys(v_run, jsonb_build_array(_ud_row('1001', 'bargeld', '-3.00', _ud_day(8)))) || ' / ' ||
    (SELECT count(*) FROM income WHERE company_id = co_b)::text,
    '{"ok": false, "reason": "invalid_request"} / ' || v_cnt::text);
END $$;

-- ═══ the morning pull for every company (20261130100000) ════════════════════
--
--  Company C carries the writer's probes and D the candidates' changes, both
--  new, so nothing here depends on the days §2-§11 wrote for A and B. The
--  morning is computed the way the functions compute it.

CREATE OR REPLACE FUNCTION _ud_morning() RETURNS date
LANGUAGE sql STABLE AS $$
  SELECT ((now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours')::date
$$;

CREATE OR REPLACE FUNCTION _ud_claim_daily(p_company uuid, p_day date, p_morning date) RETURNS text
LANGUAGE sql AS $$
  SELECT _ud_call('service', format('SELECT uber_pull_claim_daily(%L, %L, %L)::text', p_company, p_day, p_morning))
$$;

/* An open daily claim written by the owner: the writer reads the claim's day
   and never its morning, so a day can be synced more often than the two
   mornings the claim function admits. */
CREATE OR REPLACE FUNCTION _ud_open_daily(p_company uuid, p_day date, p_morning date) RETURNS text
LANGUAGE sql AS $$
  INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day)
  VALUES (p_company, p_day, 'daily', p_morning) RETURNING id::text
$$;

CREATE OR REPLACE FUNCTION _ud_dsync(p_run text, p_rows jsonb, p_reported jsonb) RETURNS text
LANGUAGE sql AS $$
  SELECT _ud_call('service', format('SELECT income_uber_day_sync(%L::uuid, %L::jsonb, %L::jsonb)::text',
                                    p_run, p_rows::text, p_reported::text))
$$;

/* The writer's answer on one line: `outcome +inserted -deleted c<changed>
   u<unchanged> h<held back>`, `refused <reason>`, or an error as it came. */
CREATE OR REPLACE FUNCTION _ud_brief(p text) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE j jsonb;
BEGIN
  IF p NOT LIKE '{%' THEN RETURN p; END IF;
  j := p::jsonb;
  IF (j->>'ok')::boolean IS NOT TRUE THEN RETURN 'refused ' || coalesce(j->>'reason', '?'); END IF;
  RETURN format('%s +%s -%s c%s u%s h%s', j->>'outcome', j->>'inserted', j->>'deleted',
                j->>'changed_drivers', j->>'unchanged_drivers', j->>'held_back');
END $$;

/* The candidates among C and D, comma-separated (other files' companies, if
   any are left, are not this file's to count). */
CREATE OR REPLACE FUNCTION _ud_cd_candidates(p_after uuid DEFAULT NULL) RETURNS text
LANGUAGE sql AS $$
  SELECT _ud_call('service', format(
    $q$SELECT coalesce(string_agg(right(company_id::text, 2), ',' ORDER BY company_id), '-')
         FROM uber_pull_daily_candidates(100, %L)
        WHERE company_id IN ('c0000000-0000-4000-8000-00000000002c', 'c0000000-0000-4000-8000-00000000002d')$q$,
    p_after))
$$;

DO $$
DECLARE
  co_c constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  co_d constant uuid := 'c0000000-0000-4000-8000-00000000002d';
BEGIN
  INSERT INTO companies (id, name, slug, approval_status, status, plan, subscription_status)
  VALUES (co_c, 'Test C (morning pull)', 'test-c-morning-pull', 'approved', 'active', 'basic', 'active'),
         (co_d, 'Test D (morning pull)', 'test-d-morning-pull', 'approved', 'active', 'basic', 'active');

  INSERT INTO drivers (id, company_id, name) VALUES
    ('2f000000-0000-4000-8000-0000000000c1', co_c, 'Lena  Weiß'),
    ('2f000000-0000-4000-8000-0000000000c2', co_c, 'Hand Typed'),
    ('2f000000-0000-4000-8000-0000000000c3', co_c, 'Week Imp'),
    ('2f000000-0000-4000-8000-0000000000c4', co_c, 'Quiet Driver');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  VALUES (co_c, 'reidey', '3001', '2f000000-0000-4000-8000-0000000000c1', 'linked', now()),
         (co_c, 'reidey', '3002', '2f000000-0000-4000-8000-0000000000c2', 'linked', now()),
         (co_c, 'reidey', '3003', '2f000000-0000-4000-8000-0000000000c3', 'linked', now()),
         (co_c, 'reidey', '3004', '2f000000-0000-4000-8000-0000000000c4', 'linked', now());
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, status, proposed_name)
  VALUES (co_c, 'reidey', '3009', 'pending', 'Nobody Linked');

  -- C holds a sealed token; D a credential that was never sealed.
  INSERT INTO app_private.partner_credentials (company_id, partner, key_hash, sealed_token)
  VALUES (co_c, 'reidey', repeat('c', 64), 'v1.morning.pull'),
         (co_d, 'reidey', repeat('d', 64), NULL);
END $$;

-- ─── 12. the morning's candidates ──────────────────────────────────────────

DO $$
DECLARE
  co_c    constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  co_d    constant uuid := 'c0000000-0000-4000-8000-00000000002d';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  v_fn    text;
  v_n     integer := 0;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    $q$SELECT count(*)::text FROM uber_pull_daily_candidates(1, NULL)$q$,
    $q$SELECT uber_pull_claim_daily('c0000000-0000-4000-8000-00000000002c', current_date - 2, current_date)::text$q$,
    $q$SELECT income_uber_day_sync(gen_random_uuid(), '[]'::jsonb, '["1"]'::jsonb)::text$q$
  ] LOOP
    v_n := v_n + 1;
    PERFORM _ud_rec(1200 + v_n, 'anon cannot execute the morning function ' || v_n,
      _ud_call('anon', v_fn), 'ERR 42501%', true);
    PERFORM _ud_rec(1203 + v_n, 'an administrator cannot execute the morning function ' || v_n,
      _ud_call(admin_a, v_fn), 'ERR 42501%', true);
  END LOOP;

  PERFORM _ud_rec(1210, 'a sealed token makes C a candidate with no schedule row; an unsealed one leaves D out',
    _ud_cd_candidates() || ' | ' || (SELECT count(*)::text FROM uber_pull_schedules WHERE company_id = co_c), '2c | 0');

  UPDATE app_private.partner_credentials SET sealed_token = 'v1.morning.pull' WHERE company_id = co_d;
  PERFORM _ud_rec(1211, 'sealed, D starts by itself: nobody switched anything on',
    _ud_cd_candidates(), '2c,2d');

  INSERT INTO uber_pull_schedules (company_id, enabled) VALUES (co_d, false);
  PERFORM _ud_rec(1212, 'the platform''s pause takes D out',
    _ud_cd_candidates(), '2c');
  UPDATE uber_pull_schedules SET enabled = true WHERE company_id = co_d;
  PERFORM _ud_rec(1213, 'and lifting it brings D back',
    _ud_cd_candidates(), '2c,2d');

  UPDATE app_private.partner_credentials SET disabled_at = now() WHERE company_id = co_d;
  PERFORM _ud_rec(1214, 'a disabled credential is no connection',
    _ud_cd_candidates(), '2c');
  UPDATE app_private.partner_credentials SET disabled_at = NULL WHERE company_id = co_d;

  UPDATE companies SET subscription_expires_at = now() - interval '1 day' WHERE id = co_d;
  PERFORM _ud_rec(1215, 'nor is a company whose subscription has run out',
    _ud_cd_candidates(), '2c');
  UPDATE companies SET subscription_expires_at = NULL, approval_status = 'pending' WHERE id = co_d;
  PERFORM _ud_rec(1216, 'nor one that is not approved',
    _ud_cd_candidates(), '2c');
  UPDATE companies SET approval_status = 'approved', status = 'suspended' WHERE id = co_d;
  PERFORM _ud_rec(1217, 'nor a suspended one',
    _ud_cd_candidates(), '2c');
  UPDATE companies SET status = 'active' WHERE id = co_d;

  PERFORM _ud_rec(1218, 'pages after the last company of the page before',
    _ud_cd_candidates(co_c), '2d');
  PERFORM _ud_rec(1219, 'a limit of 0 or above 500 is a broken contract',
    _ud_call('service', $q$SELECT count(*)::text FROM uber_pull_daily_candidates(0, NULL)$q$) || ' | ' ||
    _ud_call('service', $q$SELECT count(*)::text FROM uber_pull_daily_candidates(501, NULL)$q$),
    'ERR 22023% | ERR 22023%', true);
END $$;

-- ─── 13. the morning's claim ───────────────────────────────────────────────

DO $$
DECLARE
  co_c constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  co_d constant uuid := 'c0000000-0000-4000-8000-00000000002d';
  m    constant date := _ud_morning();
  c_uuid constant text := '________-____-____-____-____________';
  v_run text;
BEGIN
  v_run := _ud_claim_daily(co_c, m - 1, m);
  PERFORM _ud_rec(1301, 'the day before the morning is claimed: a uuid comes back', v_run, c_uuid, true);
  PERFORM _ud_rec(1302, 'the same (day, morning) again answers NULL',
    _ud_claim_daily(co_c, m - 1, m), 'null');
  PERFORM _ud_rec(1303, 'the claim is a daily one and names its morning',
    (SELECT pass || ' ' || (occurrence_day = m)::text || ' ' || (settled_at IS NULL)::text
       FROM uber_pull_runs WHERE id = v_run::uuid),
    'daily true true');
  PERFORM _ud_rec(1304, 'a day is claimed again by the next morning: that is how a correction comes in',
    _ud_claim_daily(co_c, m - 2, m - 1) || ' | ' || _ud_claim_daily(co_c, m - 2, m),
    c_uuid || ' | ' || c_uuid, true);
  PERFORM _ud_rec(1305, 'the old first pass of the same day is its own claim, and still claimed once',
    _ud_claim(co_c, m - 1) || ' | ' || _ud_claim(co_c, m - 1), c_uuid || ' | null', true);

  PERFORM _ud_rec(1306, 'the morning''s own day is not a completed day of it',
    _ud_claim_daily(co_c, m, m), 'ERR 22023%', true);
  PERFORM _ud_rec(1307, 'nor is a day eight before the morning',
    _ud_claim_daily(co_c, m - 8, m), 'ERR 22023%', true);
  PERFORM _ud_rec(1308, 'a morning two back, or one still to come, is refused',
    _ud_claim_daily(co_c, m - 3, m - 2) || ' | ' || _ud_claim_daily(co_c, m - 1, m + 1),
    'ERR 22023% | ERR 22023%', true);
  PERFORM _ud_rec(1309, 'a missing day or morning is a broken contract',
    _ud_claim_daily(co_c, NULL, m) || ' | ' || _ud_claim_daily(co_c, m - 1, NULL),
    'ERR 22023% | ERR 22023%', true);

  UPDATE companies SET approval_status = 'pending' WHERE id = co_d;
  v_run := _ud_claim_daily(co_d, m - 1, m);
  PERFORM _ud_rec(1310, 'a company that is not approved claims nothing, and no row is written',
    v_run || ' | ' ||
    (SELECT count(*)::text FROM uber_pull_runs WHERE company_id = co_d), 'null | 0');
  UPDATE companies SET approval_status = 'approved' WHERE id = co_d;

  PERFORM _ud_rec(1311, 'the table refuses a daily row eight days from its morning, one with no morning, and a first pass with one',
    _ud_call('owner', format($q$INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day) VALUES (%L, %L, 'daily', %L) RETURNING 'x'$q$, co_c, m - 9, m - 1))
    || ' | ' ||
    _ud_call('owner', format($q$INSERT INTO uber_pull_runs (company_id, day_key, pass) VALUES (%L, %L, 'daily') RETURNING 'x'$q$, co_c, m - 9))
    || ' | ' ||
    _ud_call('owner', format($q$INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day) VALUES (%L, %L, 'first', %L) RETURNING 'x'$q$, co_c, m - 9, m)),
    'ERR 23514 uber_pull_runs_occurrence_check | ERR 23514 uber_pull_runs_occurrence_check | ERR 23514 uber_pull_runs_occurrence_check');

  PERFORM _ud_rec(1312, 'the candidates carry C''s daily claims of the last mornings, and not the first pass',
    _ud_call('service', format($q$SELECT (SELECT count(*) FROM jsonb_array_elements(runs) r
                                          WHERE r->>'occurrence_day' IS NOT NULL)::text
                                         || '/' || jsonb_array_length(runs)::text
                                    FROM uber_pull_daily_candidates(100, NULL) WHERE company_id = %L$q$, co_c)),
    '3/3');
END $$;

-- ─── 14. the morning's writer ──────────────────────────────────────────────
--
--  d1 = morning - 3: Hand Typed has a hand-typed row that week, Week Imp an
--  Uber row the button imported over several days around d1. The writer reads
--  the claim's day, never its morning, so the owner opens more claims of a day
--  than the claim function would.

DO $$
DECLARE
  co_c constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  m    constant date := _ud_morning();
  d1   constant date := _ud_morning() - 3;
  d2   constant date := _ud_morning() - 4;
  d3   constant date := _ud_morning() - 5;
  d4   constant date := _ud_morning() - 6;
  d5   constant date := _ud_morning() - 7;
  v_run   text;
  v_first text;
  v_ids   text;
  v_got   text;
  v_cnt   integer;
BEGIN
  -- A probe that reads what the writer did reads it in a statement of its own:
  -- a subquery beside the call shares the statement's snapshot, taken before
  -- the writer ran, and would see the day as it was.
  INSERT INTO income (description, amount, type, driver_name, date, company_id)
  VALUES ('hand typed', 40.00, 'umsatz', 'Hand Typed', d1, co_c);
  INSERT INTO income (description, amount, type, driver_name, date, company_id,
                      source, source_period_start, source_period_end, source_driver_key)
  VALUES ('Woche 1 - Uber', 210.00, 'umsatz', 'Week Imp', d1 - 1, co_c,
          'uber', d1 - 1, d1 + 1, '3003');

  -- d1, first morning.
  v_run := _ud_open_daily(co_c, d1, m - 2);
  PERFORM _ud_rec(1401, 'a first sync writes the synced driver and holds back the other two, with no row for Quiet Driver',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(
      _ud_row('3001', 'umsatz',    '100.00', d1, 5),
      _ud_row('3001', 'trinkgeld', '4.50',   d1),
      _ud_row('3002', 'umsatz',    '50.00',  d1, 2),
      _ud_row('3003', 'umsatz',    '70.00',  d1, 3)),
      '["3001", "3002", "3003", "3004"]'::jsonb)),
    'imported +2 -0 c1 u0 h2');
  PERFORM _ud_rec(1402, 'driver_name is OUR drivers row''s name, double space included',
    (SELECT string_agg(DISTINCT driver_name, '|') FROM income
      WHERE company_id = co_c AND source = 'uber' AND source_period_start = d1 AND source_period_end = d1),
    'Lena  Weiß');
  PERFORM _ud_rec(1403, 'the held-back drivers are on the claim by name and reason',
    (SELECT held_back::text FROM uber_pull_runs WHERE id = v_run::uuid),
    '[{"name": "Hand Typed", "reason": "manual_rows"}, {"name": "Week Imp", "reason": "week_imported"}]');
  PERFORM _ud_rec(1404, 'the claim was settled by the writer, in the same call',
    (SELECT outcome || ' ' || rows_written || ' ' || rows_deleted || ' ' || driver_count || ' ' || (settled_at IS NOT NULL)::text
       FROM uber_pull_runs WHERE id = v_run::uuid),
    'imported 2 0 1 true');
  PERFORM _ud_rec(1405, 'no Uber day row for a held-back driver; the hand row and the imported week stand',
    (SELECT count(*)::text FROM income WHERE company_id = co_c AND source_driver_key IN ('3002', '3003')
        AND source_period_start = d1 AND source_period_end = d1)
    || ' | ' ||
    (SELECT count(*)::text FROM income WHERE company_id = co_c AND (source IS NULL OR source_period_start <> source_period_end)),
    '0 | 2');

  -- d1, the next morning: Uber changed nothing.
  v_ids := (SELECT string_agg(id::text, ',' ORDER BY id) FROM income
             WHERE company_id = co_c AND source = 'uber' AND source_period_start = d1 AND source_period_end = d1);
  v_run := _ud_open_daily(co_c, d1, m - 1);
  v_got := _ud_brief(_ud_dsync(v_run, jsonb_build_array(
      _ud_row('3001', 'trinkgeld', '4.50',   d1),
      _ud_row('3001', 'umsatz',    '100.00', d1, 5)),
      '["3001"]'::jsonb));
  PERFORM _ud_rec(1406, 'the same figures again change nothing and say so',
    v_got || ' | ' || (SELECT outcome FROM uber_pull_runs WHERE id = v_run::uuid),
    'unchanged +0 -0 c0 u1 h0 | unchanged');
  PERFORM _ud_rec(1407, 'the rows themselves were not touched',
    ((SELECT string_agg(id::text, ',' ORDER BY id) FROM income
       WHERE company_id = co_c AND source = 'uber' AND source_period_start = d1 AND source_period_end = d1) = v_ids)::text,
    'true');

  -- d1, the morning after: Uber corrected the fare and dropped the tip.
  v_run := _ud_open_daily(co_c, d1, m);
  PERFORM _ud_rec(1408, 'a correction replaces the driver''s day',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '120.00', d1, 6)), '["3001"]'::jsonb)),
    'imported +1 -2 c1 u0 h0');
  PERFORM _ud_rec(1409, 'and the day holds exactly the new figure',
    (SELECT string_agg(type || ':' || amount::text || ':' || coalesce(trip_count::text, '-'), ' ' ORDER BY type)
       FROM income WHERE company_id = co_c AND source = 'uber' AND source_period_start = d1 AND source_period_end = d1),
    'umsatz:120.00:6');

  -- d2: a reported driver with nothing loses the day.
  v_run := _ud_open_daily(co_c, d2, m - 3);
  PERFORM _ud_rec(1410, 'a day is written',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '10.00', d2)), '["3001"]'::jsonb)),
    'imported +1 -0 c1 u0 h0');
  v_run := _ud_open_daily(co_c, d2, m - 2);
  v_got := _ud_brief(_ud_dsync(v_run, '[]'::jsonb, '["3001"]'::jsonb));
  PERFORM _ud_rec(1411, 'reported with no rows, the driver''s day is removed',
    v_got || ' | ' ||
    (SELECT count(*)::text FROM income WHERE company_id = co_c AND source = 'uber' AND date = d2
        AND source_driver_key = '3001'),
    'imported +0 -1 c1 u0 h0 | 0');

  -- d3: a driver Reidey did not report is never touched; a trip count alone
  -- is a change; a fare below zero is stored.
  v_run := _ud_open_daily(co_c, d3, m - 4);
  PERFORM _ud_rec(1412, 'two drivers are written',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '10.00', d3),
                                                 _ud_row('3004', 'umsatz', '20.00', d3)),
                        '["3001", "3004"]'::jsonb)),
    'imported +2 -0 c2 u0 h0');
  v_run := _ud_open_daily(co_c, d3, m - 3);
  v_got := _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3004', 'umsatz', '25.00', d3)), '["3004"]'::jsonb));
  PERFORM _ud_rec(1413, 'a sync of one driver leaves the unreported one exactly as it was',
    v_got || ' | ' ||
    (SELECT string_agg(source_driver_key || ':' || amount::text, ' ' ORDER BY source_driver_key)
       FROM income WHERE company_id = co_c AND source = 'uber' AND date = d3),
    'imported +1 -1 c1 u0 h0 | 3001:10.00 3004:25.00');
  v_run := _ud_open_daily(co_c, d3, m - 2);
  PERFORM _ud_rec(1414, 'a trip count alone is a change',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '10.00', d3, 3)), '["3001"]'::jsonb)),
    'imported +1 -1 c1 u0 h0');
  v_run := _ud_open_daily(co_c, d3, m - 1);
  v_got := _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '-5.00', d3)), '["3001"]'::jsonb));
  PERFORM _ud_rec(1415, 'a fare below zero is stored with its sign',
    v_got || ' | ' ||
    (SELECT amount::text FROM income WHERE company_id = co_c AND source = 'uber' AND date = d3 AND source_driver_key = '3001'),
    'imported +1 -1 c1 u0 h0 | -5.00');

  -- d4: refusals are returned values, write nothing and leave the claim open.
  v_cnt := (SELECT count(*) FROM income WHERE company_id = co_c);
  v_run := _ud_open_daily(co_c, d4, m - 5);
  PERFORM _ud_rec(1416, 'an unlinked driver with money stops the day',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '5.00', d4),
                                                 _ud_row('3009', 'umsatz', '5.00', d4)),
                        '["3001", "3009"]'::jsonb)),
    'refused driver_not_linked');
  PERFORM _ud_rec(1417, 'a row of another day',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '5.00', d4 - 1)), '["3001"]'::jsonb)),
    'refused wrong_day');
  PERFORM _ud_rec(1418, 'a row of a driver not reported, a type twice, an empty or malformed list, a negative cash figure',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '5.00', d4)), '["3004"]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '5.00', d4), _ud_row('3001', 'umsatz', '6.00', d4)), '["3001"]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync(v_run, '[]'::jsonb, '[]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync(v_run, '[]'::jsonb, '["30 01"]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'bargeld', '-1.00', d4)), '["3001"]'::jsonb)),
    'refused invalid_request | refused invalid_request | refused invalid_request | refused invalid_request | refused invalid_request');
  UPDATE companies SET status = 'suspended' WHERE id = co_c;
  PERFORM _ud_rec(1419, 'a suspended company',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '5.00', d4)), '["3001"]'::jsonb)),
    'refused company_blocked');
  UPDATE companies SET status = 'active' WHERE id = co_c;
  PERFORM _ud_rec(1420, 'nothing was written and the claim is still open',
    (SELECT count(*) FROM income WHERE company_id = co_c)::text || ' ' ||
    (SELECT (settled_at IS NULL)::text FROM uber_pull_runs WHERE id = v_run::uuid),
    v_cnt::text || ' true');
  v_first := _ud_claim(co_c, d4);
  PERFORM _ud_rec(1421, 'an old first-pass claim, an unknown run and a settled one are not the writer''s',
    _ud_brief(_ud_dsync(v_first, '[]'::jsonb, '["3001"]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync(gen_random_uuid()::text, '[]'::jsonb, '["3001"]'::jsonb)) || ' | ' ||
    _ud_brief(_ud_dsync((SELECT id::text FROM uber_pull_runs WHERE company_id = co_c AND day_key = d1 AND occurrence_day = m),
                        '[]'::jsonb, '["3001"]'::jsonb)),
    'refused wrong_pass | refused run_not_open | refused run_not_open');

  -- d5: an earner Reidey could not place makes it a gap, the rest is written.
  v_run := _ud_open_daily(co_c, d5, m - 6);
  PERFORM _ud_call('service', format($q$SELECT uber_pull_note_unmatched(%L::uuid, '[{"name": "Nobody Linked", "trips": 2}]'::jsonb)::text$q$, v_run));
  PERFORM _ud_rec(1422, 'with an unmatched earner on the claim the day is a gap',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '9.00', d5)), '["3001"]'::jsonb)),
    'imported_with_gap +1 -0 c1 u0 h0');

  -- Control: the hand-typed row is what held Hand Typed back. Without it the
  -- next sync of d1 writes the driver, and Lena's unchanged day is left alone.
  DELETE FROM income WHERE company_id = co_c AND source IS NULL AND driver_name = 'Hand Typed';
  v_run := _ud_open_daily(co_c, d1, m + 1);
  PERFORM _ud_rec(1423, 'CONTROL: without the hand-typed row, Hand Typed is written',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '120.00', d1, 6),
                                                 _ud_row('3002', 'umsatz', '50.00',  d1, 2)),
                        '["3001", "3002"]'::jsonb)),
    'imported +1 -0 c1 u1 h0');
END $$;

-- ─── 15. held_back names a driver, never an id ─────────────────────────────

DO $$
DECLARE
  co_c  constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  v_run uuid := (SELECT r.id FROM uber_pull_runs r
                  WHERE r.company_id = co_c AND r.pass = 'daily' ORDER BY r.claimed_at, r.id LIMIT 1);
  v_upd text := 'UPDATE uber_pull_runs SET held_back = %L::jsonb WHERE id = %L RETURNING ''stored''';
BEGIN
  PERFORM _ud_rec(1501, 'the driver delete guard excludes held_back, with a reason',
    (SELECT count(*)::text FROM app_private.driver_reference_json_exclusions() e
      WHERE e.tbl = 'uber_pull_runs' AND e.col = 'held_back' AND btrim(e.reason) <> ''), '1');
  PERFORM _ud_rec(1502, 'and still searches the run''s two other json columns',
    (SELECT string_agg(s.col::text || '|' || s.kind, ',' ORDER BY s.col)
       FROM app_private.driver_reference_columns() s WHERE s.tbl = 'uber_pull_runs'),
    'skipped|json,unmatched|json');

  PERFORM _ud_rec(1503, 'an entry that carries a driver id beside the name is refused',
    _ud_call('owner', format(v_upd,
      '[{"name": "Lena  Weiß", "reason": "manual_rows", "driver_id": "2f000000-0000-4000-8000-0000000000c1"}]', v_run)),
    'ERR 23514 uber_pull_runs_held_back_check');
  PERFORM _ud_rec(1504, 'so is a bare id, an id in the name, and a reason nobody writes',
    _ud_call('owner', format(v_upd, '["2f000000-0000-4000-8000-0000000000c1"]', v_run))
    || ' | ' ||
    _ud_call('owner', format(v_upd, '[{"name": {"id": "2f000000-0000-4000-8000-0000000000c1"}, "reason": "manual_rows"}]', v_run))
    || ' | ' ||
    _ud_call('owner', format(v_upd, '[{"name": "Lena  Weiß", "reason": "deleted"}]', v_run)),
    'ERR 23514 uber_pull_runs_held_back_check | ERR 23514 uber_pull_runs_held_back_check | ERR 23514 uber_pull_runs_held_back_check');
  PERFORM _ud_rec(1505, 'CONTROL: the same row takes a well-formed value, so the refusals are the CHECK',
    coalesce(v_run::text, 'no daily run') || ' ' ||
    _ud_call('owner', format(v_upd, '[{"name": "Lena  Weiß", "reason": "week_imported"}]', v_run)),
    v_run::text || ' stored');
END $$;

-- ─── 16. an unlinked earner is a recorded gap, not a lost day (20261130110000) ─
--
--  Until 20261130110000 one earner with money and no confirmed link stopped the
--  company's whole day. Now the job records the earner on the claim first
--  (uber_pull_note_unlinked) and the writer writes the linked drivers and
--  settles imported_with_gap. 3009 is C's pending, never-linked earner.

DO $$
DECLARE
  co_c    constant uuid := 'c0000000-0000-4000-8000-00000000002c';
  admin_a constant text := 'a0000000-0000-4000-8000-000000000001';
  -- A day no other section touches; its mornings are the two after it (a
  -- morning is 1 to 7 days after its day, uber_pull_runs_occurrence_check).
  d6      constant date := _ud_morning() - 30;
  v_run   text;
  v_next  text;
  v_upd   text := 'UPDATE uber_pull_runs SET unlinked = %L::jsonb WHERE id = %L RETURNING ''stored''';
BEGIN
  v_run := _ud_open_daily(co_c, d6, d6 + 1);
  PERFORM _ud_rec(1601, 'the job records the unlinked earner on its open claim',
    _ud_call('service', format($q$SELECT uber_pull_note_unlinked(%L::uuid,
      '[{"name": "  Nobody  Linked ", "reason": "name_ambiguous", "external_driver_id": "3009"}]'::jsonb)::text$q$, v_run)),
    'true');
  PERFORM _ud_rec(1602, 'stored as a name and a reason only: trimmed, the id the job sent dropped',
    (SELECT unlinked::text FROM uber_pull_runs WHERE id = v_run::uuid),
    '[{"name": "Nobody  Linked", "reason": "name_ambiguous"}]');
  PERFORM _ud_rec(1603, 'the writer writes the linked driver and calls the day a gap',
    _ud_brief(_ud_dsync(v_run, jsonb_build_array(_ud_row('3001', 'umsatz', '80.00', d6, 4)),
                        '["3001", "3009"]'::jsonb)),
    'imported_with_gap +1 -0 c1 u0 h0');
  PERFORM _ud_rec(1604, 'the claim is settled as that gap, with the linked driver''s row',
    (SELECT outcome || ' ' || rows_written || ' ' || (settled_at IS NOT NULL)::text FROM uber_pull_runs WHERE id = v_run::uuid),
    'imported_with_gap 1 true');
  PERFORM _ud_rec(1605, 'a row in the unlinked earner''s name was never written',
    (SELECT count(*)::text FROM income WHERE company_id = co_c AND source_driver_key = '3009'),
    '0');

  -- CONTROL: the same day the next morning, nothing recorded: no gap, so the
  -- gap of 1603 came from the record and from nothing else.
  v_next := _ud_open_daily(co_c, d6, d6 + 2);
  PERFORM _ud_rec(1606, 'CONTROL: the same day without the record is no gap',
    _ud_brief(_ud_dsync(v_next, jsonb_build_array(_ud_row('3001', 'umsatz', '80.00', d6, 4)),
                        '["3001", "3009"]'::jsonb)),
    'unchanged +0 -0 c0 u1 h0');

  PERFORM _ud_rec(1607, 'nothing can be recorded on a settled claim',
    _ud_call('service', format($q$SELECT uber_pull_note_unlinked(%L::uuid, '[]'::jsonb)::text$q$, v_run)),
    'false');
  PERFORM _ud_rec(1608, 'a reason nobody gives, an empty name, a non-array and more than 200 are refused',
    _ud_call('service', format($q$SELECT uber_pull_note_unlinked(gen_random_uuid(),
      '[{"name": "A", "reason": "manual_rows"}]'::jsonb)::text$q$))
    || ' | ' ||
    _ud_call('service', $q$SELECT uber_pull_note_unlinked(gen_random_uuid(), '[{"name": "  ", "reason": "too_many"}]'::jsonb)::text$q$)
    || ' | ' ||
    _ud_call('service', $q$SELECT uber_pull_note_unlinked(gen_random_uuid(), '{"name": "A", "reason": "too_many"}'::jsonb)::text$q$)
    || ' | ' ||
    _ud_call('service', $q$SELECT uber_pull_note_unlinked(gen_random_uuid(),
       (SELECT jsonb_agg(jsonb_build_object('name', 'p' || g, 'reason', 'too_many')) FROM generate_series(1, 201) g))::text$q$),
    'ERR 22023 (no hint) | ERR 22023 (no hint) | ERR 22023 (no hint) | ERR 22023 (no hint)');
  PERFORM _ud_rec(1609, 'anon and an administrator cannot record',
    _ud_call('anon', format($q$SELECT uber_pull_note_unlinked(%L::uuid, '[]'::jsonb)::text$q$, v_next))
    || ' | ' ||
    _ud_call(admin_a, format($q$SELECT uber_pull_note_unlinked(%L::uuid, '[]'::jsonb)::text$q$, v_next)),
    'ERR 42501% | ERR 42501%', true);

  PERFORM _ud_rec(1610, 'the driver delete guard excludes unlinked, with a reason, and still reads the other two',
    (SELECT count(*)::text FROM app_private.driver_reference_json_exclusions() e
      WHERE e.tbl = 'uber_pull_runs' AND e.col = 'unlinked' AND btrim(e.reason) <> '')
    || ' ' ||
    (SELECT string_agg(c.col::text || '|' || c.kind, ',' ORDER BY c.col)
       FROM app_private.driver_reference_columns() c WHERE c.tbl = 'uber_pull_runs'),
    '1 skipped|json,unmatched|json');
  PERFORM _ud_rec(1611, 'unlinked takes no id: beside the name, alone, or as the name',
    _ud_call('owner', format(v_upd,
      '[{"name": "Nobody Linked", "reason": "too_many", "driver_id": "2f000000-0000-4000-8000-0000000000c1"}]', v_next))
    || ' | ' ||
    _ud_call('owner', format(v_upd, '["2f000000-0000-4000-8000-0000000000c1"]', v_next))
    || ' | ' ||
    _ud_call('owner', format(v_upd, '[{"name": {"id": "2f000000-0000-4000-8000-0000000000c1"}, "reason": "too_many"}]', v_next)),
    'ERR 23514 uber_pull_runs_unlinked_check | ERR 23514 uber_pull_runs_unlinked_check | ERR 23514 uber_pull_runs_unlinked_check');
  PERFORM _ud_rec(1612, 'nor a reason outside the job''s list',
    _ud_call('owner', format(v_upd, '[{"name": "Nobody Linked", "reason": "week_imported"}]', v_next)),
    'ERR 23514 uber_pull_runs_unlinked_check');
  PERFORM _ud_rec(1613, 'CONTROL: the same row takes a well-formed value, so the refusals are the CHECK',
    _ud_call('owner', format(v_upd, '[{"name": "Nobody Linked", "reason": "not_linked"}]', v_next)),
    'stored');
END $$;

-- ─── result ────────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad integer := (SELECT count(*) FROM _ud_out WHERE NOT matched);
  v_all integer := (SELECT count(*) FROM _ud_out);
BEGIN
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber daily pull: % of % probes did not match', v_bad, v_all;
  END IF;
  RAISE NOTICE 'uber daily pull: all % probes matched', v_all;
END $$;

ROLLBACK;
