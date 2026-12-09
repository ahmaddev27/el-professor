-- ═══════════════════════════════════════════════════════════════════════════
--  A ride typed on a driver note (Fahrten zur Notiz, 09.12.2026)
-- ═══════════════════════════════════════════════════════════════════════════
--
--  The case: a driver was stopped by the police and showed the order on his
--  phone. The company has no Fahrtenbuch import for that ride (it was not on
--  Reidey then, or the month has no import). The office types the ride by hand
--  ON THE NOTE: from, to, km, start, end. The note already names the driver and
--  the vehicle, so nothing else is asked. When the simulator generates the
--  month it reads these rides and puts them into the simulator's Fahrtenbuch
--  exactly as typed (the simulator half is a separate change).
--
--  How this differs from public.driver_note_trips (20261206140000): that table
--  links a note to an IMPORTED fahrtenbuch_trips row and protects the trip. A
--  ride typed here has no fahrtenbuch_trips row, so it cannot be a link. It
--  never becomes a trip, protects nothing and goes only into the simulator's
--  Fahrtenbuch.
--
--  ## The table
--
--  public.driver_note_rides: id, company_id, note_id (the note's id, ON DELETE
--  CASCADE), from_address and to_address (trimmed, 1 to 200 characters, as
--  20261208110000's D6), km numeric(7,2) greater than 0, start_at and end_at
--  (timestamptz, end after start, at most 12 hours: the simulator's own
--  MAX_RIDE_MINUTES reason), created_by, created_at, updated_at.
--
--  Not there on purpose: a driver and a vehicle (the NOTE's driver_id and
--  car_id are the ride's, read when the simulator reads the ride), a fare, a
--  tip, a payment, a position, any json. The office does not know them and
--  none is typed. The duration is end_at minus start_at and is never stored.
--
--  ## The guard trigger (SECURITY INVOKER, in public, names nothing private)
--
--  BEFORE INSERT OR UPDATE, one function, three refusals with a stable HINT:
--    company_mismatch          the ride's company is not its note's, or the
--                              note is unknown or not visible to the caller
--                              (an unknown note answers like another
--                              company's one)
--    note_without_vehicle      the note has no car_id (checked when the ride
--                              is written; a car cleared from the note later
--                              leaves the ride, and the simulator then reports
--                              it as not placed)
--    note_ride_immutable_link  id, company_id and note_id never change;
--                              created_by only goes to NULL (the auth.users
--                              ON DELETE SET NULL action arrives here)
--  It also trims both addresses and sets updated_at on an UPDATE.
--
--  It is SECURITY INVOKER, like 20261208110000's guard_link_method and unlike
--  driver_note_trips' insert check. That check is a definer because it reads
--  fahrtenbuch_trips FOR SHARE, which a caller's policies would hide or refuse.
--  This one reads one column pair of driver_notes, which the caller's own
--  SELECT policy already answers for the caller's company: another company's
--  note is invisible, which is the same answer as an unknown note. So no
--  definer, and nothing in app_private, which no API role may use.
--
--  ## Access (3.3's shape, the notes page, as driver_note_trips)
--
--    SELECT   company_id = get_active_company_id() OR platform_reads_company_data()
--    INSERT   the tenant term AND current_role_permits('notes', true) AND
--             created_by = auth.uid(), OR platform_writes_company_data()
--    UPDATE   the same predicate as USING and as WITH CHECK, without created_by
--    DELETE   the tenant term AND the page gate, OR platform_writes_company_data()
--
--  Unlike the link table a ride is deletable: the office removes a ride it
--  typed wrongly. Its policies name get_active_company_id(), so the table
--  carries refuse_read_only_context_write and record_support_write
--  (tests/rls/platform-contexts.sql section 14, support-write-audit.sql
--  section 1). A support session's audit row would copy both addresses, so the
--  redaction pattern gets an arm for this table (owner default D10 of
--  20261208120000, which hid the same two addresses on the note itself).
--
--  ## Compatible with the previous release
--
--  Additive, no SCHEMA_EPOCH bump. Nothing in the previous release reads or
--  writes the table.

-- ─── 1. the table ───────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.driver_note_rides (
  id           uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id   uuid          NOT NULL REFERENCES public.companies (id) ON DELETE CASCADE,
  note_id      uuid          NOT NULL REFERENCES public.driver_notes (id) ON DELETE CASCADE,
  from_address text          NOT NULL,
  to_address   text          NOT NULL,
  km           numeric(7, 2) NOT NULL,
  start_at     timestamptz   NOT NULL,
  end_at       timestamptz   NOT NULL,
  created_by   uuid          DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE SET NULL,
  created_at   timestamptz   NOT NULL DEFAULT now(),
  updated_at   timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT driver_note_rides_from_address
    CHECK ((from_address = btrim(from_address) AND char_length(from_address) BETWEEN 1 AND 200) IS TRUE),
  CONSTRAINT driver_note_rides_to_address
    CHECK ((to_address = btrim(to_address) AND char_length(to_address) BETWEEN 1 AND 200) IS TRUE),
  CONSTRAINT driver_note_rides_km_positive
    CHECK ((km > 0) IS TRUE),
  CONSTRAINT driver_note_rides_end_after_start
    CHECK ((end_at > start_at) IS TRUE),
  CONSTRAINT driver_note_rides_at_most_12_hours
    CHECK ((end_at - start_at <= interval '12 hours') IS TRUE)
);

CREATE INDEX IF NOT EXISTS driver_note_rides_company_start ON public.driver_note_rides (company_id, start_at);
CREATE INDEX IF NOT EXISTS driver_note_rides_note_id ON public.driver_note_rides (note_id);

COMMENT ON TABLE public.driver_note_rides IS
  'A ride the office typed on a driver note: from, to, km, start, end. Unlike driver_note_trips, which links a note to an IMPORTED Fahrtenbuch trip, a ride here has no fahrtenbuch_trips row; it goes only into the simulator''s Fahrtenbuch. The driver and the vehicle are the note''s (driver_notes.driver_id and car_id). No fare, tip, payment, position or json. 20261209160000.';

-- ─── 2. the guard trigger ───────────────────────────────────────────────────

-- SECURITY INVOKER on purpose, see the header. It names nothing in app_private.
CREATE OR REPLACE FUNCTION public.driver_note_rides_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_company uuid;
  v_car     uuid;
  v_found   boolean;
BEGIN
  NEW.from_address := btrim(NEW.from_address);
  NEW.to_address   := btrim(NEW.to_address);

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.note_id IS DISTINCT FROM OLD.note_id
       OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
      RAISE EXCEPTION 'Eine Fahrt zur Notiz bleibt an ihrer Notiz und ihrem Unternehmen.'
        USING ERRCODE = 'P0001', HINT = 'note_ride_immutable_link';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  SELECT n.company_id, n.car_id, true INTO v_company, v_car, v_found
    FROM public.driver_notes n WHERE n.id = NEW.note_id;
  IF v_found IS NOT TRUE OR v_company IS DISTINCT FROM NEW.company_id THEN
    RAISE EXCEPTION 'Die Fahrt und die Notiz müssen zum selben Unternehmen gehören.'
      USING ERRCODE = 'P0001', HINT = 'company_mismatch';
  END IF;
  IF v_car IS NULL THEN
    RAISE EXCEPTION 'Die Notiz nennt kein Fahrzeug. Trage zuerst das Fahrzeug an der Notiz ein.'
      USING ERRCODE = 'P0001', HINT = 'note_without_vehicle';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.driver_note_rides_guard() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.driver_note_rides_guard() TO authenticated, service_role;

DROP TRIGGER IF EXISTS driver_note_rides_guard ON public.driver_note_rides;
CREATE TRIGGER driver_note_rides_guard
  BEFORE INSERT OR UPDATE ON public.driver_note_rides
  FOR EACH ROW EXECUTE FUNCTION public.driver_note_rides_guard();
ALTER TABLE public.driver_note_rides ENABLE ALWAYS TRIGGER driver_note_rides_guard;

-- ─── 3. access: policies, tenant triggers, privileges ───────────────────────

ALTER TABLE public.driver_note_rides ENABLE ROW LEVEL SECURITY;

DO $mig$
DECLARE
  v_tbl    constant text := 'driver_note_rides';
  p        record;
  v_tenant constant text := 'company_id = (SELECT public.get_active_company_id())';
  v_reads  constant text := '(SELECT public.platform_reads_company_data())';
  v_writes constant text := '(SELECT public.platform_writes_company_data())';
  v_gate   constant text := '(SELECT public.current_role_permits(''notes'', true))';
  v_where  text;
  v_ins    text;
BEGIN
  v_where := v_tenant || ' AND ' || v_gate;
  v_ins   := v_where || ' AND created_by = (SELECT auth.uid())';

  FOR p IN
    SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = v_tbl
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', p.policyname, v_tbl);
  END LOOP;

  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s OR %s)',
    v_tbl || '_select', v_tbl, v_tenant, v_reads);
  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR INSERT TO authenticated WITH CHECK ((%s) OR %s)',
    v_tbl || '_insert', v_tbl, v_ins, v_writes);
  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR UPDATE TO authenticated '
    'USING ((%s) OR %s) WITH CHECK ((%s) OR %s)',
    v_tbl || '_update', v_tbl, v_where, v_writes, v_where, v_writes);
  EXECUTE format(
    'CREATE POLICY %I ON public.%I FOR DELETE TO authenticated USING ((%s) OR %s)',
    v_tbl || '_delete', v_tbl, v_where, v_writes);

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
END $mig$;

