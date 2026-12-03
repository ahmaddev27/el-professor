-- ════════════════════════════════════════════════════════════════════════════
--  Earnings of an earner Reidey cannot place, booked without a driver
--  (20261202100000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  Reidey's newer answer carries an unmatched earner's figures and Uber uuid.
--  Such an earner's earnings are booked under `uber:<uuid>` with Reidey's
--  name: no driver, no link, nothing created. What this file separates:
--
--    §1  the morning writer books an earner under the reported name, and a day
--        whose every unmatched earner was booked is not a gap.
--    §2  a note is a gap unless it is marked booked AND reported as an earner
--        under the same name; a corrected spelling is a change.
--    §3  the old payload (plain ids, unmarked notes) behaves as before.
--    §4  a driver's key still needs a confirmed link; a lookalike of the earner
--        key, a name on a driver's row, a row whose name differs from the
--        reported one, and every disagreement between entries are refused, and
--        nothing is written. A control on the same run then succeeds.
--    §5  an earner is held back (driver_rows_unreported) when Uber rows of a
--        driver Reidey did not report today cover the day. A control reports
--        that driver and the earner is booked.
--    §6  the take-along: a driver carrying the earner's uuid removes that
--        day's earner rows, also when its own figures did not change; never
--        another day's, never without the uuid, never while it is held.
--    §7  the run's two name columns: the recording function and the CHECKs
--        take a true `booked` mark and the new reason, and nothing else.
--    §8  the button (income_import_uber): an earner's row is one day, carries
--        a name and no uuid; the stale guard; the take-along; the gate.
--    §9  nothing in this file created a driver or touched a link.
--
--  Runs inside BEGIN ... ROLLBACK. Ids start with `3e` so a failure names a row.

BEGIN;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _uu_as(p_who text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time and the plan the owner just
  -- warmed would hide it, so the owner's cached plans go first.
  DISCARD PLANS;
  IF p_who = 'anon' THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
  ELSIF p_who = 'service' THEN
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
   scalar or `ERR <sqlstate> <constraint-or-hint>[ <detail>]`. */
CREATE OR REPLACE FUNCTION _uu_call(p_who text, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_detail text; v_state text; v_constraint text;
BEGIN
  IF p_who <> 'owner' THEN PERFORM _uu_as(p_who); END IF;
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

CREATE TEMP TABLE _uu_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _uu_rec(p_n integer, p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN coalesce(p_actual, '<null>') LIKE p_expected
               ELSE coalesce(p_actual, '<null>') = p_expected END;
  INSERT INTO _uu_out VALUES (p_n, p_label, coalesce(p_actual, '<null>'), p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(p_n::text, 3), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(p_n::text, 3), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', coalesce(p_actual, '<null>');
  END IF;
END $$;

/* A row of the morning writer: one day, a driver's key and no name. */
CREATE OR REPLACE FUNCTION _uu_row(p_ext text, p_type text, p_amount text, p_day date,
                                   p_trips int DEFAULT NULL) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_day::text, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', p_trips, 'period_start', p_day::text, 'period_end', p_day::text)
$$;

/* The same row for an earner: its `uber:` key and the name it is stored under. */
CREATE OR REPLACE FUNCTION _uu_erow(p_key text, p_type text, p_amount text, p_day date,
                                    p_name text, p_trips int DEFAULT NULL) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT _uu_row(p_key, p_type, p_amount, p_day, p_trips) || jsonb_build_object('driver_name', p_name)
$$;

/* A row of the button: a period of up to a week. */
CREATE OR REPLACE FUNCTION _uu_brow(p_ext text, p_type text, p_amount text,
                                    p_from text, p_to text, p_extra jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('external_driver_id', p_ext, 'type', p_type, 'amount', p_amount,
                            'date', p_from, 'week', 1, 'description', 'Woche 1 - Uber',
                            'trip_count', NULL, 'period_start', p_from, 'period_end', p_to) || p_extra
$$;

/* An open daily claim written by the owner: the writer reads the claim's day,
   never its morning, so one day can be synced up to seven times here. */
CREATE OR REPLACE FUNCTION _uu_open(p_day date, p_after integer) RETURNS text
LANGUAGE sql AS $$
  INSERT INTO uber_pull_runs (company_id, day_key, pass, occurrence_day)
  VALUES ('c0000000-0000-4000-8000-00000000000a', p_day, 'daily', p_day + p_after) RETURNING id::text
$$;

CREATE OR REPLACE FUNCTION _uu_note(p_run text, p_notes text) RETURNS text
LANGUAGE sql AS $$
  SELECT _uu_call('service', format('SELECT uber_pull_note_unmatched(%L::uuid, %L::jsonb)::text', p_run, p_notes))
$$;

/* The morning writer's answer on one line: `outcome +inserted -deleted
   c<changed> u<unchanged> h<held back>`, `refused <reason>`, or an error. */
CREATE OR REPLACE FUNCTION _uu_sync(p_run text, p_rows jsonb, p_reported jsonb) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE v text; j jsonb;
BEGIN
  v := _uu_call('service', format('SELECT income_uber_day_sync(%L::uuid, %L::jsonb, %L::jsonb)::text',
                                  p_run, p_rows::text, p_reported::text));
  IF v NOT LIKE '{%' THEN RETURN v; END IF;
  j := v::jsonb;
  IF (j->>'ok')::boolean IS NOT TRUE THEN RETURN 'refused ' || coalesce(j->>'reason', '?'); END IF;
  RETURN format('%s +%s -%s c%s u%s h%s', j->>'outcome', j->>'inserted', j->>'deleted',
                j->>'changed_drivers', j->>'unchanged_drivers', j->>'held_back');
END $$;

CREATE OR REPLACE FUNCTION _uu_import(p_rows jsonb, p_replace boolean DEFAULT false) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT format('SELECT income_import_uber(%L::jsonb, %L::boolean)::text', p_rows::text, p_replace::text)
$$;

/* The Uber rows of company A under one key: `<count> <names>` of single-day
   rows on p_day, or of every row when p_day is NULL. */
CREATE OR REPLACE FUNCTION _uu_rows(p_key text, p_day date DEFAULT NULL) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT count(*)::text || coalesce(' ' || string_agg(DISTINCT driver_name, '|'), '')
    FROM income
   WHERE company_id = 'c0000000-0000-4000-8000-00000000000a' AND source = 'uber'
     AND source_driver_key = p_key
     AND (p_day IS NULL OR (source_period_start = p_day AND source_period_end = p_day))
$$;

CREATE TEMP TABLE _uu_before (what text PRIMARY KEY, n bigint NOT NULL);

-- ─── fixtures (as the owner, so RLS does not apply) ─────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
BEGIN
  -- Company A is seeded approved, active and subscribed, which the morning
  -- writer requires; nothing here changes that.

  -- A double space inside: OUR name is written back unchanged, or the probe sees.
  INSERT INTO drivers (id, company_id, name) VALUES
    ('3e000000-0000-4000-8000-000000000001', co_a, 'Lena  Beispiel'),
    ('3e000000-0000-4000-8000-000000000002', co_a, 'Otto Beispiel');
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, driver_id, status, linked_at)
  VALUES (co_a, 'reidey', '5001', '3e000000-0000-4000-8000-000000000001', 'linked', now()),
         (co_a, 'reidey', '5002', '3e000000-0000-4000-8000-000000000002', 'linked', now());
  -- Proposed by the partner and not confirmed by a person: not a link.
  INSERT INTO partner_driver_links (company_id, partner, external_driver_id, status, proposed_name)
  VALUES (co_a, 'reidey', '5009', 'pending', 'Pending Body');

  -- Typed by hand for 5002 in the week of 08.02.2027: §6 holds 5002 there.
  INSERT INTO income (description, amount, type, driver_name, date, week, company_id)
  VALUES ('von Hand', 5, 'umsatz', 'Otto Beispiel', '2027-02-09', 2, co_a);

  INSERT INTO _uu_before VALUES
    ('drivers', (SELECT count(*) FROM drivers)),
    ('links',   (SELECT count(*) FROM partner_driver_links)),
    ('links_state', (SELECT hashtext(string_agg(concat_ws('|', id, status, driver_id, external_driver_id,
                                                          link_method, linked_by, decision_reason), ',' ORDER BY id))
                       FROM partner_driver_links));
END $$;

-- ─── 1. the morning writer books an earner ─────────────────────────────────

DO $$
DECLARE
  d1 constant date := '2027-02-02';
  d4 constant date := '2027-02-10';
  v_run text;
BEGIN
  v_run := _uu_open(d1, 1);
  PERFORM _uu_rec(101, 'the booked earner is noted on the open claim',
    _uu_note(v_run, '[{"name": " Earner One ", "trips": 4, "booked": true}]'), 'true');
  PERFORM _uu_rec(102, 'a driver and an earner are written in one call, and a booked day is no gap',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '80.00', d1, 3),
      _uu_erow('uber:e-1', 'umsatz', '40.00', d1, ' Earner One ', 4),
      _uu_erow('uber:e-1', 'trinkgeld', '2.00', d1, ' Earner One ')),
      '["5001", {"key": "uber:e-1", "name": " Earner One "}]'::jsonb),
    'imported +3 -0 c2 u0 h0');
  PERFORM _uu_rec(103, 'the earner''s rows carry Reidey''s name, trimmed',
    _uu_rows('uber:e-1', d1), '2 Earner One');
  PERFORM _uu_rec(104, 'the driver''s row carries OUR name, double space included',
    _uu_rows('5001', d1), '1 Lena  Beispiel');
  PERFORM _uu_rec(105, 'the run: settled imported, the note kept with its mark',
    (SELECT outcome || ' ' || rows_written || ' ' || driver_count || ' ' || unmatched::text
       FROM uber_pull_runs WHERE id = v_run::uuid),
    'imported 3 2 [{"name": "Earner One", "trips": 4, "booked": true}]');

  -- The same earner on another day, for §6.
  v_run := _uu_open(d4, 1);
  PERFORM _uu_rec(106, 'an earner alone is booked on its day',
    _uu_sync(v_run, jsonb_build_array(_uu_erow('uber:e-1', 'umsatz', '10.00', d4, 'Earner One', 1)),
      '[{"key": "uber:e-1", "name": "Earner One"}]'::jsonb),
    'imported +1 -0 c1 u0 h0');
END $$;

-- ─── 2. booked or a gap ─────────────────────────────────────────────────────

DO $$
DECLARE
  d2 constant date := '2027-02-03';
  v_run text;
BEGIN
  v_run := _uu_open(d2, 1);
  PERFORM _uu_note(v_run, '[{"name": "Earner Two", "trips": 2, "booked": true}]');
  PERFORM _uu_rec(201, 'GAP: a note marked booked but not reported as an earner is a gap',
    _uu_sync(v_run, jsonb_build_array(_uu_row('5001', 'umsatz', '20.00', d2, 1)), '["5001"]'::jsonb),
    'imported_with_gap +1 -0 c1 u0 h0');

  v_run := _uu_open(d2, 2);
  PERFORM _uu_note(v_run, '[{"name": "Earner Two", "trips": 2}]');
  PERFORM _uu_rec(202, 'GAP: an earner reported but noted without the mark is a gap, its rows written',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '20.00', d2, 1),
      _uu_erow('uber:e-2', 'umsatz', '30.00', d2, 'Earner Two', 2)),
      '["5001", {"key": "uber:e-2", "name": "Earner Two"}]'::jsonb),
    'imported_with_gap +1 -0 c1 u1 h0');

  v_run := _uu_open(d2, 3);
  PERFORM _uu_note(v_run, '[{"name": "Earner Two", "trips": 2, "booked": true}]');
  PERFORM _uu_rec(203, 'CONTROL: marked and reported, nothing changed: unchanged, not a gap',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '20.00', d2, 1),
      _uu_erow('uber:e-2', 'umsatz', '30.00', d2, 'Earner Two', 2)),
      '["5001", {"key": "uber:e-2", "name": "Earner Two"}]'::jsonb),
    'unchanged +0 -0 c0 u2 h0');
  PERFORM _uu_rec(204, '...and the run says so',
    (SELECT outcome FROM uber_pull_runs WHERE id = v_run::uuid), 'unchanged');

  v_run := _uu_open(d2, 4);
  PERFORM _uu_note(v_run, '[{"name": "Earner  Two", "trips": 2, "booked": true}]');
  PERFORM _uu_rec(205, 'a corrected spelling is a change: the earner''s rows are rewritten',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '20.00', d2, 1),
      _uu_erow('uber:e-2', 'umsatz', '30.00', d2, 'Earner  Two', 2)),
      '["5001", {"key": "uber:e-2", "name": "Earner  Two"}]'::jsonb),
    'imported +1 -1 c1 u1 h0');
  PERFORM _uu_rec(206, '...under the new spelling only',
    _uu_rows('uber:e-2', d2), '1 Earner  Two');
