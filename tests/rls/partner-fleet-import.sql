-- ════════════════════════════════════════════════════════════════════════════
--  Fleet import: partner_drivers_import, partner_vehicles_import,
--  partner_vehicle_roster_apply and partner_vehicle_links (20261015100000)
-- ════════════════════════════════════════════════════════════════════════════
--
--  The owner's rule, 14.10.2026: a new company pulls its data in and the
--  administrator edits it afterwards. The one care: `drivers.name` is text with
--  no foreign key, and money joins on it, so an import must never create a
--  second row for a person who exists and never write an existing name.
--
--    §1  who may call: viewer, editor, a suspended administrator, anon, a
--        platform account with no context - all refused BEFORE anything is
--        created, each with the reason that gate raises (not_authorized, and
--        for anon a privilege error, which has no hint).
--    §2  drivers, the happy path: an existing driver is LINKED and not
--        duplicated (probe 12 reads the count of that name), its name is
--        byte-identical afterwards (13), created ones carry the partner's name
--        trimmed, a clean e-mail and an E.164 phone (15), a refused e-mail and
--        phone become NULL and do not fail the row (16), a departed driver is
--        created inactive (17), nothing the owner ruled out arrives (18), a
--        rejected link and another company's link are untouched (19, 20).
--    §3  the fallback name and a name already taken are reported, not created
--        twice (21, 22), and a second run creates nothing (23).
--    §4  the driver limit: what fits is created, the rest reported, and the
--        limit itself is not raised (24-26).
--    §5  vehicles: the apply function is idempotent (27), a plate we already
--        have is linked (29), a missing plate and a plate held by ANOTHER
--        company are reported and the other company is not named (31-33), the
--        car limit is honoured and not raised (35, 36).
--    §5b the vehicle type from the partner's make and model (20261223100000):
--        stored, joined, capped, non-string ignored, NULL keeps the stored value,
--        the roster apply writes no car (20261224100000), the import fills
--        NULL only, never overwrites and counts what it typed, whitespace is
--        trimmed, the shape of the functions (45-58).
--    §6  who may call, again, and the table: a platform account inside a
--        support or a view session is refused with its own reason (37-40);
--        partner_vehicle_links has no client write (41), the grants (42).
--
--  Every refusal is read as `ERR <sqlstate> <hint>`. Runs inside BEGIN ...
--  ROLLBACK. Platform contexts are opened LAST: afterwards the transaction-local
--  write flag is still set and a plain owner INSERT would be refused.
--  Ids start with `2f` so a failure names a row.

BEGIN;