REVOKE ALL ON TABLE public.driver_note_rides FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.driver_note_rides TO authenticated;

-- ─── 4. the support-write audit hides the addresses ─────────────────────────

-- Spliced from the catalogue like 20261208120000: the anchor must occur exactly
-- once, the new arm goes in front of it, and the pattern of every table is
-- compared before and after, so no other table changes by a character.
DO $splice$
DECLARE
  c_anchor CONSTANT text := 'WHEN ''driver_notes'' THEN';
  c_arm    CONSTANT text := 'WHEN ''driver_note_rides'' THEN
             ''from_address|to_address''
           ';
  c_tables CONSTANT text[] := ARRAY[
    'salaries', 'salary_payments', 'salary_cash_receipts', 'cash_movements',
    'planning_run_adjustments', 'historical_reconciliation_wh_drivers',
    'driver_notes', 'document_variables', 'partner_note_submissions',
    'partner_receipt_submissions', 'drivers', 'receipts', 'no_such_table'];
  v_oid    regprocedure := pg_catalog.to_regprocedure('app_private.support_write_redaction_pattern(text)');
  v_def    text;
  v_before jsonb;
  v_after  jsonb;
  v_t      text;
BEGIN
  IF v_oid IS NULL THEN
    RAISE EXCEPTION '20261209160000: app_private.support_write_redaction_pattern(text) does not exist';
  END IF;
  v_def := pg_catalog.pg_get_functiondef(v_oid);
  IF pg_catalog.strpos(v_def, 'driver_note_rides') > 0 THEN
    RAISE NOTICE '20261209160000: the redaction pattern already names driver_note_rides; nothing spliced';
    RETURN;
  END IF;
  IF (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, c_anchor, ''))) / pg_catalog.length(c_anchor) <> 1 THEN
    RAISE EXCEPTION
      '20261209160000: expected the driver_notes arm exactly once. The function was changed since 20261208120000; extend it by hand rather than guess.';
  END IF;

  SELECT jsonb_object_agg(t, app_private.support_write_redaction_pattern(t))
    INTO v_before FROM unnest(c_tables) AS t;
  EXECUTE pg_catalog.replace(v_def, c_anchor, c_arm || c_anchor);
  SELECT jsonb_object_agg(t, app_private.support_write_redaction_pattern(t))
    INTO v_after FROM unnest(c_tables) AS t;

  FOREACH v_t IN ARRAY c_tables LOOP
    IF v_after ->> v_t IS DISTINCT FROM v_before ->> v_t THEN
      RAISE EXCEPTION '20261209160000: the redaction pattern for % moved: % -> %',
        v_t, v_before ->> v_t, v_after ->> v_t;
    END IF;
  END LOOP;
