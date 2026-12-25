/*
  Slice C (20260923130000): the company permission system reaches the tables it
  did not.

  Runs after seed.sql and roles-seed.sql, against the live policies and the live
  function bodies, as real principals — the JWT claims plus SET LOCAL ROLE
  authenticated, as assertions.sql and salary-cash.sql do — so what is tested is
  what PostgREST runs. Every check raises on failure; a silent run is a pass.

  ## What is claimed

  Twenty-three tables carry the `page_key` of the screen that writes them, and
  the five planning RPCs ask the same page:

      documents      the Fahrtenbuch (imports, trips, assignment audit), the
                     planning tables, the historical tables and their three
                     child tables, the saved Stundennachweise, the document
                     templates, and the document blocks and variables
      cash-balance   cash_transactions
      cars           car_driver_assignments

  Each table is probed with **a role that may and a role that may not**, on both
  a read and a write, and each RPC with the roles that lack the page. The pairs
  come from the four system roles as 20260302065621 seeded them and
  roles-seed.sql restates them:

      page           may (can_edit)              may not (no can_edit)
      documents      admin, supervisor           editor, viewer
      cash-balance   admin, supervisor, editor   viewer
      cars           admin, supervisor, editor   viewer

  The `documents` group is the one where the two differ, so it is probed with
  **both** an editor and a viewer: a gate that read `can_view` instead of
  `can_edit` would let the editor through and would still refuse the viewer, and
  only the editor probe tells the two apart.

  ## What it does not claim

  Tenancy. matrix.sql and tenant-state.sql own that, and nothing here re-derives
  it: the probes all stay inside company A. Section 2 is the one exception, and
  it is about the two INSERT clauses a restatement could silently drop, not
  about tenancy as such.

  Runs inside BEGIN … ROLLBACK, so the files after it see only the migrations
  and the seeds.
*/

\set ON_ERROR_STOP on

BEGIN;