END $$;

-- ─── 3. the old payload behaves as before ──────────────────────────────────

DO $$
DECLARE
  d3 constant date := '2027-02-04';
  v_run text;
BEGIN
  v_run := _uu_open(d3, 1);
  PERFORM _uu_note(v_run, '[{"name": "Old Shape", "trips": 5}]');
  PERFORM _uu_rec(301, 'plain ids and an unmarked note: the drivers are written and the day is a gap',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '15.00', d3, 2),
      _uu_row('5002', 'umsatz', '25.00', d3, 3)),
      '["5001", "5002"]'::jsonb),
    'imported_with_gap +2 -0 c2 u0 h0');
  PERFORM _uu_rec(302, '...under OUR names',
    _uu_rows('5001', d3) || ' / ' || _uu_rows('5002', d3), '1 Lena  Beispiel / 1 Otto Beispiel');
END $$;

-- ─── 4. refusals, then a control on the same run ───────────────────────────

DO $$
DECLARE
  d3 constant date := '2027-02-04';
  v_run    text;
  v_before text;
  v_key    text;
  v_all    text := '';
  v_drivers constant jsonb := jsonb_build_array(
    _uu_row('5001', 'umsatz', '15.00', '2027-02-04', 2),
    _uu_row('5002', 'umsatz', '25.00', '2027-02-04', 3));