ALTER TABLE auth.users
  ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS banned_until       timestamptz,
  ADD COLUMN IF NOT EXISTS deleted_at         timestamptz,
  ADD COLUMN IF NOT EXISTS created_at         timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS auth.sessions (
  id         uuid PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz DEFAULT now(),
  not_after  timestamptz
);

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _fi_as(p_user uuid, p_session uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  -- A privilege error is raised at parse time; the plan the owner warmed would
  -- hide it from every principal after.
  DISCARD PLANS;
  IF p_user IS NULL THEN
    PERFORM set_config('request.jwt.claim.role', 'anon', true);
    EXECUTE 'SET LOCAL ROLE anon';
    RETURN;
  END IF;
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  IF p_session IS NOT NULL THEN
    PERFORM set_config('request.jwt.claim.session_id', p_session::text, true);
  END IF;
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

CREATE OR REPLACE FUNCTION _fi_call(p_user uuid, p_sql text, p_session uuid DEFAULT NULL,
                                    p_owner boolean DEFAULT false) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out text; v_hint text; v_state text;
BEGIN
  IF NOT p_owner THEN PERFORM _fi_as(p_user, p_session); END IF;
  EXECUTE p_sql INTO v_out;
  RESET ROLE;
  RETURN coalesce(v_out, 'null');
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT, v_state = RETURNED_SQLSTATE;
  RESET ROLE;
  RETURN 'ERR ' || v_state || ' ' || coalesce(nullif(v_hint, ''), '(no hint)');
END $$;

CREATE TEMP TABLE _fi_out (
  n integer PRIMARY KEY, label text NOT NULL,
  actual text NOT NULL, expected text NOT NULL, matched boolean NOT NULL
);

CREATE OR REPLACE FUNCTION _fi_rec(p_n integer, p_label text, p_actual text, p_expected text,
                                   p_like boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_ok boolean;
BEGIN
  v_ok := CASE WHEN p_like THEN p_actual LIKE p_expected ELSE p_actual = p_expected END;
  INSERT INTO _fi_out VALUES (p_n, p_label, p_actual, p_expected, v_ok);
  IF v_ok THEN
    RAISE NOTICE 'ok  %  %', lpad(p_n::text, 2), p_label;
  ELSE
    RAISE WARNING 'XX  %  %', lpad(p_n::text, 2), p_label;
    RAISE WARNING '        expected: %', p_expected;
    RAISE WARNING '        actual:   %', p_actual;
  END IF;
END $$;

/* created/linked/skipped of one driver import, as a string. */
CREATE OR REPLACE FUNCTION _fi_drivers() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT $q$SELECT (x->>'created') || '/' || (x->>'linked') || '/' || (x->>'skipped_count')
              FROM (SELECT partner_drivers_import() AS x) s$q$
$$;

/* the skipped reasons of one driver import, in link-id order. */
CREATE OR REPLACE FUNCTION _fi_driver_reasons() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT $q$SELECT coalesce(string_agg(e->>'reason', ',' ORDER BY e->>'link_id'), 'none')
              FROM jsonb_array_elements(partner_drivers_import()->'skipped') e$q$
$$;

CREATE OR REPLACE FUNCTION _fi_vehicles() RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT $q$SELECT (x->>'created') || '/' || (x->>'linked') || '/' || (x->>'skipped_count')
              FROM (SELECT partner_vehicles_import() AS x) s$q$
$$;

-- ─── fixtures (as the owner, so RLS does not apply) ─────────────────────────

DO $$
DECLARE
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  -- Exists already, with a double space inside the name: a function that
  -- re-spelled it, trimmed it or wrote the partner's text over it reads
  -- differently afterwards.
  -- The subscription default is three cars, so six drivers: more than the seed
  -- plus this file's fixtures leave room for. Section 4 sets its own.
  UPDATE companies SET subscription_car_limit = 1000 WHERE id = co_a;

  INSERT INTO drivers (id, company_id, name)
  VALUES ('2f000000-0000-4000-8000-0000000000d1', co_a, 'Anna  Existing'),
         ('2f000000-0000-4000-8000-0000000000d2', co_b, 'Carla Neu');

  -- The partner's list as it would arrive, in link-id order. Ids are fixed so
  -- the order the import walks is the order read here.
  INSERT INTO partner_driver_links
    (id, company_id, partner, external_driver_id, proposed_name, proposed_email, proposed_phone, partner_removed_at, status)
  VALUES
    ('2f000000-0000-4000-8000-000000001001', co_a, 'reidey', '1001', 'ANNA  EXISTING ', NULL, NULL, NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001002', co_a, 'reidey', '1002', ' Bernd Neu', 'bernd@example.com', '0176 1234567', NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001003', co_a, 'reidey', '1003', 'Carla Neu', 'not-an-email', 'abc', NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001004', co_a, 'reidey', '1004', 'Unbekannter Fahrer', NULL, NULL, NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001005', co_a, 'reidey', '1005', 'Unbekannter Fahrer', NULL, NULL, NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001006', co_a, 'reidey', '1006', 'Dora Weg', NULL, NULL, now(), 'pending'),
    ('2f000000-0000-4000-8000-000000001007', co_a, 'reidey', '1007', NULL, NULL, NULL, NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000001008', co_a, 'reidey', '1008', 'bernd neu', NULL, NULL, NULL, 'pending'),
    ('2f000000-0000-4000-8000-000000002001', co_b, 'reidey', '2001', 'Zed Other', NULL, NULL, NULL, 'pending');
  -- A person rejected this link: not ours. Nobody creates it.
  INSERT INTO partner_driver_links
    (id, company_id, partner, external_driver_id, proposed_name, status)
  VALUES ('2f000000-0000-4000-8000-000000001009', co_a, 'reidey', '1009', 'Rita Rejected', 'rejected');

  -- An administrator whose account is suspended: the state gate.
  INSERT INTO auth.users (id, email, email_confirmed_at)
  VALUES ('2f000000-0000-4000-8000-0000000000e3', 'fi-suspended@test.invalid', now());
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
  VALUES ('2f000000-0000-4000-8000-0000000000e3', 'fi-suspended@test.invalid', 'FI Suspended', 'admin',
          (SELECT id FROM roles WHERE name = 'admin' AND company_id IS NULL LIMIT 1), co_a, 'suspended');

  -- Cars: ours, and another company's plate.
  INSERT INTO cars (id, company_id, kennzeichen, created_by)
  VALUES ('2f000000-0000-4000-8000-0000000000c1', co_a, 'M-AB 123', admin_a),
         ('2f000000-0000-4000-8000-0000000000c2', co_b, 'B-CD 456', 'b0000000-0000-4000-8000-000000000001');

  -- A platform account with a session, for the context probes (section 6).
  INSERT INTO auth.users (id, email, email_confirmed_at)
  VALUES ('2f000000-0000-4000-8000-0000000000e1', 'fi-staff@test.invalid', now());
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
  VALUES ('2f000000-0000-4000-8000-0000000000e1', 'fi-staff@test.invalid', 'FI Staff', 'viewer',
          (SELECT id FROM roles WHERE name = 'viewer' AND company_id IS NULL LIMIT 1), NULL, 'active');
  INSERT INTO app_private.platform_staff (user_id, role, note)
  VALUES ('2f000000-0000-4000-8000-0000000000e1', 'owner', 'fi');
  INSERT INTO auth.sessions (id, user_id)
  VALUES ('2f000000-0000-4000-8000-0000000000e2', '2f000000-0000-4000-8000-0000000000e1');
END $$;

-- ─── 1. who may call it, refused before anything is created ─────────────────

DO $$
DECLARE
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  editor_a constant uuid := 'a0000000-0000-4000-8000-000000000002';
  susp_a   constant uuid := '2f000000-0000-4000-8000-0000000000e3';
  nocomp   constant uuid := '50000000-0000-4000-8000-000000000001';
  v_drivers integer := (SELECT count(*) FROM drivers);
BEGIN
  PERFORM _fi_rec(1, 'a viewer is refused by the administrator gate',
    _fi_call(viewer_a, _fi_drivers()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(2, 'so is an editor: bulk-creating drivers is an administrator''s act',
    _fi_call(editor_a, _fi_drivers()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(3, 'a suspended account refuses before the role is asked (company state)',
    _fi_call(susp_a, _fi_drivers()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(4, 'anon cannot execute it',
    _fi_call(NULL, _fi_drivers()), 'ERR 42501 (no hint)');
  PERFORM _fi_rec(5, 'a platform account with no context has no company: refused',
    _fi_call(nocomp, _fi_drivers()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(6, 'the vehicle import refuses a viewer the same way',
    _fi_call(viewer_a, _fi_vehicles()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(7, 'and an editor',
    _fi_call(editor_a, _fi_vehicles()), 'ERR 42501 not_authorized');
  PERFORM _fi_rec(8, 'and anon',
    _fi_call(NULL, _fi_vehicles()), 'ERR 42501 (no hint)');
  PERFORM _fi_rec(9, 'none of that created a driver',
    (SELECT count(*)::text FROM drivers), v_drivers::text);
  PERFORM _fi_rec(10, 'the grants: authenticated yes, anon no, PUBLIC no',
    (has_function_privilege('authenticated', 'public.partner_drivers_import(text)', 'EXECUTE')::text || '/' ||
     has_function_privilege('anon', 'public.partner_drivers_import(text)', 'EXECUTE')::text || '/' ||
     EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
              WHERE p.oid = 'public.partner_drivers_import(text)'::regprocedure AND a.grantee = 0)::text),
    'true/false/false');
  PERFORM _fi_rec(11, 'the vehicle apply is the service role''s alone',
    (has_function_privilege('service_role', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')::text || '/' ||
     has_function_privilege('authenticated', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')::text || '/' ||
     has_function_privilege('anon', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')::text),
    'true/false/false');
END $$;

-- ─── 2. drivers: link the known, create the rest ────────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_b_before integer := (SELECT count(*) FROM drivers WHERE company_id = co_b);
BEGIN
  -- 1001 links (Anna), 1002 Bernd, 1003 Carla and 1006 Dora (departed) are
  -- created; 1004, 1005 and 1007 have no usable name (the fallback name is one
  -- since 20261127120000, and no longer creates a driver called Unbekannter
  -- Fahrer) and 1008 is Bernd again. 1009 was rejected by a person and is not
  -- looked at. MOVED by 20261127120000, from '4/1/3' to '3/1/4'.
  PERFORM _fi_rec(12, 'one linked, three created, four reported - and the existing name is not created again',
    _fi_call(admin_a, _fi_drivers()) || ' / ' ||
    (SELECT count(*)::text FROM drivers WHERE company_id = co_a AND lower(btrim(name)) = 'anna  existing'),
    '3/1/4 / 1');

  PERFORM _fi_rec(13, 'the existing driver''s name is byte-identical: the partner never writes it',
    (SELECT name FROM drivers WHERE id = '2f000000-0000-4000-8000-0000000000d1'), 'Anna  Existing');
  PERFORM _fi_rec(14, '...and her link names her',
    (SELECT status || ' ' || (driver_id = '2f000000-0000-4000-8000-0000000000d1')::text
       FROM partner_driver_links WHERE id = '2f000000-0000-4000-8000-000000001001'),
    'linked true');

  PERFORM _fi_rec(15, 'a created driver: the partner''s name trimmed, a clean e-mail, the phone as E.164',
    (SELECT name || ' | ' || email || ' | ' || phone FROM drivers WHERE company_id = co_a AND name = 'Bernd Neu'),
    'Bernd Neu | bernd@example.com | +491761234567');
  PERFORM _fi_rec(16, 'an e-mail the CHECK would refuse and a phone nobody can dial become NULL, the row stands',
    (SELECT coalesce(email, 'null') || ' | ' || coalesce(phone, 'null') FROM drivers WHERE company_id = co_a AND name = 'Carla Neu'),
    'null | null');
  PERFORM _fi_rec(17, 'a driver the partner reports as departed is created inactive, not dropped',
    (SELECT status FROM drivers WHERE company_id = co_a AND name = 'Dora Weg'), 'inactive');
  -- Since 20261126100000 an ACTIVE created driver is numbered by the drivers
  -- trigger (nothing in the import names the column); an inactive one is not.
  -- tests/rls/driver-defaults.sql pins the number itself, so only pay and
  -- employment are read here, and the departed driver's absence of a number.
  PERFORM _fi_rec(18, 'nothing about pay or employment arrives: the created drivers carry the columns'' own defaults',
    (SELECT string_agg(DISTINCT employment_type || ' ' || salary_ratio::text, ',')
       FROM drivers WHERE company_id = co_a AND name IN ('Bernd Neu', 'Carla Neu', 'Dora Weg', 'Unbekannter Fahrer')),
    'employee 0.5000');
  PERFORM _fi_rec(181, 'the departed driver created inactive takes no staff number',
    (SELECT coalesce(personalnummer, 'null') FROM drivers WHERE company_id = co_a AND name = 'Dora Weg'),
    'null');

  PERFORM _fi_rec(19, 'a link a person rejected creates nothing',
    (SELECT count(*)::text FROM drivers WHERE name = 'Rita Rejected'), '0');
  PERFORM _fi_rec(20, 'another company''s pending link and driver are untouched',
    (SELECT status FROM partner_driver_links WHERE id = '2f000000-0000-4000-8000-000000002001') || ' ' ||
    (SELECT count(*)::text FROM drivers WHERE company_id = co_b)::text || ' ' ||
    (SELECT count(*)::text FROM drivers WHERE name = 'Zed Other')::text,
    'pending ' || v_b_before || ' 0');
END $$;

-- ─── 3. the fallback name, a taken name, and a second run ───────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
BEGIN
  -- MOVED by 20261127120000, from '1' to '0': the partner's fallback name is
  -- name_missing even when nobody of that name exists, so no driver called
  -- Unbekannter Fahrer is created.
  PERFORM _fi_rec(21, 'the partner''s fallback name creates no driver',
    (SELECT count(*)::text FROM drivers WHERE company_id = co_a AND name = 'Unbekannter Fahrer'), '0');
  -- 1004, 1005 and 1007: no usable name. 1008: Bernd again, whose name is taken by 1002.
  PERFORM _fi_rec(22, 'the rest are reported with their own reasons, not created',
    _fi_call(admin_a, _fi_driver_reasons()), 'name_missing,name_missing,name_missing,name_taken');
  PERFORM _fi_rec(23, 'a second run creates nothing new',
    _fi_call(admin_a, _fi_drivers()), '0/0/4');
END $$;

-- ─── 4. the driver limit: what fits is created, the limit is not raised ────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_active integer;
  v_limit integer;
  v_per_car integer;
BEGIN
  SELECT count(*) INTO v_active FROM drivers WHERE company_id = co_a AND status IS DISTINCT FROM 'inactive';

  -- The limit is subscription_car_limit x drivers_per_car_limit, and
  -- drivers_per_car_limit DEFAULTS TO 4, not 2 (20260607123609). The first
  -- version of this block assumed 2, so the limit it set was twice the one it
  -- meant and all three drivers fitted -- the probe reported a product defect
  -- that was its own arithmetic. Read the company's own factor and pad up to a
  -- multiple of it, so exactly one slot is left whatever the column says.
  -- It lives on company_settings, not companies, and enforce_driver_limit
  -- falls back to 4 when that row is absent -- so read it the way the
  -- trigger does rather than from the table the car limit sits on.
  SELECT COALESCE((SELECT drivers_per_car_limit FROM company_settings WHERE company_id = co_a), 4)
    INTO v_per_car;
  WHILE (v_active + 1) % v_per_car <> 0 LOOP
    INSERT INTO drivers (company_id, name) VALUES (co_a, 'Filler Driver ' || v_active);
    v_active := v_active + 1;
  END LOOP;
  v_limit := v_active + 1;
  UPDATE companies SET subscription_car_limit = v_limit / v_per_car WHERE id = co_a;

  INSERT INTO partner_driver_links (id, company_id, partner, external_driver_id, proposed_name, partner_removed_at)
  VALUES ('2f000000-0000-4000-8000-000000003001', co_a, 'reidey', '3001', 'Lena Limit', NULL),
         ('2f000000-0000-4000-8000-000000003002', co_a, 'reidey', '3002', 'Lars Limit', NULL),
         ('2f000000-0000-4000-8000-000000003003', co_a, 'reidey', '3003', 'Gone Limit', now());

  /*
    MOVED by 20261026110000, from '2/1' to '3/0', and the fixture above is kept
    exactly as it was so that the move is the only difference.

    `partner_drivers_import` does not call `enforce_driver_limit` — it CATCHES
    it, by the German text of its message:

        EXCEPTION WHEN SQLSTATE 'P0001' THEN
          IF SQLERRM LIKE 'Fahrerlimit%' THEN v_reason := 'limit_reached';

    So the partner fleet import was a consumer of both dropped triggers that no
    catalogue sweep could find, because the dependency is on a sentence and not
    on a name. (Both the brief for that migration and
    Docs/design/plan-system.md §8 say nothing else reads the triggers. This
    probe is why that is wrong, and it is the only reason it was caught.)

    With the trigger gone the handler's limit branch is unreachable: nothing
    else in the database raises P0001 with a message starting 'Fahrerlimit', so
    `limit_reached` can no longer be produced for a driver. Every link is
    created instead, which is the owner's rule — a company at its allowance
    adds the driver, and the invoice follows the fleet.

    Three links, so three created: Lena and Lars active, and 'Gone Limit'
    inactive because the partner removed it.
  */
  PERFORM _fi_rec(24, 'no driver cap: all three links are created, none is reported as limit_reached',
    _fi_call(admin_a, $q$SELECT (x->>'created') || '/' ||
        (SELECT count(*) FROM jsonb_array_elements(x->'skipped') e WHERE e->>'reason' = 'limit_reached')
        FROM (SELECT partner_drivers_import() AS x) s$q$),
    '3/0');
  -- Unchanged, and it means MORE than it did: nothing writes
  -- `companies.subscription_car_limit` automatically, which is the rule
  -- 20261026110000 depends on now that the column prices nothing and caps
  -- nothing. An import that raised it would be billing a customer with nobody
  -- confirming.
  PERFORM _fi_rec(25, 'the company''s stored allowance was not raised',
    (SELECT subscription_car_limit::text FROM companies WHERE id = co_a), (v_limit / v_per_car)::text);
  -- MOVED with 24, from '0' to '1', for the same reason: the driver that did
  -- not fit now goes in.
  PERFORM _fi_rec(26, 'and the one that used not to fit is created',
    (SELECT count(*)::text FROM drivers WHERE name = 'Lars Limit'), '1');
END $$;

-- ─── 5. vehicles ────────────────────────────────────────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_page jsonb := jsonb_build_array(
    jsonb_build_object('id', 4001, 'license_plate', 'm ab123'),
    jsonb_build_object('id', 4002, 'license_plate', 'k-xy  789'),
    jsonb_build_object('id', 4003, 'license_plate', NULL),
    jsonb_build_object('id', 4004, 'license_plate', 'b-cd 456'),
    jsonb_build_object('id', 4005, 'license_plate', 'M-AB-123'),
    jsonb_build_object('license_plate', 'X-NO 1'));
  v_out text;
  v_limit_before integer;
BEGIN
  PERFORM _fi_rec(27, 'the apply stores five proposals, skips the one with no id, and is idempotent',
    (partner_vehicle_roster_apply(co_a, 'reidey', v_page)::text) || ' / ' ||
    (partner_vehicle_roster_apply(co_a, 'reidey', v_page)::text),
    '{"ok": true, "new": 5, "seen": 5} / {"ok": true, "new": 0, "seen": 5}');
  -- Ids carry the order the import walks.
  UPDATE partner_vehicle_links SET id = ('2f000000-0000-4000-8000-00000000' || lpad(external_vehicle_id, 4, '0'))::uuid
   WHERE company_id = co_a;
  PERFORM _fi_rec(28, 'a client cannot call the apply',
    _fi_call(admin_a, format($q$SELECT partner_vehicle_roster_apply(%L, 'reidey', '[]'::jsonb)::text$q$, co_a)),
    'ERR 42501 (no hint)');

  UPDATE companies SET subscription_car_limit = 1000 WHERE id = co_a;
  v_out := _fi_call(admin_a, $q$SELECT partner_vehicles_import()::text$q$);

  PERFORM _fi_rec(29, 'a plate we already have is linked, one is created, three are reported',
    (v_out::jsonb ->> 'created') || '/' || (v_out::jsonb ->> 'linked') || '/' || (v_out::jsonb ->> 'skipped_count'),
    '1/1/3');
  PERFORM _fi_rec(30, 'the existing car is the one linked, and its plate is untouched',
    (SELECT l.status || ' ' || c.kennzeichen FROM partner_vehicle_links l JOIN cars c ON c.id = l.car_id
      WHERE l.external_vehicle_id = '4001'),
    'linked M-AB 123');
  PERFORM _fi_rec(31, 'the created car is stored upper-case with the spacing collapsed',
    (SELECT kennzeichen FROM cars WHERE company_id = co_a AND id <> '2f000000-0000-4000-8000-0000000000c1'),
    'K-XY 789');
  PERFORM _fi_rec(32, 'no plate, a plate held by another company and a second spelling of a linked plate are each reported',
    (SELECT string_agg(e->>'reason', ',' ORDER BY e->>'link_id') FROM jsonb_array_elements(v_out::jsonb -> 'skipped') e),
    'plate_missing,plate_unavailable,plate_duplicate');
  PERFORM _fi_rec(33, 'the answer never names the other company, and its car is untouched',
    (v_out LIKE '%' || co_b::text || '%')::text || ' ' ||
    (SELECT count(*)::text FROM cars WHERE company_id = co_b AND kennzeichen = 'B-CD 456'),
    'false 1');
  PERFORM _fi_rec(34, 'no car was created for the plate that is not ours',
    (SELECT count(*)::text FROM cars WHERE company_id = co_a), '2');

  -- The limit: the company is exactly full, a new plate does not fit.
  INSERT INTO partner_vehicle_links (id, company_id, partner, external_vehicle_id, proposed_plate)
  VALUES ('2f000000-0000-4000-8000-000000004006', co_a, 'reidey', '4006', 'Z-LI 1');
  UPDATE companies SET subscription_car_limit = (SELECT count(*) FROM cars WHERE company_id = co_a) WHERE id = co_a;
  SELECT subscription_car_limit INTO v_limit_before FROM companies WHERE id = co_a;
  v_out := _fi_call(admin_a, $q$SELECT partner_vehicles_import()::text$q$);
  /*
    MOVED by 20261026110000, from '0 2' to '1 0', and the move has TWO causes,
    which is why the old comment is kept above the new one rather than replaced.

    It used to read: "Two, not one: the limit trigger is a BEFORE trigger, so it
    speaks before the unique index does. A plate held by another company reads
    as limit_reached once the company is full, which is true and not a leak."

    That was exactly right, and it is what makes this probe the interesting one.
    `trg_enforce_car_limit` fired BEFORE INSERT, ahead of `cars_kennzeichen_key`,
    so it masked the unique violation and BOTH candidate plates came back as
    `limit_reached`. With the trigger dropped:

      - 'Z-LI 1' is created, because there is no cap any more     -> created 1
      - the plate another company already holds reaches the unique
        index, which is now the first thing to speak, and comes
        back as `plate_unavailable`                               -> not a limit

    So `limit_reached` falls to 0 for cars as well, and the ordering the old
    comment described is the reason one of the two outcomes changed CLASS rather
    than merely changing count. `plate_unavailable` is the better answer of the
    two: it is what is actually wrong with that row.
  */
  -- One probe and not two, because `_fi_rec` numbers are integers: the three
  -- figures are read in one string so that a release which turned the unique
  -- violation back into a limit — or into nothing at all — fails here whichever
  -- way it went. created / limit_reached / plate_unavailable.
  PERFORM _fi_rec(35, 'no car cap: the new plate is created, and the one another company holds is plate_unavailable, not limit_reached',
    (v_out::jsonb ->> 'created') || ' ' ||
    (SELECT count(*)::text FROM jsonb_array_elements(v_out::jsonb -> 'skipped') e WHERE e->>'reason' = 'limit_reached') || ' ' ||
    (SELECT count(*)::text FROM jsonb_array_elements(v_out::jsonb -> 'skipped') e WHERE e->>'reason' = 'plate_unavailable'),
    '1 0 1');
  -- Unchanged, and load-bearing for the same reason as probe 25: no import
  -- writes the stored allowance.
  PERFORM _fi_rec(36, 'the stored allowance was not raised',
    (SELECT subscription_car_limit::text FROM companies WHERE id = co_a), v_limit_before::text);
END $$;

-- ─── 5b. the vehicle type from the partner's make and model (20261223100000) ─

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  co_a constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  v_page jsonb := jsonb_build_array(
    jsonb_build_object('id', 5001, 'license_plate', 'N-AA 1', 'make', 'Acme', 'model', '  Zed 3 '),
    jsonb_build_object('id', 5002, 'license_plate', 'N-AA 2', 'make', 'Solo'),
    jsonb_build_object('id', 5003, 'license_plate', 'N-AA 3', 'model', 'OnlyModel'),
    jsonb_build_object('id', 5004, 'license_plate', 'N-AA 4', 'make', 7, 'model', jsonb_build_object('a', 1)),
    jsonb_build_object('id', 5005, 'license_plate', 'N-AA 5', 'make', '   ', 'model', ''),
    jsonb_build_object('id', 5006, 'license_plate', 'N-AA 6', 'make', repeat('x', 100)),
    jsonb_build_object('id', 5007, 'license_plate', 'N-AA 7', 'make', repeat('a', 79), 'model', 'bbb'),
    jsonb_build_object('id', 5008, 'license_plate', 'N-AA 8', 'make', E'\t\n', 'model', chr(160)),
    jsonb_build_object('id', 5009, 'license_plate', 'N-AA 9', 'make', chr(160) || 'Acme' || E'\t'));
  v_out text;
BEGIN
  PERFORM partner_vehicle_roster_apply(co_a, 'reidey', v_page);
  PERFORM _fi_rec(45, 'make and model are stored, joined with one space, trimmed; one part alone is kept',
    (SELECT string_agg(coalesce(proposed_fahrzeugtyp, '-'), '|' ORDER BY external_vehicle_id)
       FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id IN ('5001','5002','5003')),
    'Acme Zed 3|Solo|OnlyModel');
  PERFORM _fi_rec(46, 'a non-string make or model is ignored, and a blank one stores NULL',
    (SELECT string_agg(coalesce(proposed_fahrzeugtyp, '-'), '|' ORDER BY external_vehicle_id)
       FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id IN ('5004','5005')),
    '-|-');
  PERFORM _fi_rec(47, 'the joined text is capped at 80 characters, then trimmed (a cut at a space leaves 79)',
    (SELECT string_agg(length(proposed_fahrzeugtyp)::text, '|' ORDER BY external_vehicle_id)
       FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id IN ('5006','5007')),
    '80|79');
  PERFORM _fi_rec(58, 'tabs, newlines and no-break spaces are trimmed; only whitespace stores NULL',
    (SELECT string_agg(coalesce(proposed_fahrzeugtyp, '-'), '|' ORDER BY external_vehicle_id)
       FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id IN ('5008','5009')),
    '-|Acme');

  -- An old Reidey sends neither key.
  PERFORM partner_vehicle_roster_apply(co_a, 'reidey',
    jsonb_build_array(jsonb_build_object('id', 5001, 'license_plate', 'N-AA 1')));
  PERFORM _fi_rec(48, 'a page with neither key keeps the stored proposal',
    (SELECT proposed_fahrzeugtyp FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id = '5001'),
    'Acme Zed 3');
  PERFORM partner_vehicle_roster_apply(co_a, 'reidey',
    jsonb_build_array(jsonb_build_object('id', 5001, 'license_plate', 'N-AA 1', 'make', 'Acme', 'model', 'Zed 4')));
  PERFORM _fi_rec(49, 'a newer value replaces the stored one',
    (SELECT proposed_fahrzeugtyp FROM partner_vehicle_links WHERE company_id = co_a AND external_vehicle_id = '5001'),
    'Acme Zed 4');

  -- These proposals are still pending: drop them, so the next import creates none.
  DELETE FROM partner_vehicle_links WHERE company_id = co_a
     AND external_vehicle_id IN ('5001','5002','5003','5004','5005','5006','5007','5008','5009');

  -- The linked cars of section 5: M-AB 123 has no type, K-XY 789 gets one typed by hand.
  UPDATE cars SET fahrzeugtyp = 'Typed By Hand' WHERE company_id = co_a AND kennzeichen = 'K-XY 789';
  -- The other company's car carries a proposal of its own company, and one of
  -- ours pointing at it, so a helper that lost a tenant predicate would fill it.
  INSERT INTO partner_vehicle_links
    (company_id, partner, external_vehicle_id, car_id, status, proposed_fahrzeugtyp)
  VALUES (co_b, 'reidey', '9001', '2f000000-0000-4000-8000-0000000000c2', 'linked', 'Other Co'),
         (co_a, 'reidey', '9002', '2f000000-0000-4000-8000-0000000000c2', 'linked', 'Crossed');
  PERFORM partner_vehicle_roster_apply(co_a, 'reidey', jsonb_build_array(
    jsonb_build_object('id', 4001, 'license_plate', 'm ab123', 'make', 'Kit', 'model', 'Alpha'),
    jsonb_build_object('id', 4002, 'license_plate', 'k-xy  789', 'make', 'Kit', 'model', 'Beta')));
  PERFORM _fi_rec(50, 'the roster apply alone writes no car',
    (SELECT coalesce(fahrzeugtyp, '-') FROM cars WHERE company_id = co_a AND kennzeichen = 'M-AB 123'), '-');
  v_out := _fi_call(admin_a, $q$SELECT partner_vehicles_import()::text$q$);
  PERFORM _fi_rec(57, 'the import fills the linked car that has no type, and counts it',
    (v_out::jsonb ->> 'typed') || ' ' ||
    (SELECT coalesce(fahrzeugtyp, '-') FROM cars WHERE company_id = co_a AND kennzeichen = 'M-AB 123'),
    '1 Kit Alpha');
  PERFORM _fi_rec(51, 'and never overwrites one that already has a type',
    (SELECT fahrzeugtyp FROM cars WHERE company_id = co_a AND kennzeichen = 'K-XY 789'), 'Typed By Hand');
  PERFORM _fi_rec(52, 'another company''s car is untouched',
    (SELECT count(*)::text FROM cars WHERE company_id = co_b AND fahrzeugtyp IS NOT NULL), '0');

  -- The import: only the proposals of the two plates below are left pending.
  PERFORM partner_vehicle_roster_apply(co_a, 'reidey', jsonb_build_array(
    jsonb_build_object('id', 5010, 'license_plate', 'N-IM 1', 'make', 'Imp', 'model', 'Ort'),
    jsonb_build_object('id', 5011, 'license_plate', 'N-IM 2')));
  v_out := _fi_call(admin_a, $q$SELECT partner_vehicles_import()::text$q$);
  PERFORM _fi_rec(53, 'the import answers how many cars it typed',
    (v_out::jsonb ->> 'typed'), '1');
  PERFORM _fi_rec(54, 'the created car carries the type, and the one with no proposal stays NULL',
    (SELECT string_agg(kennzeichen || '=' || coalesce(fahrzeugtyp, '-'), ',' ORDER BY kennzeichen)
       FROM cars WHERE company_id = co_a AND kennzeichen IN ('N-IM 1', 'N-IM 2')),
    'N-IM 1=Imp Ort,N-IM 2=-');

  PERFORM _fi_rec(55, 'the column refuses a blank and an over-long proposal',
    _fi_call(NULL, $q$UPDATE partner_vehicle_links SET proposed_fahrzeugtyp = '   '
                       WHERE external_vehicle_id = '5010' RETURNING id::text$q$, NULL, true) || ' / ' ||
    _fi_call(NULL, $q$UPDATE partner_vehicle_links SET proposed_fahrzeugtyp = repeat('x', 81)
                       WHERE external_vehicle_id = '5010' RETURNING id::text$q$, NULL, true),
    'ERR 23514 (no hint) / ERR 23514 (no hint)');
  PERFORM _fi_rec(56, 'the restated functions kept SECURITY DEFINER with a pinned path, and the helper is closed to API roles',
    (SELECT count(*)::text FROM pg_proc p
      WHERE p.prosecdef AND 'search_path=pg_catalog, public' = ANY (p.proconfig)
        AND p.oid IN ('public.partner_vehicle_roster_apply(uuid,text,jsonb)'::regprocedure,
                      'public.partner_vehicles_import(text)'::regprocedure,
                      'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)'::regprocedure))
    || ' ' ||
    has_function_privilege('anon', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE')::text || '/' ||
    has_function_privilege('authenticated', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE')::text || '/' ||
    has_function_privilege('service_role', 'app_private.partner_vehicle_fill_fahrzeugtyp(uuid)', 'EXECUTE')::text || '/' ||
    has_function_privilege('service_role', 'public.partner_vehicle_roster_apply(uuid,text,jsonb)', 'EXECUTE')::text,
    '3 false/false/false/true');
END $$;

-- ─── 6. platform sessions, and the table ────────────────────────────────────

DO $$
DECLARE
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  staff   constant uuid := '2f000000-0000-4000-8000-0000000000e1';
  staff_s constant uuid := '2f000000-0000-4000-8000-0000000000e2';
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  v_drivers integer := (SELECT count(*) FROM drivers);
  v_cars    integer := (SELECT count(*) FROM cars);
BEGIN
  PERFORM _fi_call(staff, format($q$SELECT platform_context_open(%L, 'support', 'fleet import probe, long enough')::text$q$, co_a), staff_s);
  PERFORM _fi_rec(37, 'inside a SUPPORT session the company is the opened one, so only the membership comparison refuses',
    _fi_call(staff, 'SELECT get_active_company_id()::text', staff_s), co_a::text);
  PERFORM _fi_rec(38, 'a platform account in a support session creates no drivers',
    _fi_call(staff, _fi_drivers(), staff_s), 'ERR 42501 platform_session_not_allowed');
  PERFORM _fi_rec(39, '...and no cars',
    _fi_call(staff, _fi_vehicles(), staff_s), 'ERR 42501 platform_session_not_allowed');
  PERFORM _fi_call(staff, 'SELECT platform_context_close(NULL)::text', staff_s);
  PERFORM _fi_call(staff, format($q$SELECT platform_context_open(%L, 'view')::text$q$, co_a), staff_s);
  PERFORM _fi_rec(40, 'and a VIEW session is refused the same way',
    _fi_call(staff, _fi_drivers(), staff_s), 'ERR 42501 platform_session_not_allowed');
  PERFORM _fi_call(staff, 'SELECT platform_context_close(NULL)::text', staff_s);

  PERFORM _fi_rec(41, 'partner_vehicle_links has no client write: an administrator''s INSERT is refused',
    _fi_call(admin_a, format($q$INSERT INTO partner_vehicle_links (company_id, partner, external_vehicle_id)
                                VALUES (%L, 'reidey', 'client')$q$, co_a)),
    'ERR 42501 (no hint)');
  PERFORM _fi_rec(42, 'and its rows are readable by the owning company only',
    _fi_call(admin_a, $q$SELECT count(*)::text FROM partner_vehicle_links WHERE company_id <> get_active_company_id()$q$), '0');
  PERFORM _fi_rec(43, 'the platform sessions created nothing',
    (SELECT count(*)::text FROM drivers) || '/' || (SELECT count(*)::text FROM cars),
    v_drivers || '/' || v_cars);
  PERFORM _fi_rec(44, 'both context triggers are on the new table',
    (SELECT count(*)::text FROM pg_trigger g
      WHERE g.tgrelid = 'public.partner_vehicle_links'::regclass AND NOT g.tgisinternal
        AND g.tgname IN ('refuse_read_only_context_write', 'record_support_write')),
    '2');
END $$;

-- ─── the verdict ────────────────────────────────────────────────────────────

DO $$
DECLARE
  v_bad int;
  v_all int;
BEGIN
  SELECT count(*) FILTER (WHERE NOT matched), count(*) INTO v_bad, v_all FROM _fi_out;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'partner fleet import: % of % probe(s) did not match - read the XX lines above', v_bad, v_all;
  END IF;
  RAISE NOTICE '-- partner fleet import: all % probes matched --', v_all;
END $$;

ROLLBACK;