END
$splice$;

REVOKE ALL ON FUNCTION app_private.support_write_redaction_pattern(text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ─── 5. self-check ──────────────────────────────────────────────────────────

DO $check$
DECLARE
  c_user  CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000a1';
  c_co_a  CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000c1';
  c_co_b  CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000c2';
  c_drv   CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000d1';
  c_car   CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000e1';
  c_note  CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000f1';
  c_bare  CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000f2';
  c_noteb CONSTANT uuid := '0d0e0000-0000-4000-8000-0000000000f3';
  c_t0    CONSTANT timestamptz := timestamptz '2026-05-04 08:00:00+02';
  v_ride  uuid;
  v_n     integer;
  v_def   text;
  v_role  text;
  v_pol   record;
BEGIN
  -- 1. Behaviour, on rows made here and rolled back with a deliberate error.
  BEGIN
    INSERT INTO auth.users (id, email) VALUES (c_user, 'self-check-rides@test.invalid');
    INSERT INTO public.companies (id, name, slug) VALUES (c_co_a, 'SC rides A', 'sc-rides-a'), (c_co_b, 'SC rides B', 'sc-rides-b');
    INSERT INTO public.drivers (id, company_id, name) VALUES (c_drv, c_co_a, 'SC rides driver');
    INSERT INTO public.cars (id, company_id, kennzeichen, created_by) VALUES (c_car, c_co_a, 'SC-RIDES-1', c_user);
    INSERT INTO public.driver_notes (id, created_by, driver_id, note_text, company_id, car_id)
      VALUES (c_note, c_user, c_drv, 'sc', c_co_a, c_car);
    INSERT INTO public.driver_notes (id, created_by, driver_id, note_text, company_id)
      VALUES (c_bare, c_user, c_drv, 'sc bare', c_co_a);
    INSERT INTO public.driver_notes (id, created_by, driver_id, note_text, company_id)
      VALUES (c_noteb, c_user, c_drv, 'sc other', c_co_b);

    -- accepted: the good ride, trimmed, exactly 12 hours, 200 characters
    INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
      VALUES (c_co_a, c_note, '  Start 1  ', repeat('x', 200), 12.5, c_t0, c_t0 + interval '12 hours')
      RETURNING id INTO v_ride;
    IF (SELECT from_address FROM public.driver_note_rides WHERE id = v_ride) <> 'Start 1' THEN
      RAISE EXCEPTION '20261209160000 self-check: the address is not trimmed';
    END IF;

    -- refused, each by its own rule
    FOR v_n IN 1 .. 8 LOOP
      BEGIN
        IF v_n = 1 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_note, repeat('x', 201), 'B', 1, c_t0, c_t0 + interval '1 hour');
        ELSIF v_n = 2 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_note, '   ', 'B', 1, c_t0, c_t0 + interval '1 hour');
        ELSIF v_n = 3 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_note, 'A', 'B', 0, c_t0, c_t0 + interval '1 hour');
        ELSIF v_n = 4 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_note, 'A', 'B', 1, c_t0, c_t0);
        ELSIF v_n = 5 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_note, 'A', 'B', 1, c_t0, c_t0 + interval '12 hours 1 minute');
        ELSIF v_n = 6 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_bare, 'A', 'B', 1, c_t0, c_t0 + interval '1 hour');
        ELSIF v_n = 7 THEN
          INSERT INTO public.driver_note_rides (company_id, note_id, from_address, to_address, km, start_at, end_at)
            VALUES (c_co_a, c_noteb, 'A', 'B', 1, c_t0, c_t0 + interval '1 hour');
        ELSE
          UPDATE public.driver_note_rides SET company_id = c_co_b WHERE id = v_ride;
        END IF;
        RAISE EXCEPTION '20261209160000 self-check: refusal % did not refuse', v_n;
      EXCEPTION
        WHEN check_violation OR raise_exception THEN
          IF SQLERRM LIKE '20261209160000 self-check%' THEN RAISE; END IF;
      END;
    END LOOP;
    IF (SELECT count(*) FROM public.driver_note_rides) <> 1 THEN
      RAISE EXCEPTION '20261209160000 self-check: a refused ride was stored';
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZZ0DE', MESSAGE = 'rolled back';
  EXCEPTION WHEN SQLSTATE 'ZZ0DE' THEN
    NULL;
  END;

  -- 2. The trigger function is an invoker and names nothing private.
  SELECT pg_get_functiondef(p.oid) INTO v_def
    FROM pg_proc p WHERE p.oid = 'public.driver_note_rides_guard()'::regprocedure;
  IF (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = 'public.driver_note_rides_guard()'::regprocedure)
     OR v_def LIKE '%app_private%' THEN
    RAISE EXCEPTION '20261209160000 self-check: the guard must be SECURITY INVOKER and name nothing in app_private';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgrelid = 'public.driver_note_rides'::regclass
                    AND g.tgname = 'driver_note_rides_guard' AND g.tgenabled = 'A') THEN
    RAISE EXCEPTION '20261209160000 self-check: the guard trigger is missing or not ENABLE ALWAYS';
  END IF;

  -- 3. The four policies, each naming the tenant helper; the three writes the
  --    notes page; the INSERT also the caller's own id.
  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'driver_note_rides';
  IF v_n <> 4 THEN
    RAISE EXCEPTION '20261209160000 self-check: expected 4 policies, found %', v_n;
  END IF;
  FOR v_pol IN
    SELECT cmd, coalesce(qual, '') || ' ' || coalesce(with_check, '') AS expr
      FROM pg_policies WHERE schemaname = 'public' AND tablename = 'driver_note_rides'
  LOOP
    IF v_pol.expr NOT LIKE '%get_active_company_id%' THEN
      RAISE EXCEPTION '20261209160000 self-check: the % policy does not name get_active_company_id()', v_pol.cmd;
    END IF;
    IF v_pol.cmd IN ('INSERT', 'UPDATE', 'DELETE') AND v_pol.expr NOT LIKE '%current_role_permits(''notes''::text, true)%' THEN
      RAISE EXCEPTION '20261209160000 self-check: the % policy does not ask the notes page', v_pol.cmd;
    END IF;
    IF v_pol.cmd = 'SELECT' AND v_pol.expr LIKE '%current_role_permits%' THEN
      RAISE EXCEPTION '20261209160000 self-check: a read is never gated by a role';
    END IF;
    IF v_pol.cmd = 'INSERT' AND v_pol.expr NOT LIKE '%created_by%auth.uid()%' THEN
      RAISE EXCEPTION '20261209160000 self-check: the INSERT policy lost created_by = auth.uid()';
    END IF;
  END LOOP;
  IF NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid = 'public.driver_note_rides'::regclass) THEN
    RAISE EXCEPTION '20261209160000 self-check: row level security is off';
  END IF;

  -- 4. Both tenant triggers, enabled, the audit one armed by the flag.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgrelid = 'public.driver_note_rides'::regclass AND NOT g.tgisinternal
                    AND g.tgname = 'refuse_read_only_context_write' AND g.tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger g
                  WHERE g.tgrelid = 'public.driver_note_rides'::regclass AND NOT g.tgisinternal
                    AND g.tgname = 'record_support_write' AND g.tgenabled = 'O'
                    AND g.tgqual IS NOT NULL) THEN
    RAISE EXCEPTION '20261209160000 self-check: the context triggers are missing, disabled or not gated';
  END IF;

  -- 5. Privileges: anon holds nothing, authenticated no TRUNCATE.
  FOREACH v_role IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
    IF has_table_privilege('anon', 'public.driver_note_rides', v_role) THEN
      RAISE EXCEPTION '20261209160000 self-check: anon holds % on driver_note_rides', v_role;
    END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'public.driver_note_rides', 'TRUNCATE') THEN
    RAISE EXCEPTION '20261209160000 self-check: authenticated may TRUNCATE driver_note_rides';
  END IF;

  -- 6. No json column, so the driver delete guard has nothing to exclude.
  IF EXISTS (SELECT 1 FROM pg_attribute a
              WHERE a.attrelid = 'public.driver_note_rides'::regclass AND a.attnum > 0
                AND NOT a.attisdropped AND a.atttypid IN ('json'::regtype, 'jsonb'::regtype)) THEN
    RAISE EXCEPTION '20261209160000 self-check: driver_note_rides holds a json column';
  END IF;

  -- 7. The audit copies the km and the instants and hides the addresses.
  IF NOT ('from_address' ~ app_private.support_write_redaction_pattern('driver_note_rides'))
     OR NOT ('to_address' ~ app_private.support_write_redaction_pattern('driver_note_rides'))
     OR 'km' ~ app_private.support_write_redaction_pattern('driver_note_rides')
     OR 'start_at' ~ app_private.support_write_redaction_pattern('driver_note_rides') THEN
    RAISE EXCEPTION '20261209160000 self-check: the redaction arm for driver_note_rides is wrong';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(v_role, 'app_private.support_write_redaction_pattern(text)'::regprocedure, 'EXECUTE') THEN
      RAISE EXCEPTION '20261209160000 self-check: % may execute the redaction pattern', v_role;
    END IF;
  END LOOP;

  RAISE NOTICE '20261209160000: self-check passed';
END
$check$;