BEGIN
  v_run := _uu_open(d3, 2);
  v_before := (SELECT count(*)::text FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000a');

  PERFORM _uu_rec(401, 'a driver''s key still needs a confirmed link: a pending one is refused',
    _uu_sync(v_run, jsonb_build_array(_uu_row('5009', 'umsatz', '1.00', d3)), '["5009"]'::jsonb),
    'refused driver_not_linked');
  PERFORM _uu_rec(402, 'and so the day stops with an earner beside it',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5009', 'umsatz', '1.00', d3),
      _uu_erow('uber:e-8', 'umsatz', '8.00', d3, 'Earner Eight')),
      '["5009", {"key": "uber:e-8", "name": "Earner Eight"}]'::jsonb),
    'refused driver_not_linked');
  PERFORM _uu_rec(403, 'a driver''s row that carries a name is refused',
    _uu_sync(v_run, jsonb_build_array(_uu_row('5001', 'umsatz', '1.00', d3) || '{"driver_name": "Someone"}'),
      '["5001"]'::jsonb),
    'refused invalid_request');
  PERFORM _uu_rec(404, 'an earner''s row without a name, or under another name, is refused',
    _uu_sync(v_run, jsonb_build_array(_uu_row('uber:e-8', 'umsatz', '8.00', d3)),
      '[{"key": "uber:e-8", "name": "Earner Eight"}]'::jsonb)
    || ' | ' ||
    _uu_sync(v_run, jsonb_build_array(_uu_erow('uber:e-8', 'umsatz', '8.00', d3, 'Earner Nine')),
      '[{"key": "uber:e-8", "name": "Earner Eight"}]'::jsonb),
    'refused invalid_request | refused invalid_request');

  -- The earner key is `uber:` and lower-case letters, digits and hyphens, 1-64
  -- of them. Each lookalike is refused as a reported key and as a row's key.
  FOREACH v_key IN ARRAY ARRAY[
    'Uber:e-8', 'UBER:E-8', 'uber:E-8', 'uber:e 8', 'uber:e/8', 'uber:e_8', 'uber:e.8',
    'uber::e8', 'uber:', 'xuber:e-8', 'uber:e-8' || E'\n', 'uber:' || repeat('a', 65), ' uber:e-8'
  ] LOOP
    v_all := v_all || _uu_sync(v_run, '[]'::jsonb, jsonb_build_array(jsonb_build_object('key', v_key, 'name', 'X')))
             || '/' ||
             _uu_sync(v_run, jsonb_build_array(_uu_erow(v_key, 'umsatz', '8.00', d3, 'X')),
                      jsonb_build_array(jsonb_build_object('key', v_key, 'name', 'X'))) || ';';
  END LOOP;
  PERFORM _uu_rec(405, 'a lookalike of the earner key is refused, reported or as a row''s key',
    v_all, repeat('refused invalid_request/refused invalid_request;', 13));
  PERFORM _uu_rec(406, 'CONTROL: the longest key the rule allows is a key',
    (('uber:' || repeat('a', 64)) ~ '^uber:[a-z0-9-]{1,64}$')::text || ' ' ||
    (('uber:' || repeat('a', 65)) ~ '^uber:[a-z0-9-]{1,64}$')::text, 'true false');

  PERFORM _uu_rec(407, 'entries that disagree are refused: one uuid on two drivers',
    _uu_sync(v_run, v_drivers,
      '[{"key": "5001", "uber_driver_uuid": "u-x"}, {"key": "5002", "uber_driver_uuid": "u-x"}]'::jsonb),
    'refused invalid_request');
  PERFORM _uu_rec(408, '...a driver''s uuid that is also a reported earner',
    _uu_sync(v_run, v_drivers || jsonb_build_array(_uu_erow('uber:e-8', 'umsatz', '8.00', d3, 'Earner Eight')),
      '[{"key": "5001", "uber_driver_uuid": "e-8"}, "5002", {"key": "uber:e-8", "name": "Earner Eight"}]'::jsonb),
    'refused invalid_request');
  PERFORM _uu_rec(409, '...a key reported twice in two ways, an upper-case uuid, an extra member',
    _uu_sync(v_run, v_drivers, '["5001", {"key": "5001", "uber_driver_uuid": "u-1"}, "5002"]'::jsonb)
    || ' | ' ||
    _uu_sync(v_run, v_drivers, '[{"key": "5001", "uber_driver_uuid": "U-1"}, "5002"]'::jsonb)
    || ' | ' ||
    _uu_sync(v_run, v_drivers, '[{"key": "5001", "uber_driver_uuid": "u-1", "name": "x"}, "5002"]'::jsonb)
    || ' | ' ||
    _uu_sync(v_run, v_drivers, '["5001", "5002", {"key": "uber:e-8", "name": "   "}]'::jsonb),
    'refused invalid_request | refused invalid_request | refused invalid_request | refused invalid_request');

  PERFORM _uu_rec(410, 'nothing was written by any refusal, and the run is still open',
    (SELECT count(*)::text FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000a')
    || ' ' || (SELECT (settled_at IS NULL)::text FROM uber_pull_runs WHERE id = v_run::uuid),
    v_before || ' true');

  PERFORM _uu_rec(411, 'CONTROL: the same run takes a well-formed day',
    _uu_sync(v_run, v_drivers || jsonb_build_array(_uu_erow('uber:e-8', 'umsatz', '8.00', d3, 'Earner Eight')),
      '["5001", "5002", {"key": "uber:e-8", "name": "Earner Eight"}]'::jsonb),
    'imported +1 -0 c1 u2 h0');
END $$;

-- ─── 5. an earner beside a driver Reidey did not report ────────────────────

DO $$
DECLARE
  d5 constant date := '2027-02-17';
  v_run text;
BEGIN
  v_run := _uu_open(d5, 1);
  PERFORM _uu_rec(501, 'a driver''s day is written',
    _uu_sync(v_run, jsonb_build_array(_uu_row('5002', 'umsatz', '60.00', d5, 4)), '["5002"]'::jsonb),
    'imported +1 -0 c1 u0 h0');

  v_run := _uu_open(d5, 2);
  PERFORM _uu_note(v_run, '[{"name": "Earner Five", "trips": 4, "booked": true}]');
  PERFORM _uu_rec(502, 'HOLD: an earner on a day an unreported driver''s Uber rows cover is held back',
    _uu_sync(v_run, jsonb_build_array(_uu_erow('uber:e-5', 'umsatz', '60.00', d5, 'Earner Five', 4)),
      '[{"key": "uber:e-5", "name": "Earner Five"}]'::jsonb),
    'unchanged +0 -0 c0 u0 h1');
  PERFORM _uu_rec(503, '...by name and reason, never an id, and no row of it is written',
    (SELECT held_back::text FROM uber_pull_runs WHERE id = v_run::uuid) || ' ' || _uu_rows('uber:e-5'),
    '[{"name": "Earner Five", "reason": "driver_rows_unreported"}] 0');

  v_run := _uu_open(d5, 3);
  PERFORM _uu_rec(504, 'CONTROL: with that driver reported, the earner is booked',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5002', 'umsatz', '60.00', d5, 4),
      _uu_erow('uber:e-5', 'umsatz', '60.00', d5, 'Earner Five', 4)),
      '["5002", {"key": "uber:e-5", "name": "Earner Five"}]'::jsonb),
    'imported +1 -0 c1 u1 h0');