-- ─── helpers ────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION _pk_as(p_user uuid) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  -- A password sign-in. Nothing here is platform staff, but the claim shape is
  -- the one 20260919130000 expects and every other file in the kit sends.
  PERFORM set_config('request.jwt.claim.amr', '[{"method": "password", "timestamp": 1789416052}]', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;

CREATE OR REPLACE FUNCTION _pk_reset() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.amr', '', true);
END $$;

/*
  Runs one statement as one principal in a subtransaction that is always rolled
  back, and returns what happened: `rows N` for a write, the scalar for a
  SELECT, or `ERR <sqlstate> <message>`. The rollback is what lets one table be
  probed with four principals in a row without one probe seeing another's work.
*/
CREATE OR REPLACE FUNCTION _pk_try(p_user uuid, p_sql text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_out   text;
  v_rows  bigint;
  v_state text;
  v_msg   text;
BEGIN
  BEGIN
    PERFORM _pk_as(p_user);
    IF p_sql ~* '^\s*(select|with)' THEN
      EXECUTE p_sql INTO v_out;
      v_out := coalesce(v_out, '<null>');
    ELSE
      EXECUTE p_sql;
      GET DIAGNOSTICS v_rows = ROW_COUNT;
      v_out := 'rows ' || v_rows;
    END IF;
    -- Undo whatever the statement did, and carry the answer out on the error.
    RAISE EXCEPTION USING ERRCODE = 'ZZ007', MESSAGE = v_out;
  EXCEPTION
    WHEN SQLSTATE 'ZZ007' THEN
      v_out := SQLERRM;
    WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
      v_out := 'ERR ' || v_state || ' ' || v_msg;
  END;
  PERFORM _pk_reset();
  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION _pk_ok(p_label text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN
    RAISE EXCEPTION 'permission-coverage: FAIL — %', p_label;
  END IF;
  RAISE NOTICE 'permission-coverage: ok — %', p_label;
END $$;

-- ─── fixtures ───────────────────────────────────────────────────────────────
--
-- One row per gated table, all inside company A, written as the owner so RLS
-- does not apply while seeding. The column lists are matrix.sql's, which is the
-- kit's record of what these tables actually require.

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  drv_a   constant uuid := 'd0000000-0000-4000-8000-00000000000a';
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
BEGIN
  -- a supervisor, the principal that says whether a DELETE is gated by the page
  -- or by the administrator, and a second driver, because a car may not hold
  -- the same driver twice
  INSERT INTO auth.users (id, email)
  VALUES ('a0000000-0000-4000-8000-000000000009', 'supervisor-a@test.invalid')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
  VALUES ('a0000000-0000-4000-8000-000000000009', 'supervisor-a@test.invalid', 'Supervisor A',
          'supervisor', (SELECT id FROM roles WHERE name = 'supervisor' AND company_id IS NULL),
          co_a, 'active')
  ON CONFLICT (user_id) DO NOTHING;

  -- an account with no company at all, for the ordering check in section 3
  INSERT INTO auth.users (id, email)
  VALUES ('a0000000-0000-4000-8000-00000000000f', 'nocompany@test.invalid')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO user_profiles (user_id, email, full_name, role, role_id, company_id, status)
  VALUES ('a0000000-0000-4000-8000-00000000000f', 'nocompany@test.invalid', 'No Company',
          'admin', (SELECT id FROM roles WHERE name = 'admin' AND company_id IS NULL), NULL, 'active')
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO drivers (id, company_id, name)
  VALUES ('caaa0010-0000-4000-8000-00000000000a', co_a, 'PK second driver');

  INSERT INTO cars (id, company_id, kennzeichen, created_by)
  VALUES ('caaa0000-0000-4000-8000-00000000000a', co_a, 'PK-AA 1', admin_a);

  INSERT INTO car_driver_assignments (id, car_id, driver_id, created_by, company_id)
  VALUES ('caaa0001-0000-4000-8000-00000000000a', 'caaa0000-0000-4000-8000-00000000000a',
          drv_a, admin_a, co_a);

  INSERT INTO cash_transactions (id, transaction_type, amount, description, created_by, company_id)
  VALUES ('caaa0002-0000-4000-8000-00000000000a', 'deposit', 1, 'pk', 'pk', co_a);

  INSERT INTO documents (id, title, created_by, company_id)
  VALUES ('caaa0003-0000-4000-8000-00000000000a', 'PK document', admin_a, co_a);

  INSERT INTO document_blocks (id, document_id, block_type)
  VALUES ('caaa0004-0000-4000-8000-00000000000a', 'caaa0003-0000-4000-8000-00000000000a', 'title');

  INSERT INTO document_variables (id, document_id, label, key)
  VALUES ('caaa0005-0000-4000-8000-00000000000a', 'caaa0003-0000-4000-8000-00000000000a', 'pk', 'pk_key');

  INSERT INTO document_templates (id, name, file_path, file_url, company_id)
  VALUES ('caaa0006-0000-4000-8000-00000000000a', 'PK template', 'pk/path', 'pk-url', co_a);

  INSERT INTO fahrtenbuch_imports (id, company_id, month, year, file_name, imported_by)
  VALUES ('caaa0007-0000-4000-8000-00000000000a', co_a, 3, 2026, 'pk.xlsx', admin_a);

  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 original_driver_name, assigned_driver_name)
  VALUES ('caaa0008-0000-4000-8000-00000000000a', co_a, 'caaa0007-0000-4000-8000-00000000000a',
          DATE '2026-03-02', '08:00', '09:00', 'PK', 'PK');

  INSERT INTO company_planning_runs (id, company_id, month, year)
  VALUES ('caaa0009-0000-4000-8000-00000000000a', co_a, 3, 2026);

  INSERT INTO historical_reconciliations (id, company_id, month, year)
  VALUES ('caaa000a-0000-4000-8000-00000000000a', co_a, 3, 2026);

  INSERT INTO historical_reconciliation_drivers (id, reconciliation_id, driver_id, driver_name)
  VALUES ('caaa000b-0000-4000-8000-00000000000a', 'caaa000a-0000-4000-8000-00000000000a', drv_a, 'PK');

  INSERT INTO saved_stundennachweise (id, company_id, driver_id, driver_name, month, year)
  VALUES ('caaa000c-0000-4000-8000-00000000000a', co_a, drv_a, 'PK', 3, 2026);
END $$;

-- ─── 1. the page a table carries, per role ──────────────────────────────────
--
-- One probe per (table, role, statement). A role that holds can_edit on the
-- page writes; a role that does not is refused — by WITH CHECK on an INSERT
-- (42501, "row-level security"), and by the USING clause on an UPDATE or a
-- DELETE, which is silent: the row is simply not there to change, so the
-- answer is `rows 0` and not an error. Both are refusals; only the shape
-- differs, and saying which is what makes this a test rather than a wish.
--
-- Whether a role may is read out of role_permissions rather than written here,
-- so the probe and the seed cannot drift. Section 6 is what pins the seed.

DO $$
DECLARE
  t        record;
  r        record;
  admin_a  constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor_a constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  uid      uuid;
  got      text;
  may      boolean;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('car_driver_assignments', 'cars', 'caaa0001-0000-4000-8000-00000000000a',
       $q$INSERT INTO car_driver_assignments (car_id, driver_id, created_by, company_id, role)
          VALUES ('caaa0000-0000-4000-8000-00000000000a', 'caaa0010-0000-4000-8000-00000000000a',
                  'a0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-00000000000a',
                  'hauptfahrer_2')$q$,
       $q$UPDATE car_driver_assignments SET role = role WHERE id = 'caaa0001-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM car_driver_assignments WHERE id = 'caaa0001-0000-4000-8000-00000000000a'$q$),

      ('cash_transactions', 'cash-balance', 'caaa0002-0000-4000-8000-00000000000a',
       $q$INSERT INTO cash_transactions (transaction_type, amount, description, created_by, company_id)
          VALUES ('deposit', 2, 'pk new', 'pk', 'c0000000-0000-4000-8000-00000000000a')$q$,
       $q$UPDATE cash_transactions SET description = description WHERE id = 'caaa0002-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM cash_transactions WHERE id = 'caaa0002-0000-4000-8000-00000000000a'$q$),

      ('document_templates', 'documents', 'caaa0006-0000-4000-8000-00000000000a',
       $q$INSERT INTO document_templates (name, file_path, file_url, company_id)
          VALUES ('PK new', 'pk/new', 'pk-new-url', 'c0000000-0000-4000-8000-00000000000a')$q$,
       $q$UPDATE document_templates SET name = name WHERE id = 'caaa0006-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM document_templates WHERE id = 'caaa0006-0000-4000-8000-00000000000a'$q$),

      ('company_planning_runs', 'documents', 'caaa0009-0000-4000-8000-00000000000a',
       $q$INSERT INTO company_planning_runs (company_id, month, year)
          VALUES ('c0000000-0000-4000-8000-00000000000a', 4, 2026)$q$,
       $q$UPDATE company_planning_runs SET status = status WHERE id = 'caaa0009-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM company_planning_runs WHERE id = 'caaa0009-0000-4000-8000-00000000000a'$q$),

      ('historical_reconciliations', 'documents', 'caaa000a-0000-4000-8000-00000000000a',
       $q$INSERT INTO historical_reconciliations (company_id, month, year)
          VALUES ('c0000000-0000-4000-8000-00000000000a', 4, 2026)$q$,
       $q$UPDATE historical_reconciliations SET notes = notes WHERE id = 'caaa000a-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM historical_reconciliations WHERE id = 'caaa000a-0000-4000-8000-00000000000a'$q$),

      ('saved_stundennachweise', 'documents', 'caaa000c-0000-4000-8000-00000000000a',
       $q$INSERT INTO saved_stundennachweise (company_id, driver_id, driver_name, month, year)
          VALUES ('c0000000-0000-4000-8000-00000000000a', 'd0000000-0000-4000-8000-00000000000a', 'PK', 4, 2026)$q$,
       $q$UPDATE saved_stundennachweise SET driver_name = driver_name WHERE id = 'caaa000c-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM saved_stundennachweise WHERE id = 'caaa000c-0000-4000-8000-00000000000a'$q$),

      -- a child table that reaches its company through a parent: the page is
      -- the parent's, which 3.3's child loop did not carry
      ('historical_reconciliation_drivers', 'documents', 'caaa000b-0000-4000-8000-00000000000a',
       $q$INSERT INTO historical_reconciliation_drivers (reconciliation_id, driver_id, driver_name)
          VALUES ('caaa000a-0000-4000-8000-00000000000a', 'caaa0010-0000-4000-8000-00000000000a', 'PK 2')$q$,
       $q$UPDATE historical_reconciliation_drivers SET driver_name = driver_name WHERE id = 'caaa000b-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM historical_reconciliation_drivers WHERE id = 'caaa000b-0000-4000-8000-00000000000a'$q$),

      ('document_blocks', 'documents', 'caaa0004-0000-4000-8000-00000000000a',
       $q$INSERT INTO document_blocks (document_id, block_type)
          VALUES ('caaa0003-0000-4000-8000-00000000000a', 'paragraph')$q$,
       $q$UPDATE document_blocks SET block_type = block_type WHERE id = 'caaa0004-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM document_blocks WHERE id = 'caaa0004-0000-4000-8000-00000000000a'$q$),

      ('document_variables', 'documents', 'caaa0005-0000-4000-8000-00000000000a',
       $q$INSERT INTO document_variables (document_id, label, key)
          VALUES ('caaa0003-0000-4000-8000-00000000000a', 'pk new', 'pk_new_key')$q$,
       $q$UPDATE document_variables SET label = label WHERE id = 'caaa0005-0000-4000-8000-00000000000a'$q$,
       $q$DELETE FROM document_variables WHERE id = 'caaa0005-0000-4000-8000-00000000000a'$q$)
    ) AS v(tbl, page, row_id, ins, upd, del)
  LOOP
    FOR r IN
      SELECT * FROM (VALUES ('admin', admin_a), ('editor', editor_a), ('viewer', viewer_a))
        AS p(role_name, user_id)
    LOOP
      uid := r.user_id;

      -- The read is never gated: 3.3's shape carries no role term on SELECT,
      -- and slice C did not invent one.
      PERFORM _pk_ok(format('%s: %s reads the row whatever its page rights', t.tbl, r.role_name),
        _pk_try(uid, format('SELECT count(*)::text FROM %I WHERE id = %L', t.tbl, t.row_id)) = '1');

      SELECT rp.can_edit INTO may
        FROM public.roles ro
        JOIN public.role_permissions rp ON rp.role_id = ro.id
       WHERE ro.name = r.role_name AND ro.company_id IS NULL AND rp.page_key = t.page;

      IF may THEN
        PERFORM _pk_ok(format('%s: %s holds can_edit on %s and inserts', t.tbl, r.role_name, t.page),
          _pk_try(uid, t.ins) = 'rows 1');
        PERFORM _pk_ok(format('%s: %s updates', t.tbl, r.role_name),
          _pk_try(uid, t.upd) = 'rows 1');
        PERFORM _pk_ok(format('%s: %s deletes', t.tbl, r.role_name),
          _pk_try(uid, t.del) = 'rows 1');
      ELSE
        got := _pk_try(uid, t.ins);
        PERFORM _pk_ok(format('%s: %s holds no can_edit on %s, so its insert is refused by WITH CHECK [%s]',
                              t.tbl, r.role_name, t.page, got),
          got LIKE 'ERR 42501%row-level security%');
        PERFORM _pk_ok(format('%s: %s matches no row to update', t.tbl, r.role_name),
          _pk_try(uid, t.upd) = 'rows 0');
        PERFORM _pk_ok(format('%s: %s matches no row to delete', t.tbl, r.role_name),
          _pk_try(uid, t.del) = 'rows 0');
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- ─── 2. the Fahrtenbuch, whose commands are not uniform ─────────────────────
--
-- fahrtenbuch_trips has no UPDATE policy at all and fahrtenbuch_assignment_audit
-- has neither UPDATE nor DELETE, so they are probed by hand. Both DELETEs that
-- were the administrator's before this slice still are, which is the half of
-- the claim a page gate could have widened rather than narrowed — a supervisor
-- holds can_edit on every page, so if the page had replaced the administrator
-- term it would now delete an import, and that is what these probes say it
-- does not.
--
-- And the two INSERT clauses CLAUDE.md names as load-bearing survived the
-- restatement: an import and a reassignment record may not be filed in another
-- member's name.

DO $$
DECLARE
  co_a     constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a  constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor_a constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  sup_a    constant uuid := 'a0000000-0000-4000-8000-000000000009';
  import_a constant uuid := 'caaa0007-0000-4000-8000-00000000000a';
  trip_a   constant uuid := 'caaa0008-0000-4000-8000-00000000000a';
  drv_a    constant uuid := 'd0000000-0000-4000-8000-00000000000a';
  ins_imp  text;
  ins_trip text;
  ins_aud  text;
BEGIN
  ins_imp := $q$INSERT INTO fahrtenbuch_imports (company_id, month, year, file_name, imported_by)
                VALUES ('c0000000-0000-4000-8000-00000000000a', 5, 2026, 'pk2.xlsx', %L)$q$;
  ins_trip := $q$INSERT INTO fahrtenbuch_trips (company_id, import_id, trip_date, original_driver_name, assigned_driver_name)
                 VALUES ('c0000000-0000-4000-8000-00000000000a', 'caaa0007-0000-4000-8000-00000000000a',
                         DATE '2026-03-03', 'PK', 'PK')$q$;
  ins_aud := $q$INSERT INTO fahrtenbuch_assignment_audit
                  (company_id, trip_id, trip_date, start_time, end_time, price_amount,
                   original_driver_name, new_assigned_driver_name, changed_by)
                VALUES ('c0000000-0000-4000-8000-00000000000a', 'caaa0008-0000-4000-8000-00000000000a',
                        DATE '2026-03-02', '08:00', '09:00', 0, 'PK', 'PK', %L)$q$;

  PERFORM _pk_ok('fahrtenbuch_imports: an administrator files an import',
    _pk_try(admin_a, format(ins_imp, admin_a)) = 'rows 1');
  PERFORM _pk_ok('fahrtenbuch_imports: a supervisor does too — it holds can_edit on documents',
    _pk_try(sup_a, format(ins_imp, sup_a)) = 'rows 1');
  PERFORM _pk_ok('fahrtenbuch_imports: an editor holds no can_edit on documents and files none',
    _pk_try(editor_a, format(ins_imp, editor_a)) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_imports: nor does a viewer',
    _pk_try(viewer_a, format(ins_imp, viewer_a)) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_imports: imported_by must be the caller — an import in a colleague''s name is refused',
    _pk_try(admin_a, format(ins_imp, editor_a)) LIKE 'ERR 42501%row-level security%');

  PERFORM _pk_ok('fahrtenbuch_imports: a supervisor still deletes none — DELETE is the administrator''s',
    _pk_try(sup_a, format('DELETE FROM fahrtenbuch_imports WHERE id = %L', import_a)) = 'rows 0');
  PERFORM _pk_ok('fahrtenbuch_imports: an administrator deletes one',
    _pk_try(admin_a, format('DELETE FROM fahrtenbuch_imports WHERE id = %L', import_a)) = 'rows 1');

  PERFORM _pk_ok('fahrtenbuch_trips: an administrator inserts a trip',
    _pk_try(admin_a, ins_trip) = 'rows 1');
  PERFORM _pk_ok('fahrtenbuch_trips: an editor does not',
    _pk_try(editor_a, ins_trip) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_trips: a viewer does not',
    _pk_try(viewer_a, ins_trip) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_trips: a supervisor deletes none — DELETE is the administrator''s',
    _pk_try(sup_a, format('DELETE FROM fahrtenbuch_trips WHERE id = %L', trip_a)) = 'rows 0');
  PERFORM _pk_ok('fahrtenbuch_trips: not even an administrator has an UPDATE path',
    _pk_try(admin_a, format('UPDATE fahrtenbuch_trips SET assignment_note = ''pk'' WHERE id = %L', trip_a)) = 'rows 0');

  PERFORM _pk_ok('fahrtenbuch_assignment_audit: an administrator records a reassignment',
    _pk_try(admin_a, format(ins_aud, admin_a)) = 'rows 1');
  PERFORM _pk_ok('fahrtenbuch_assignment_audit: an editor holds no can_edit on documents and records none',
    _pk_try(editor_a, format(ins_aud, editor_a)) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_assignment_audit: a viewer records none either',
    _pk_try(viewer_a, format(ins_aud, viewer_a)) LIKE 'ERR 42501%row-level security%');
  PERFORM _pk_ok('fahrtenbuch_assignment_audit: changed_by must be the caller — a record in a colleague''s name is refused',
    _pk_try(admin_a, format(ins_aud, editor_a)) LIKE 'ERR 42501%row-level security%');
END $$;

-- ─── 3. the five planning RPCs ──────────────────────────────────────────────
--
-- They are SECURITY DEFINER and run past RLS, so the table gates above say
-- nothing about them: gating the tables alone would have closed the door and
-- left the window open. Each must refuse the role that lacks the page with
-- 42501, and must refuse it *after* its own company branch, so an account with
-- no company still hears about the company first — which is what
-- tenant-state.sql section 4 depends on.

DO $$
DECLARE
  r        record;
  admin_a  constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor_a constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  import_a constant uuid := 'caaa0007-0000-4000-8000-00000000000a';
  trip_a   constant uuid := 'caaa0008-0000-4000-8000-00000000000a';
  run_a    constant uuid := 'caaa0009-0000-4000-8000-00000000000a';
  drv_a    constant uuid := 'd0000000-0000-4000-8000-00000000000a';
  got      text;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('apply_monthly_planning_run',
       format($q$SELECT apply_monthly_planning_run(jsonb_build_object(
                   'import_id', %L, 'month', 9, 'year', 2026,
                   'change_rows', jsonb_build_array()))::text$q$, import_a)),
      ('replace_monthly_planning_run',
       format($q$SELECT replace_monthly_planning_run(jsonb_build_object(
                   'import_id', %L, 'month', 9, 'year', 2026,
                   'change_rows', jsonb_build_array()), %L)::text$q$, import_a, run_a)),
      ('delete_or_archive_monthly_planning_run',
       format($q$SELECT delete_or_archive_monthly_planning_run(%L)::text$q$, run_a)),
      ('purge_old_monthly_planning_runs',
       $q$SELECT purge_old_monthly_planning_runs(3, 2026)::text$q$),
      ('reassign_fahrtenbuch_trip',
       format($q$SELECT reassign_fahrtenbuch_trip(%L, %L, 'PK')::text$q$, trip_a, drv_a))
    ) AS v(fn, call)
  LOOP
    got := _pk_try(viewer_a, r.call);
    PERFORM _pk_ok(format('%s: a viewer is refused by the Dokumente page [%s]', r.fn, got),
      got LIKE 'ERR 42501%' AND got NOT LIKE '%caller has no company%');

    got := _pk_try(editor_a, r.call);
    PERFORM _pk_ok(format('%s: so is an editor, which holds no can_edit there either', r.fn),
      got LIKE 'ERR 42501%' AND got NOT LIKE '%caller has no company%');

    -- The control. What an administrator's call answers past the gate is the
    -- planning pipeline's business and not this file's; only that the page did
    -- not refuse it.
    got := _pk_try(admin_a, r.call);
    PERFORM _pk_ok(format('%s: an administrator is not refused by the page [%s]', r.fn, left(got, 70)),
      got NOT LIKE 'ERR 42501%');
  END LOOP;

  PERFORM _pk_ok('reassign_fahrtenbuch_trip: an account with no company still hears about the company first',
    _pk_try('a0000000-0000-4000-8000-00000000000f',
            format($q$SELECT reassign_fahrtenbuch_trip(%L, %L, 'PK')::text$q$, trip_a, drv_a))
      LIKE 'ERR P0001%caller has no company%');
END $$;

-- ─── 4. the RPCs this slice deliberately did not change ─────────────────────

DO $$
DECLARE
  v_sig text;
BEGIN
  -- The three Gehaltsquittung RPCs already asked a page, and still do.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.confirm_salary_cash_payment(uuid, uuid, numeric, date, text)',
    'public.void_salary_cash_receipt(uuid, text)',
    'public.attach_salary_cash_receipt_signed_copy(uuid, text)'
  ]
  LOOP
    PERFORM _pk_ok(format('%s still asks current_role_permits(''salaries'', true)', v_sig),
      pg_get_functiondef(to_regprocedure(v_sig)) ~ 'current_role_permits\(\s*''salaries''\s*,\s*true\s*\)');
  END LOOP;

  -- The Abrechnung readers need no gate, and the reason is a fact rather than a
  -- judgement: they are SECURITY INVOKER, so the caller's own policies on
  -- income, receipts and cash_transactions answer them. If one ever became a
  -- definer it would need one, and this is where that shows up.
  FOREACH v_sig IN ARRAY ARRAY[
    'public.get_weekly_abrechnung(integer, integer)',
    'public.get_monthly_abrechnung(integer, integer)',
    'public.get_driver_weekly_abrechnung(text, integer, integer)',
    'public.get_driver_monthly_abrechnung(text, integer, integer)'
  ]
  LOOP
    IF to_regprocedure(v_sig) IS NOT NULL THEN
      PERFORM _pk_ok(format('%s is SECURITY INVOKER, so RLS answers for it', v_sig),
        NOT (SELECT p.prosecdef FROM pg_proc p WHERE p.oid = to_regprocedure(v_sig)));
    END IF;
  END LOOP;
END $$;

-- ─── 5. the shape, and the tables deliberately left alone ───────────────────

DO $$
DECLARE
  v_wrong text;
  v_n     int;
BEGIN
  -- Every newly gated table asks its page on every write command it has …
  SELECT string_agg(format('%s %s', p.tablename, p.cmd), ', ' ORDER BY p.tablename, p.cmd)
    INTO v_wrong
    FROM pg_policies p
    JOIN (VALUES
      ('car_driver_assignments','cars'), ('cash_transactions','cash-balance'),
      ('document_templates','documents'), ('company_planning_runs','documents'),
      ('company_planning_run_blocks','documents'), ('monthly_planning_manual_exceptions','documents'),
      ('planning_finalizations','documents'), ('planning_run_adjustments','documents'),
      ('historical_reconciliations','documents'), ('historical_block_adjustments','documents'),
      ('historical_driver_hour_targets','documents'), ('historical_payroll_targets','documents'),
      ('historical_time_adjustments','documents'), ('historical_wh_saved_plans','documents'),
      ('saved_stundennachweise','documents'), ('document_blocks','documents'),
      ('document_variables','documents'), ('historical_reconciliation_drivers','documents'),
      ('historical_reconciliation_results','documents'), ('historical_reconciliation_wh_drivers','documents'),
      ('fahrtenbuch_imports','documents'), ('fahrtenbuch_trips','documents'),
      ('fahrtenbuch_assignment_audit','documents')
    ) AS w(tbl, page) ON w.tbl = p.tablename
   WHERE p.schemaname = 'public'
     AND p.cmd IN ('INSERT', 'UPDATE', 'DELETE')
     -- the two DELETEs that are the administrator's are the exception
     AND NOT (p.cmd = 'DELETE' AND p.tablename IN ('fahrtenbuch_imports', 'fahrtenbuch_trips'))
     AND (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, ''))
         !~ ('current_role_permits\(''' || w.page || '''');
  PERFORM _pk_ok(format('shape: every write policy of the newly gated tables asks its page [%s]',
                        coalesce(v_wrong, 'none')),
    v_wrong IS NULL);

  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'public'
     AND policyname IN ('fahrtenbuch_imports_delete', 'fahrtenbuch_trips_delete')
     AND qual ~ 'is_company_admin\(\)' AND qual !~ 'current_role_permits';
  PERFORM _pk_ok('shape: deleting an import or a trip is still the administrator''s alone', v_n = 2);

  PERFORM _pk_ok('shape: fahrtenbuch_trips still has no UPDATE policy — every mutable field is an RPC''s',
    NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public' AND tablename = 'fahrtenbuch_trips' AND cmd = 'UPDATE'));

  -- The eleven objects that were gated before this slice still are. A release
  -- that loses one of them fails here even if it never touched slice C.
  SELECT string_agg(format('%s %s', p.tablename, p.cmd), ', ' ORDER BY p.tablename, p.cmd)
    INTO v_wrong
    FROM pg_policies p
    JOIN (VALUES
      ('cars','cars'), ('documents','documents'), ('driver_notes','notes'), ('drivers','drivers'),
      ('fixed_costs','fixed-costs'), ('income','income'), ('receipts','receipts'),
      ('salaries','salaries'), ('salary_payments','salaries'), ('werkstatt_checks','werkstatt')
    ) AS w(tbl, page) ON w.tbl = p.tablename
   WHERE p.schemaname = 'public'
     AND p.cmd IN ('INSERT', 'UPDATE', 'DELETE')
     -- drivers DELETE left this list on 27.11.2026 (20261127130000): it asks the
     -- administrator now, and the next pin says so instead of letting it go
     -- unchecked.
     AND NOT (p.tablename = 'drivers' AND p.cmd = 'DELETE')
     AND (coalesce(p.qual, '') || ' ' || coalesce(p.with_check, ''))
         !~ ('current_role_permits\(''' || w.page || '''');
  PERFORM _pk_ok(format('shape: the ten tables gated by 20260910120000 are still gated [%s]',
                        coalesce(v_wrong, 'none')),
    v_wrong IS NULL);

  PERFORM _pk_ok('shape: deleting a driver asks for an administrator and no page (20261127130000)',
    EXISTS (SELECT 1 FROM pg_policies
             WHERE schemaname = 'public' AND tablename = 'drivers' AND cmd = 'DELETE'
               AND qual ~ 'is_company_admin\(\)' AND qual !~ 'current_role_permits'));

  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects'
     AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ~ 'current_role_permits\(''salaries''';
  PERFORM _pk_ok(format('shape: the salary-receipts bucket still asks the salaries page [%s policies]', v_n),
    v_n > 0);

  -- The four the slice deliberately did not gate, each for its own reason.
  SELECT count(*) INTO v_n FROM pg_policies
   WHERE schemaname = 'public' AND tablename = 'notification_settings'
     AND cmd IN ('INSERT', 'UPDATE')
     AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ~ 'is_company_admin\(\)';
  PERFORM _pk_ok('left alone: notification_settings asks for an administrator, which is stricter than a page', v_n = 2);

  PERFORM _pk_ok('left alone: cash_movements and salary_cash_receipts carry no write policy to gate',
    NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public'
                   AND tablename IN ('cash_movements', 'salary_cash_receipts')
                   AND cmd <> 'SELECT'));
  PERFORM _pk_ok('left alone: …and no client role holds a write privilege on them anyway',
    NOT has_table_privilege('authenticated', 'public.cash_movements', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.salary_cash_receipts', 'INSERT'));

  -- 20261224130000: written by the three income_invoice functions alone, which
  -- ask page 'income' (issue) or is_company_admin() (cancel, start number).
  PERFORM _pk_ok('left alone: the Umsatzrechnung tables carry no write policy to gate',
    NOT EXISTS (SELECT 1 FROM pg_policies
                 WHERE schemaname = 'public'
                   AND tablename IN ('income_invoice_series', 'income_invoice_documents', 'income_invoices')
                   AND cmd <> 'SELECT'));
  PERFORM _pk_ok('left alone: …and no client role holds a write privilege on them',
    NOT has_table_privilege('authenticated', 'public.income_invoices', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.income_invoice_documents', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.income_invoice_series', 'UPDATE'));

  PERFORM _pk_ok('left alone: document_counters is out of every client role''s reach',
    NOT has_table_privilege('anon', 'public.document_counters', 'SELECT')
    AND NOT has_table_privilege('authenticated', 'public.document_counters', 'SELECT'));
END $$;

-- ─── 6. nobody's role definition was edited ─────────────────────────────────
--
-- The migration creates no page key and writes no role_permissions row; its own
-- self-check 6 proves that by digest across the file. What this section states
-- is the consequence the pull request claims: the four system roles hold, on
-- the three pages this slice uses, exactly what 20260302065621 seeded. If that
-- ever changes, the cells in matrix.sql and the probes in section 1 move with
-- it, and this is the line that says so.

DO $$
DECLARE
  v_wrong text;
BEGIN
  SELECT string_agg(format('%s/%s view=%s edit=%s', w.role_name, w.page_key, rp.can_view, rp.can_edit), ', ')
    INTO v_wrong
    FROM (VALUES
      ('admin',      'documents',    true,  true),
      ('supervisor', 'documents',    true,  true),
      ('editor',     'documents',    true,  false),
      ('viewer',     'documents',    true,  false),
      ('admin',      'cash-balance', true,  true),
      ('supervisor', 'cash-balance', true,  true),
      ('editor',     'cash-balance', true,  true),
      ('viewer',     'cash-balance', true,  false),
      ('admin',      'cars',         true,  true),
      ('supervisor', 'cars',         true,  true),
      ('editor',     'cars',         true,  true),
      ('viewer',     'cars',         true,  false)
    ) AS w(role_name, page_key, want_view, want_edit)
    JOIN public.roles ro
      ON ro.name = w.role_name AND ro.company_id IS NULL AND ro.is_system
    JOIN public.role_permissions rp
      ON rp.role_id = ro.id AND rp.page_key = w.page_key
   WHERE rp.can_view IS DISTINCT FROM w.want_view
      OR rp.can_edit IS DISTINCT FROM w.want_edit;
  PERFORM _pk_ok(format('seeds: the four system roles hold what they always held on documents, cash-balance and cars [%s]',
                        coalesce(v_wrong, 'unchanged')),
    v_wrong IS NULL);

  -- And the mapping introduced no key: every page a policy names is one of the
  -- sixteen the Rollen screen offers, so no role can hold a right nothing shows
  -- — and no role can lose one to a key the screen drops when it saves.
  SELECT string_agg(DISTINCT m.parts[1], ', ')
    INTO v_wrong
    FROM pg_policies p
    CROSS JOIN LATERAL regexp_matches(coalesce(p.qual, '') || ' ' || coalesce(p.with_check, ''),
                                      'current_role_permits\(''([a-z-]+)''', 'g') AS m(parts)
   WHERE p.schemaname IN ('public', 'storage')
     AND m.parts[1] NOT IN ('accounting','cars','cash-balance','documents','drivers','fixed-costs',
                            'income','notes','overview','receipts','roles','salaries','settings',
                            'statistics','users','werkstatt');
  PERFORM _pk_ok(format('seeds: no policy names a page outside the sixteen the Rollen screen offers [%s]',
                        coalesce(v_wrong, 'none')),
    v_wrong IS NULL);
END $$;

-- ─── 7. company_settings.notification_email (20261015100000) ────────────────
--
-- The address the company's own mail is sent to. It lives on a table whose
-- policies this migration did not touch, so what is claimed is exactly that:
-- the existing administrator gate covers the new column, an editor and a viewer
-- are refused, another company's row is out of reach, and the CHECK admits NULL
-- and an address and refuses an empty string, because NULL is the one
-- representation of "not set". The support-session record of a write to the
-- column is in support-write-audit.sql, beside the other company_settings writes.

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor  constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer  constant uuid := 'a0000000-0000-4000-8000-000000000003';
  admin_b constant uuid := 'b0000000-0000-4000-8000-000000000001';
  v_set   text := format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L',
                         'buero@firma.example', co_a);
BEGIN
  PERFORM _pk_ok('notification address: the company administrator writes it',
    _pk_try(admin_a, v_set) = 'rows 1');
  PERFORM _pk_ok('notification address: …and clears it back to NULL',
    _pk_try(admin_a, format('UPDATE company_settings SET notification_email = NULL WHERE company_id = %L', co_a)) = 'rows 1');
  PERFORM _pk_ok('notification address: an editor may not write it',
    _pk_try(editor, v_set) = 'rows 0');
  PERFORM _pk_ok('notification address: a viewer may not write it',
    _pk_try(viewer, v_set) = 'rows 0');
  PERFORM _pk_ok('notification address: an editor may not create the row by upsert either',
    _pk_try(editor, format('INSERT INTO company_settings (company_id, notification_email) VALUES (%L, %L) ON CONFLICT (company_id) DO UPDATE SET notification_email = EXCLUDED.notification_email',
                           co_a, 'buero@firma.example')) LIKE 'ERR 42501%');
  PERFORM _pk_ok('notification address: an editor and a viewer still read it',
    _pk_try(editor, format('SELECT count(*)::text FROM company_settings WHERE company_id = %L', co_a)) = '1'
    AND _pk_try(viewer, format('SELECT count(*)::text FROM company_settings WHERE company_id = %L', co_a)) = '1');

  PERFORM _pk_ok('notification address: another company''s administrator reaches nothing of company A',
    _pk_try(admin_b, v_set) = 'rows 0');
  PERFORM _pk_ok('notification address: …nor can company A''s administrator write company B''s row',
    _pk_try(admin_a, format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L',
                            'buero@firma.example', co_b)) = 'rows 0');
  PERFORM _pk_ok('notification address: company B''s row is still unset after all of the above',
    (SELECT notification_email IS NULL FROM company_settings WHERE company_id = co_b)
    AND (SELECT notification_email IS NULL FROM company_settings WHERE company_id = co_a));

  PERFORM _pk_ok('notification address: the CHECK refuses an empty string, so NULL is the only "not set"',
    _pk_try(admin_a, format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L', '', co_a)) LIKE 'ERR 23514%');
  PERFORM _pk_ok('notification address: the CHECK refuses text with no @',
    _pk_try(admin_a, format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L', 'kein-at.de', co_a)) LIKE 'ERR 23514%');
  PERFORM _pk_ok('notification address: the CHECK refuses two @ and whitespace',
    _pk_try(admin_a, format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L', 'a@@b.de', co_a)) LIKE 'ERR 23514%'
    AND _pk_try(admin_a, format('UPDATE company_settings SET notification_email = %L WHERE company_id = %L', 'a b@c.de', co_a)) LIKE 'ERR 23514%');

  PERFORM _pk_ok('notification address: the policies on company_settings are still exactly the four',
    (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'company_settings') = 4);

  -- The recipient rule is written TWICE -- once in notification-recipients.ts,
  -- which decides who is actually mailed, and once in SQL inside
  -- abrechnung_schedule_preview, which is what the settings card SHOWS. The
  -- migration's self-check only asserts that the body names the two columns;
  -- a body that names them and still answers the old way would pass it. These
  -- two probes assert the ANSWER, so the screen cannot promise one thing while
  -- the job does another.
  -- Two probes on what the settings card SHOWS, because the recipient rule is
  -- written twice: once in notification-recipients.ts, which decides who is
  -- mailed, and once in SQL inside abrechnung_schedule_preview. The migration's
  -- self-check only asserts that the body NAMES the two columns; a body that
  -- names them and still answers the old way would pass it.
  --
  -- The block seeds both rows it depends on, as the owner. The first version of
  -- these probes assumed they were there: company_settings had no row for this
  -- company, so the UPDATE matched nothing, and with no schedule row the
  -- preview answers `schedule: null` with every count at zero. Both times the
  -- probe measured its own missing fixture rather than the product.
  INSERT INTO company_settings (company_id) VALUES (co_a) ON CONFLICT (company_id) DO NOTHING;
  INSERT INTO abrechnung_schedules (company_id, manager_summary_enabled, weekday, send_time)
  VALUES (co_a, true, 1, '08:00')
  ON CONFLICT (company_id) DO UPDATE SET manager_summary_enabled = true;

  UPDATE company_settings SET notification_email = NULL WHERE company_id = co_a;
  PERFORM _pk_ok('notification address: with none set the preview does not claim an address',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_address'$q$) = 'false');

  UPDATE company_settings SET notification_email = 'buero@firma.example' WHERE company_id = co_a;
  PERFORM _pk_ok('notification address: with one set the preview says so',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_address'$q$) = 'true');
  PERFORM _pk_ok('notification address: …and it names exactly one recipient, not the administrators',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_recipients'$q$) = '1');
  UPDATE company_settings SET notification_email = NULL WHERE company_id = co_a;
END $$;

-- ─── per-kind notification recipients (20261015140000) ─────────────────────
--
-- A company table with an ADMINISTRATOR gate, not a page: deciding who receives
-- the company's mail is configuration like notification_settings. Probed with
-- the administrator (may), an editor and a viewer (may not, on all three
-- writes, while all of them READ: SELECT is never gated by a role), another
-- company's administrator, and the constraints the policies do not express.

DO $$
DECLARE
  co_a    constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  co_b    constant uuid := 'c0000000-0000-4000-8000-00000000000b';
  admin_a constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor  constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer  constant uuid := 'a0000000-0000-4000-8000-000000000003';
  admin_b constant uuid := 'b0000000-0000-4000-8000-000000000001';
  v_ins   text := format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)',
                         co_a, 'manager_summary', 'chef@firma.example');
  v_id    uuid;
BEGIN
  PERFORM _pk_ok('recipients: the administrator adds an address',
    _pk_try(admin_a, v_ins) = 'rows 1');
  PERFORM _pk_ok('recipients: an editor may not add one',
    _pk_try(editor, v_ins) LIKE 'ERR 42501%');
  PERFORM _pk_ok('recipients: a viewer may not add one',
    _pk_try(viewer, v_ins) LIKE 'ERR 42501%');
  PERFORM _pk_ok('recipients: company B''s administrator may not add one for company A',
    _pk_try(admin_b, v_ins) LIKE 'ERR 42501%');

  INSERT INTO notification_recipients (company_id, notification_type, email)
  VALUES (co_a, 'tuev_abgelaufen', 'tuev@firma.example') RETURNING id INTO v_id;
  INSERT INTO notification_recipients (company_id, notification_type, email)
  VALUES (co_b, 'tuev_abgelaufen', 'b@firma.example');

  PERFORM _pk_ok('recipients: an editor and a viewer still READ the company''s rows, the administrator too',
    _pk_try(editor, format('SELECT count(*)::text FROM notification_recipients WHERE company_id = %L', co_a)) = '1'
    AND _pk_try(viewer, format('SELECT count(*)::text FROM notification_recipients WHERE company_id = %L', co_a)) = '1'
    AND _pk_try(admin_a, format('SELECT count(*)::text FROM notification_recipients WHERE company_id = %L', co_a)) = '1');
  PERFORM _pk_ok('recipients: nobody reads another company''s rows',
    _pk_try(admin_a, format('SELECT count(*)::text FROM notification_recipients WHERE company_id = %L', co_b)) = '0'
    AND _pk_try(admin_b, format('SELECT count(*)::text FROM notification_recipients WHERE company_id = %L', co_a)) = '0');

  PERFORM _pk_ok('recipients: the administrator changes an address',
    _pk_try(admin_a, format('UPDATE notification_recipients SET email = %L WHERE id = %L', 'neu@firma.example', v_id)) = 'rows 1');
  PERFORM _pk_ok('recipients: an editor and a viewer change nothing',
    _pk_try(editor, format('UPDATE notification_recipients SET email = %L WHERE id = %L', 'neu@firma.example', v_id)) = 'rows 0'
    AND _pk_try(viewer, format('UPDATE notification_recipients SET email = %L WHERE id = %L', 'neu@firma.example', v_id)) = 'rows 0');
  PERFORM _pk_ok('recipients: an editor and a viewer delete nothing',
    _pk_try(editor, format('DELETE FROM notification_recipients WHERE id = %L', v_id)) = 'rows 0'
    AND _pk_try(viewer, format('DELETE FROM notification_recipients WHERE id = %L', v_id)) = 'rows 0');
  PERFORM _pk_ok('recipients: another company''s administrator changes and deletes nothing',
    _pk_try(admin_b, format('UPDATE notification_recipients SET email = %L WHERE id = %L', 'neu@firma.example', v_id)) = 'rows 0'
    AND _pk_try(admin_b, format('DELETE FROM notification_recipients WHERE id = %L', v_id)) = 'rows 0');
  PERFORM _pk_ok('recipients: the administrator may not move a row to company B',
    _pk_try(admin_a, format('UPDATE notification_recipients SET company_id = %L WHERE id = %L', co_b, v_id)) LIKE 'ERR 42501%');
  PERFORM _pk_ok('recipients: the administrator deletes an address',
    _pk_try(admin_a, format('DELETE FROM notification_recipients WHERE id = %L', v_id)) = 'rows 1');

  PERFORM _pk_ok('recipients: anon holds nothing on the table',
    NOT has_table_privilege('anon', 'public.notification_recipients', 'SELECT,INSERT,UPDATE,DELETE'));

  -- What the policies do not say.
  PERFORM _pk_ok('recipients: the CHECK refuses an unknown kind',
    _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)',
                            co_a, 'driver_abrechnung', 'x@firma.example')) LIKE 'ERR 23514%');
  PERFORM _pk_ok('recipients: the CHECK refuses a malformed address, an empty one and two @',
    _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'manager_summary', 'kein-at.de')) LIKE 'ERR 23514%'
    AND _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'manager_summary', '')) LIKE 'ERR 23514%'
    AND _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'manager_summary', 'a@@b.de')) LIKE 'ERR 23514%');

  -- The probes roll back, so seed one row as the owner for the duplicate checks.
  INSERT INTO notification_recipients (company_id, notification_type, email)
  VALUES (co_a, 'manager_summary', 'chef@firma.example');
  PERFORM _pk_ok('recipients: the same mailbox twice for one kind is refused, whatever its case',
    _pk_try(admin_a, v_ins) LIKE 'ERR 23505%'
    AND _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'manager_summary', 'CHEF@Firma.example')) LIKE 'ERR 23505%');
  PERFORM _pk_ok('recipients: …but the same mailbox for another kind is fine',
    _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'tuev_bald_ablaufend', 'chef@firma.example')) = 'rows 1');
  PERFORM _pk_ok('recipients: surrounding whitespace is trimmed before the CHECK, not refused',
    _pk_try(admin_a, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)', co_a, 'tuev_abgelaufen', '  spaces@firma.example ')) = 'rows 1');

  -- The cap, seeded as the owner so RLS is out of the way; the trigger is the subject.
  INSERT INTO notification_recipients (company_id, notification_type, email)
  SELECT co_b, 'tuev_bald_ablaufend', 'cap' || g || '@firma.example' FROM generate_series(1, 10) g;
  PERFORM _pk_ok('recipients: an eleventh address for one kind is refused',
    _pk_try(admin_b, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)',
                            co_b, 'tuev_bald_ablaufend', 'cap11@firma.example')) LIKE 'ERR 23514%at most 10%');
  PERFORM _pk_ok('recipients: …while another kind of the same company still takes one',
    _pk_try(admin_b, format('INSERT INTO notification_recipients (company_id, notification_type, email) VALUES (%L, %L, %L)',
                            co_b, 'tuev_abgelaufen', 'cap11@firma.example')) = 'rows 1');

  -- The preview restates the rule in SQL, and the list is its first step.
  INSERT INTO company_settings (company_id) VALUES (co_a) ON CONFLICT (company_id) DO NOTHING;
  INSERT INTO abrechnung_schedules (company_id, manager_summary_enabled, weekday, send_time)
  VALUES (co_a, true, 1, '08:00')
  ON CONFLICT (company_id) DO UPDATE SET manager_summary_enabled = true;
  DELETE FROM notification_recipients WHERE company_id = co_a;
  UPDATE company_settings SET notification_email = 'buero@firma.example' WHERE company_id = co_a;
  PERFORM _pk_ok('recipients: with no list the preview still says "the single address"',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_address'$q$) = 'true'
    AND _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_list'$q$) = 'false'
    AND _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_recipients'$q$) = '1');
  INSERT INTO notification_recipients (company_id, notification_type, email)
  VALUES (co_a, 'manager_summary', 'eins@firma.example'), (co_a, 'manager_summary', 'zwei@firma.example'),
         (co_a, 'tuev_abgelaufen', 'nur-tuev@firma.example');
  PERFORM _pk_ok('recipients: with two listed for the summary the preview counts two and not the single address',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_list'$q$) = 'true'
    AND _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_via_address'$q$) = 'false'
    AND _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_recipients'$q$) = '2');
  DELETE FROM notification_recipients WHERE company_id = co_a AND notification_type = 'manager_summary';
  PERFORM _pk_ok('recipients: a list for ANOTHER kind does not change the summary''s count',
    _pk_try(admin_a, $q$SELECT abrechnung_schedule_preview('2026-09-28') ->> 'manager_recipients'$q$) = '1');
  UPDATE company_settings SET notification_email = NULL WHERE company_id = co_a;
END $$;

-- ─── 8. uber_import_undo (20261016120000) ───────────────────────────────────
--
-- Administrator only, and `current_role_permits` is not the gate: a supervisor
-- holds can_edit on every page and is refused all the same, which is the one
-- probe that tells the administrator gate from a page gate. Deleting is
-- uber-import-undo.sql's; this is who may ask.

DO $$
DECLARE
  admin_a      constant uuid := 'a0000000-0000-4000-8000-000000000001';
  supervisor_a constant uuid := 'a0000000-0000-4000-8000-000000000009';
  editor_a     constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a     constant uuid := 'a0000000-0000-4000-8000-000000000003';
  v_call       constant text := 'SELECT uber_import_undo(true) ->> ''ok''';
BEGIN
  PERFORM _pk_ok('undo import: the administrator may preview',
    _pk_try(admin_a, v_call) = 'true');
  PERFORM _pk_ok('undo import: a supervisor, who may edit every page, may not',
    _pk_try(supervisor_a, v_call) LIKE 'ERR 42501%');
  PERFORM _pk_ok('undo import: an editor may not',
    _pk_try(editor_a, v_call) LIKE 'ERR 42501%');
  PERFORM _pk_ok('undo import: a viewer may not',
    _pk_try(viewer_a, v_call) LIKE 'ERR 42501%');
  PERFORM _pk_ok('undo import: the supervisor''s real run is refused too, before the name is read',
    _pk_try(supervisor_a, 'SELECT uber_import_undo(false, ''Test A'', ''{"income":0,"drivers":0,"cars":0}''::jsonb)::text') LIKE 'ERR 42501%');
END $$;

-- ─── 9. driver_note_trips (20261206140000) ──────────────────────────────────
--
-- Page `notes`, the page driver_notes carries, plus the "as whom" term on INSERT
-- (created_by = auth.uid()). A role that may and a role that may not, on the read
-- and on all three writes. The editor holds can_edit on notes and the viewer does
-- not; a read is never gated by a role. Whether a role may is read out of
-- role_permissions, so the probe and the seed cannot drift.

DO $$
DECLARE
  co_a     constant uuid := 'c0000000-0000-4000-8000-00000000000a';
  admin_a  constant uuid := 'a0000000-0000-4000-8000-000000000001';
  editor_a constant uuid := 'a0000000-0000-4000-8000-000000000002';
  viewer_a constant uuid := 'a0000000-0000-4000-8000-000000000003';
  note_a   constant uuid := 'caaa0020-0000-4000-8000-00000000000a';
  link_a   constant uuid := 'caaa0021-0000-4000-8000-00000000000a';
  trip_a   constant uuid := 'caaa0008-0000-4000-8000-00000000000a';
  v_may_editor boolean;
  v_may_viewer boolean;
BEGIN
  INSERT INTO driver_notes (id, created_by, driver_id, note_text, company_id)
  VALUES (note_a, admin_a, 'd0000000-0000-4000-8000-00000000000a', 'pk note', co_a);
  INSERT INTO driver_note_trips (id, company_id, note_id, trip_id, created_by)
  VALUES (link_a, co_a, note_a, trip_a, admin_a);

  SELECT bool_or(rp.can_edit) FILTER (WHERE ro.name = 'editor'),
         bool_or(rp.can_edit) FILTER (WHERE ro.name = 'viewer')
    INTO v_may_editor, v_may_viewer
    FROM roles ro JOIN role_permissions rp ON rp.role_id = ro.id
   WHERE ro.company_id IS NULL AND ro.is_system AND rp.page_key = 'notes';
  PERFORM _pk_ok('driver_note_trips: the page is notes; the editor may edit it and the viewer may not',
    v_may_editor IS TRUE AND v_may_viewer IS NOT TRUE);

  PERFORM _pk_ok('driver_note_trips: the viewer reads the link (a read is never gated by a role)',
    _pk_try(viewer_a, 'SELECT count(*)::text FROM driver_note_trips') = '1');

  -- the editor, who may: a second trip is needed, so make one as the owner first
  INSERT INTO fahrtenbuch_trips (id, company_id, import_id, trip_date, start_time, end_time,
                                 original_driver_name, assigned_driver_name)
  VALUES ('caaa0022-0000-4000-8000-00000000000a', co_a, 'caaa0007-0000-4000-8000-00000000000a',
          DATE '2026-03-03', '08:00', '09:00', 'PK', 'PK');

  PERFORM _pk_ok('driver_note_trips: the editor, who may, links a trip as himself',
    _pk_try(editor_a, format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES (%L, %L, 'caaa0022-0000-4000-8000-00000000000a', %L)$q$, co_a, note_a, editor_a)) = 'rows 1');
  PERFORM _pk_ok('driver_note_trips: the viewer, who may not, is refused on INSERT (42501)',
    _pk_try(viewer_a, format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES (%L, %L, 'caaa0022-0000-4000-8000-00000000000a', %L)$q$, co_a, note_a, viewer_a)) LIKE 'ERR 42501%');
  PERFORM _pk_ok('driver_note_trips: the editor links as another account is refused (created_by = auth.uid())',
    _pk_try(editor_a, format($q$INSERT INTO driver_note_trips (company_id, note_id, trip_id, created_by)
      VALUES (%L, %L, 'caaa0022-0000-4000-8000-00000000000a', %L)$q$, co_a, note_a, admin_a)) LIKE 'ERR 42501%');

  PERFORM _pk_ok('driver_note_trips: the editor removes a link (UPDATE)',
    _pk_try(editor_a, format($q$UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'pk' WHERE id = %L$q$, link_a)) = 'rows 1');
  PERFORM _pk_ok('driver_note_trips: the viewer reaches no row to remove (rows 0, no error)',
    _pk_try(viewer_a, format($q$UPDATE driver_note_trips SET removed_at = now(), removed_reason = 'pk' WHERE id = %L$q$, link_a)) = 'rows 0');

  PERFORM _pk_ok('driver_note_trips: nobody deletes a link, the editor and the administrator included (no grant, no policy)',
    _pk_try(editor_a, format('DELETE FROM driver_note_trips WHERE id = %L', link_a)) LIKE 'ERR 42501%'
    AND _pk_try(admin_a, format('DELETE FROM driver_note_trips WHERE id = %L', link_a)) LIKE 'ERR 42501%');

  PERFORM _pk_ok('driver_note_trips: the shape is the notes page on INSERT and UPDATE',
    (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'public' AND tablename = 'driver_note_trips' AND cmd IN ('INSERT', 'UPDATE')
        AND (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ~ 'current_role_permits\(''notes''') = 2);
END $$;

ROLLBACK;