END $$;

-- ─── 6. the take-along ─────────────────────────────────────────────────────

DO $$
DECLARE
  d1 constant date := '2027-02-02';
  d2 constant date := '2027-02-03';
  d4 constant date := '2027-02-10';
  v_run text;
BEGIN
  -- Reidey now places the Uber account of "Earner One" (e-1) on driver 5002.
  v_run := _uu_open(d1, 2);
  PERFORM _uu_rec(601, 'TAKE-ALONG: the driver carrying the uuid replaces the earner''s rows of the day',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '80.00', d1, 3),
      _uu_row('5002', 'umsatz', '40.00', d1, 4),
      _uu_row('5002', 'trinkgeld', '2.00', d1)),
      '["5001", {"key": "5002", "uber_driver_uuid": "e-1"}]'::jsonb),
    'imported +2 -2 c1 u1 h0');
  PERFORM _uu_rec(602, '...that day''s earner rows are gone, another day''s stand, the driver holds the day',
    _uu_rows('uber:e-1', d1) || ' / ' || _uu_rows('uber:e-1', d4) || ' / ' || _uu_rows('5002', d1),
    '0 / 1 Earner One / 2 Otto Beispiel');

  -- An earner row left behind on the same day (written by hand here) goes with
  -- the driver even when the driver's own figures did not change.
  PERFORM _uu_call('owner', $q$INSERT INTO income (description, amount, type, driver_name, date, week, company_id,
                                 source, source_period_start, source_period_end, source_driver_key)
    VALUES ('Woche 1 - Uber', 40, 'umsatz', 'Earner One', '2027-02-02', 1, 'c0000000-0000-4000-8000-00000000000a',
            'uber', '2027-02-02', '2027-02-02', 'uber:e-1') RETURNING 'x'$q$);
  v_run := _uu_open(d1, 3);
  PERFORM _uu_rec(603, 'TAKE-ALONG: an unchanged driver still takes the earner''s rows of its day',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5002', 'umsatz', '40.00', d1, 4),
      _uu_row('5002', 'trinkgeld', '2.00', d1)),
      '[{"key": "5002", "uber_driver_uuid": "e-1"}]'::jsonb),
    'imported +0 -1 c0 u1 h0');
  PERFORM _uu_rec(604, '...and the driver''s rows are the ones left',
    _uu_rows('uber:e-1', d1) || ' / ' || _uu_rows('5002', d1), '0 / 2 Otto Beispiel');

  v_run := _uu_open(d2, 5);
  PERFORM _uu_rec(605, 'CONTROL: a driver reported without a uuid takes nothing along',
    _uu_sync(v_run, jsonb_build_array(
      _uu_row('5001', 'umsatz', '20.00', d2, 1),
      _uu_row('5002', 'umsatz', '30.00', d2, 2)),
      '["5001", "5002"]'::jsonb),
    'imported +1 -0 c1 u1 h0');
  PERFORM _uu_rec(606, '...the earner''s row of that day stands',
    _uu_rows('uber:e-2', d2), '1 Earner  Two');

  v_run := _uu_open(d4, 2);
  PERFORM _uu_rec(607, 'CONTROL: a driver held back (hand-typed week) takes nothing along',
    _uu_sync(v_run, jsonb_build_array(_uu_row('5002', 'umsatz', '10.00', d4, 1)),
      '[{"key": "5002", "uber_driver_uuid": "e-1"}]'::jsonb),
    'unchanged +0 -0 c0 u0 h1');
  PERFORM _uu_rec(608, '...the earner''s row stands, the driver is held by name',
    _uu_rows('uber:e-1', d4) || ' / '
    || (SELECT held_back::text FROM uber_pull_runs WHERE id = v_run::uuid),
    '1 Earner One / [{"name": "Otto Beispiel", "reason": "manual_rows"}]');
END $$;

-- ─── 7. the run's two name columns ─────────────────────────────────────────

DO $$
DECLARE
  v_run text := _uu_open('2027-02-24', 1);
  v_unm text;
  v_hb  text;
  v_note text;
BEGIN
  v_unm := 'UPDATE uber_pull_runs SET unmatched = %L::jsonb WHERE id = %L RETURNING ''stored''';
  v_hb  := 'UPDATE uber_pull_runs SET held_back = %L::jsonb WHERE id = %L RETURNING ''stored''';

  PERFORM _uu_rec(701, 'the recording function refuses a false mark and a mark that is not a boolean',
    _uu_note(v_run, '[{"name": "A", "trips": 1, "booked": false}]') || ' | ' ||
    _uu_note(v_run, '[{"name": "A", "trips": 1, "booked": "true"}]') || ' | ' ||
    _uu_note(v_run, '[{"name": "A", "trips": 1, "booked": null}]'),
    'ERR 22023 (no hint) | ERR 22023 (no hint) | ERR 22023 (no hint)');
  -- Two statements: inside one, the read keeps the statement's snapshot
  -- and never sees the note the call wrote.
  v_note := _uu_note(v_run, '[{"name": "A", "trips": 1, "booked": true, "uber_driver_uuid": "x"}, {"name": "B"}]');
  PERFORM _uu_rec(702, 'it keeps a true mark and drops what it does not know',
    v_note || ' ' || (SELECT unmatched::text FROM uber_pull_runs WHERE id = v_run::uuid),
    'true [{"name": "A", "trips": 1, "booked": true}, {"name": "B", "trips": null}]');

  PERFORM _uu_rec(703, 'the unmatched CHECK refuses a false mark, an id, a missing or mistyped member',
    _uu_call('owner', format(v_unm, '[{"name": "A", "trips": 1, "booked": false}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_unm, '[{"name": "A", "trips": 1, "driver_id": "3e000000-0000-4000-8000-000000000002"}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_unm, '[{"name": "A"}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_unm, '[{"name": "A", "trips": "1"}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_unm, '[{"name": 7, "trips": 1}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_unm, '["3e000000-0000-4000-8000-000000000002"]', v_run)),
    'ERR 23514 uber_pull_runs_unmatched_check | ERR 23514 uber_pull_runs_unmatched_check | '
    'ERR 23514 uber_pull_runs_unmatched_check | ERR 23514 uber_pull_runs_unmatched_check | '
    'ERR 23514 uber_pull_runs_unmatched_check | ERR 23514 uber_pull_runs_unmatched_check');
  PERFORM _uu_rec(704, 'CONTROL: the same row stores a well-formed note, a null trip count and a true mark',
    _uu_call('owner', format(v_unm, '[{"name": "A", "trips": null, "booked": true}, {"name": "B", "trips": 3}]', v_run)),
    'stored');

  PERFORM _uu_rec(705, 'held_back takes the new reason and still refuses one nobody writes',
    _uu_call('owner', format(v_hb, '[{"name": "A", "reason": "driver_rows_unreported"}]', v_run)) || ' | ' ||
    _uu_call('owner', format(v_hb, '[{"name": "A", "reason": "booked"}]', v_run)),
    'stored | ERR 23514 uber_pull_runs_held_back_check');
END $$;

-- ─── 8. the button ──────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a  constant text := 'a0000000-0000-4000-8000-000000000001';
  viewer_a constant text := 'a0000000-0000-4000-8000-000000000003';
  v_before text;
BEGIN
  PERFORM _uu_rec(801, 'an earner''s single day is written under its name',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-1', 'umsatz', '12.00', '2027-03-02', '2027-03-02', '{"driver_name": " Hand Earner "}')))),
    '{"ok": true, "drivers": 1, "inserted": 1}');
  PERFORM _uu_rec(802, '...as Reidey spelt it, trimmed',
    _uu_rows('uber:m-1'), '1 Hand Earner');

  v_before := (SELECT count(*)::text FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000a');
  PERFORM _uu_rec(803, 'refused: an earner''s week, an earner with a uuid, a driver with a name, a lookalike key',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-1', 'umsatz', '12.00', '2027-03-01', '2027-03-07', '{"driver_name": "Hand Earner"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-1', 'umsatz', '12.00', '2027-03-03', '2027-03-03',
               '{"driver_name": "Hand Earner", "uber_driver_uuid": "m-1"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '12.00', '2027-03-01', '2027-03-07', '{"driver_name": "Someone"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('Uber:m-1', 'umsatz', '12.00', '2027-03-03', '2027-03-03', '{"driver_name": "Hand Earner"}')))),
    'ERR 22023 invalid_request | ERR 22023 invalid_request | ERR 22023 invalid_request | ERR 22023 invalid_request');
  PERFORM _uu_rec(804, 'refused: two names on one earner, one uuid on two drivers, a driver''s uuid as an earner, an upper-case uuid',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-5', 'umsatz', '5.00', '2027-03-03', '2027-03-03', '{"driver_name": "Name A"}'),
      _uu_brow('uber:m-5', 'trinkgeld', '1.00', '2027-03-03', '2027-03-03', '{"driver_name": "Name B"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '5.00', '2027-03-01', '2027-03-07', '{"uber_driver_uuid": "u-dup"}'),
      _uu_brow('5002', 'umsatz', '5.00', '2027-03-01', '2027-03-07', '{"uber_driver_uuid": "u-dup"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '5.00', '2027-03-01', '2027-03-07', '{"uber_driver_uuid": "m-7"}'),
      _uu_brow('uber:m-7', 'umsatz', '5.00', '2027-03-03', '2027-03-03', '{"driver_name": "Earner Seven"}')))) || ' | ' ||
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '5.00', '2027-03-01', '2027-03-07', '{"uber_driver_uuid": "M-7"}')))),
    'ERR 22023 invalid_request | ERR 22023 invalid_request | ERR 22023 invalid_request | ERR 22023 invalid_request');
  PERFORM _uu_rec(805, 'a driver''s key still needs a confirmed link, and the earner beside it is not written',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5009', 'umsatz', '5.00', '2027-03-01', '2027-03-07'),
      _uu_brow('uber:m-9', 'umsatz', '5.00', '2027-03-03', '2027-03-03', '{"driver_name": "Earner Nine"}')))),
    'ERR 22023 driver_not_linked 5009');
  PERFORM _uu_rec(806, 'a viewer may not import an earner either',
    _uu_call(viewer_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-9', 'umsatz', '5.00', '2027-03-03', '2027-03-03', '{"driver_name": "Earner Nine"}')))),
    'ERR 42501 not_authorized');
  PERFORM _uu_rec(807, 'nothing was written by any refusal',
    (SELECT count(*)::text FROM income WHERE company_id = 'c0000000-0000-4000-8000-00000000000a'), v_before);

  -- The stale guard.
  PERFORM _uu_call(admin_a, _uu_import(jsonb_build_array(
    _uu_brow('5001', 'umsatz', '70.00', '2027-03-08', '2027-03-14'))));
  PERFORM _uu_rec(808, 'STALE: an earner''s day under a driver''s week the payload does not cover is refused',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-2', 'umsatz', '9.00', '2027-03-10', '2027-03-10', '{"driver_name": "Earner Two"}')))),
    'ERR 22023 unmatched_day_has_driver_rows');
  PERFORM _uu_rec(809, 'CONTROL: the same earner beside that driver''s week, replaced, is written',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '70.00', '2027-03-08', '2027-03-14'),
      _uu_brow('uber:m-2', 'umsatz', '9.00', '2027-03-10', '2027-03-10', '{"driver_name": "Earner Two"}')), true)),
    '{"ok": true, "deleted": 1, "drivers": 2, "inserted": 2}');

  -- The take-along.
  PERFORM _uu_rec(810, 'an earner''s two single days are written',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('uber:m-3', 'umsatz', '11.00', '2027-03-16', '2027-03-16', '{"driver_name": "Earner Three"}'),
      _uu_brow('uber:m-3', 'umsatz', '13.00', '2027-03-22', '2027-03-22', '{"driver_name": "Earner Three"}')))),
    '{"ok": true, "drivers": 1, "inserted": 2}');
  PERFORM _uu_rec(811, 'TAKE-ALONG: a driver''s week carrying the uuid removes the earner''s day inside it',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5002', 'umsatz', '50.00', '2027-03-15', '2027-03-21', '{"uber_driver_uuid": "m-3"}')))),
    '{"ok": true, "deleted": 1, "drivers": 1, "inserted": 1}');
  PERFORM _uu_rec(812, '...and leaves the day outside it',
    _uu_rows('uber:m-3', '2027-03-16') || ' / ' || _uu_rows('uber:m-3', '2027-03-22'),
    '0 / 1 Earner Three');
  PERFORM _uu_call(admin_a, _uu_import(jsonb_build_array(
    _uu_brow('uber:m-4', 'umsatz', '7.00', '2027-03-23', '2027-03-23', '{"driver_name": "Earner Four"}'))));
  PERFORM _uu_rec(813, 'CONTROL: a driver''s week without a uuid takes nothing along',
    _uu_call(admin_a, _uu_import(jsonb_build_array(
      _uu_brow('5001', 'umsatz', '60.00', '2027-03-22', '2027-03-28')))),
    '{"ok": true, "drivers": 1, "inserted": 1}');
  PERFORM _uu_rec(814, '...the earners'' days inside it stand',
    _uu_rows('uber:m-4') || ' / ' || _uu_rows('uber:m-3', '2027-03-22'), '1 Earner Four / 1 Earner Three');
END $$;

-- ─── 9. nothing was created, nothing was linked ────────────────────────────

DO $$
BEGIN
  PERFORM _uu_rec(901, 'no driver was created',
    (SELECT count(*)::text FROM drivers), (SELECT n::text FROM _uu_before WHERE what = 'drivers'));
  PERFORM _uu_rec(902, 'no link was created, changed or removed',
    (SELECT count(*)::text FROM partner_driver_links) || ' ' ||
    (SELECT hashtext(string_agg(concat_ws('|', id, status, driver_id, external_driver_id,
                                          link_method, linked_by, decision_reason), ',' ORDER BY id))::text
       FROM partner_driver_links),
    (SELECT n::text FROM _uu_before WHERE what = 'links') || ' ' ||
    (SELECT n::text FROM _uu_before WHERE what = 'links_state'));
  PERFORM _uu_rec(903, 'no driver carries an earner''s name, and no link names an earner key',
    (SELECT count(*)::text FROM drivers d
      WHERE EXISTS (SELECT 1 FROM income i WHERE i.source_driver_key LIKE 'uber:%' AND i.driver_name = d.name))
    || ' ' ||
    (SELECT count(*)::text FROM partner_driver_links WHERE external_driver_id LIKE 'uber:%'),
    '0 0');
  PERFORM _uu_rec(904, 'every earner row is the company''s, single-day, and keyed by the rule',
    (SELECT count(*)::text FROM income
      WHERE source_driver_key LIKE 'uber:%'
        AND NOT (company_id = 'c0000000-0000-4000-8000-00000000000a'
                 AND source = 'uber'
                 AND source_period_start = source_period_end
                 AND source_driver_key ~ '^uber:[a-z0-9-]{1,64}$')),
    '0');
END $$;

-- ─── the verdict ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad int;
  v_all int;
BEGIN
  SELECT count(*) FILTER (WHERE NOT matched), count(*) INTO v_bad, v_all FROM _uu_out;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'uber unmatched income: % of % probe(s) did not match — read the XX lines above', v_bad, v_all;
  END IF;
  RAISE NOTICE '── uber unmatched income: all % probes matched ──', v_all;
END $$;

ROLLBACK;
