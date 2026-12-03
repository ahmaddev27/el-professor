-- Panel phase 2, PR 2: the platform pauses or resumes one company's morning
-- Uber pull from the panel.
--
-- Since 20261130100000 every connected, active company is pulled every morning
-- with no switch of its own, and only the platform stops one: a
-- uber_pull_schedules row with enabled = false. Until now the only way to write
-- that row was psql as supabase_admin. This migration adds the panel's way:
--
--   public.platform_uber_pull_set_paused(p_company_id uuid, p_paused boolean, p_reason text)
--
-- It is plan 3.5's write-RPC shape, exactly (20260916130000, and
-- platform_company_set_module of 20261025120000 for the shape of a switch):
--
--   * VOLATILE and SECURITY DEFINER, EXECUTE for `authenticated` alone; anon and
--     the service role have no auth.uid() to be an actor.
--   * `app_private.platform_rpc_authorize('companies.lifecycle', …)` first. That
--     capability is held by owner AND support since 20261015150000 (decision D2,
--     answered 15.10.2026), so both may pause; billing and read_only are refused
--     with reason `denied` and a `denied` row, as every write RPC refuses.
--     Owner and support is the decision (D2, 15.10.2026, confirmed for this
--     lever 03.12.2026); the function asks the matrix and does not restate it.
--   * A required reason, non-empty after trimming and at most 500 characters,
--     the same rule as a support session's. It is stored in the audit row's
--     after_value as `operator_reason` (on success and on a refusal past the
--     argument check), because platform_rpc_record already writes a refusal's
--     code under `reason`. It is the operator's own text, and nothing else
--     here is.
--   * Exactly one row of its own per call, through platform_rpc_finish: `ok`
--     with the state before and after, `error` with the reason, or `denied`.
--   * Answers {success, reason, error}, and on success {paused}.
--
-- It touches no trigger and no policy, and it sets no marker and no setting.
-- uber_pull_schedules keeps both context triggers 20261015130000 put on it,
-- `refuse_read_only_context_write` and `record_support_write`, and
-- tests/rls/platform-contexts.sql section 14 keeps requiring them, with no
-- exception for this table. So the write is legitimate only inside an audited
-- SUPPORT session on that company, which the panel opens itself through
-- withCompanyWriteSession() with the fixed reason
-- 'Uber-Abruf pausieren oder fortsetzen' (src/lib/companyWriteSession.ts):
--
--   * no context:               record_support_write refuses (flag `none:`)
--   * a view context:           refuse_read_only_context_write refuses
--   * a support session on
--     another company:          record_support_write refuses
--   * a support session on the
--     company:                  the row is written and recorded
--
-- RECORDED TWICE, ON PURPOSE. A pause in a support session leaves two audit
-- rows: the support session's own row for the table write (category `support`,
-- action support_write.uber_pull_schedules.insert or .update, with the session
-- and its reason), and this function's row (category `write`, action
-- company.set_uber_pull_paused, with the state before and after and the
-- operator's reason). The first says the session changed a row; the second says
-- what the platform decided and why. Neither replaces the other.
--
-- HOW A TRIGGER'S REFUSAL BECOMES A REASON, AND WHY THAT WAY. The triggers
-- raise SQLSTATE P0001 with a HINT naming the refusal. The function wraps its
-- one write in a block that catches P0001 only, reads the HINT, and turns the
-- three known HINTs (support_session_required, support_session_other_company,
-- support_audit_unavailable) into a return value; any other P0001 is raised
-- again. Catching rolls back the block's subtransaction, so the row, the
-- trigger's own audit row and the flag the statement trigger armed (a
-- transaction-local setting, reverted with the subtransaction) all go. Only
-- then is this function's own `error` row written, outside the block. A return
-- value rather than letting the exception through, for two reasons: every
-- platform write RPC refuses by return value (plan 3.5), which is what
-- src/lib/platformRpc.ts turns into a German sentence; and a raised exception
-- would roll back this function's own row with it, leaving no record that a
-- platform account tried to change the pull outside a session.
--
-- Pausing a paused company, or resuming a running one, changes nothing and is
-- refused as `invalid_status` with its own sentence, before any write: the
-- button sends the opposite of the state the panel last read, so a second
-- operator's click on a stale card learns that the state already moved.
--
-- No row, or a row with enabled = true, is "pulled"; enabled = false is
-- "paused" (20261130100000). A pause of a company with no row inserts one; a
-- resume sets enabled = true and keeps the row. uber_pull_schedules_stamp sets
-- updated_by, updated_at and armed_at as it always has.
--
-- The supabase_admin line in HANDOFF.md stays the emergency path: an UPDATE
-- written by hand as the owner fires the same triggers with no subject, so it
-- is not refused and not recorded, as before.
--
-- Additive: one function and two comments. No SCHEMA_EPOCH, no edge function,
-- no host step.

CREATE OR REPLACE FUNCTION public.platform_uber_pull_set_paused(
  p_company_id uuid,
  p_paused     boolean,
  p_reason     text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  c_action     CONSTANT text    := 'company.set_uber_pull_paused';
  c_reason_max CONSTANT integer := 500;
  v_reason     text := btrim(p_reason);
  v_existed    boolean;
  v_was_paused boolean;
  v_row        public.uber_pull_schedules%ROWTYPE;
  v_hint       text;
  v_refusal    text;
BEGIN
  IF NOT app_private.platform_rpc_authorize('companies.lifecycle', 'write', c_action,
                                            p_company_id, 'company', p_company_id::text) THEN
    RETURN app_private.platform_rpc_response('denied');
  END IF;

  -- The reason's text is not copied into a refused call's row: it may be the
  -- very thing that is too long for the log.
  IF p_company_id IS NULL
     OR p_paused IS NULL
     OR v_reason IS NULL
     OR v_reason = ''
     OR length(v_reason) > c_reason_max
  THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'invalid', p_company_id,
             'company', p_company_id::text, NULL,
             jsonb_build_object('paused', p_paused, 'reason_length', length(v_reason)))
           || jsonb_build_object('error',
                'Ungültige Eingabe: Unternehmen, Zustand und ein Grund mit höchstens '
                '500 Zeichen sind erforderlich.');
  END IF;

  -- NO KEY UPDATE, never FOR UPDATE, as in platform_company_set_module.
  PERFORM 1 FROM public.companies WHERE id = p_company_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'not_found', NULL,
             'company', p_company_id::text, NULL, NULL);
  END IF;

  SELECT * INTO v_row
    FROM public.uber_pull_schedules
   WHERE company_id = p_company_id
     FOR NO KEY UPDATE;
  v_existed    := FOUND;
  v_was_paused := v_existed AND v_row.enabled IS NOT TRUE;

  IF v_was_paused = p_paused THEN
    RETURN app_private.platform_rpc_finish('write', c_action, 'invalid_status', p_company_id,
             'company', p_company_id::text,
             jsonb_build_object('paused', v_was_paused),
             jsonb_build_object('paused', p_paused, 'operator_reason', v_reason))
           || jsonb_build_object('error', CASE WHEN p_paused
                THEN 'Der Uber-Abruf dieses Unternehmens ist bereits pausiert.'
                ELSE 'Der Uber-Abruf dieses Unternehmens läuft bereits.' END);
  END IF;

  -- The one write. The context triggers on the table decide whether it may
  -- happen; see the header for why their refusal is caught here.
  BEGIN
    INSERT INTO public.uber_pull_schedules (company_id, enabled)
    VALUES (p_company_id, NOT p_paused)
        ON CONFLICT (company_id) DO UPDATE
           SET enabled = EXCLUDED.enabled
    RETURNING * INTO v_row;
  EXCEPTION WHEN SQLSTATE 'P0001' THEN
    GET STACKED DIAGNOSTICS v_hint = PG_EXCEPTION_HINT;
    IF v_hint IS NULL OR v_hint NOT IN ('support_session_required',
                                        'support_session_other_company',
                                        'support_audit_unavailable') THEN
      RAISE;
    END IF;
    v_refusal := v_hint;
  END;

  IF v_refusal IS NOT NULL THEN
    RETURN app_private.platform_rpc_finish('write', c_action, v_refusal, p_company_id,
             'company', p_company_id::text,
             jsonb_build_object('paused', v_was_paused),
             jsonb_build_object('paused', p_paused, 'operator_reason', v_reason))
           || jsonb_build_object('error', CASE v_refusal
                WHEN 'support_session_required'
                  THEN 'Dafür ist eine offene Support-Sitzung für dieses Unternehmen nötig.'
                WHEN 'support_session_other_company'
                  THEN 'Die offene Support-Sitzung gilt einem anderen Unternehmen. Bitte zuerst die Sitzung beenden.'
                ELSE 'Die Änderung kann nicht protokolliert werden und wurde nicht ausgeführt.' END);
  END IF;

  RETURN app_private.platform_rpc_finish('write', c_action, NULL, p_company_id,
           'company', p_company_id::text,
           jsonb_build_object('paused', v_was_paused),
           jsonb_build_object('paused', v_row.enabled IS NOT TRUE, 'operator_reason', v_reason),
           jsonb_build_object('paused', v_row.enabled IS NOT TRUE));
END;
$$;

ALTER FUNCTION public.platform_uber_pull_set_paused(uuid, boolean, text) OWNER TO CURRENT_USER;
REVOKE ALL ON FUNCTION public.platform_uber_pull_set_paused(uuid, boolean, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.platform_uber_pull_set_paused(uuid, boolean, text) TO authenticated;

COMMENT ON FUNCTION public.platform_uber_pull_set_paused(uuid, boolean, text) IS
  'Pauses or resumes one company''s morning Uber pull (uber_pull_schedules.enabled), on '
  'companies.lifecycle, with a required reason and one audit row per call. The write '
  'succeeds only inside a support session on that company, because the table keeps '
  'both context triggers; a trigger''s refusal is answered as its HINT. Recorded twice '
  'on purpose: the session''s support_write row and this function''s own row.';

COMMENT ON TABLE public.uber_pull_schedules IS
  'A platform pause of the daily Uber pull, one row per company at most. Since 20261130100000 every connected, active company is pulled at 06:00 Europe/Berlin with no switch of its own; a row with enabled = false stops one company. No client writes it: the panel writes it through platform_uber_pull_set_paused inside a support session (20261203120010), and the database owner may still write it by hand. run_time and replace_corrections are read by nothing since 20261130100000.';

COMMENT ON COLUMN public.uber_pull_schedules.enabled IS
  'false pauses the daily pull for this company (platform only, through platform_uber_pull_set_paused). No row, or true, means pulled.';

-- ─── Self-check ─────────────────────────────────────────────────────────────

DO $$
DECLARE
  c_fn     CONSTANT regprocedure := 'public.platform_uber_pull_set_paused(uuid,boolean,text)'::regprocedure;
  c_action CONSTANT text := 'company.set_uber_pull_paused';
  v_src    text;
  v_wrong  text;
BEGIN
  -- 1. The shape every platform write RPC has.
  IF NOT (SELECT p.prosecdef AND p.provolatile = 'v' FROM pg_proc p WHERE p.oid = c_fn) THEN
    RAISE EXCEPTION '20261203120010 self-check 1: the lever is not a VOLATILE SECURITY DEFINER function';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(p.proconfig) c(setting)
                  WHERE p.oid = c_fn AND c.setting = 'search_path=pg_catalog, public') THEN
    RAISE EXCEPTION '20261203120010 self-check 1: the lever does not pin its search_path';
  END IF;

  -- 2. Signed-in callers only.
  IF has_function_privilege('anon', c_fn, 'EXECUTE')
     OR has_function_privilege('service_role', c_fn, 'EXECUTE')
     OR NOT has_function_privilege('authenticated', c_fn, 'EXECUTE') THEN
    RAISE EXCEPTION '20261203120010 self-check 2: EXECUTE must be authenticated''s alone';
  END IF;

  -- 3. The body asks the capability, catches only P0001 and raises anything
  --    else again, and sets no setting and switches no trigger off: the
  --    triggers on the table stay the boundary.
  SELECT regexp_replace(p.prosrc, '\s+', ' ', 'g') INTO v_src FROM pg_proc p WHERE p.oid = c_fn;
  IF strpos(v_src, 'app_private.platform_rpc_authorize(''companies.lifecycle'', ''write'', c_action,') = 0 THEN
    RAISE EXCEPTION '20261203120010 self-check 3: the lever does not ask companies.lifecycle first';
  END IF;
  IF strpos(v_src, 'EXCEPTION WHEN SQLSTATE ''P0001'' THEN') = 0 OR strpos(v_src, 'RAISE;') = 0
     OR v_src ~* 'WHEN\s+OTHERS' THEN
    RAISE EXCEPTION '20261203120010 self-check 3: the lever must catch P0001 alone and raise any other again';
  END IF;
  -- The HINTs it answers as a reason are exactly the triggers' three refusals,
  -- in one list, followed by the re-raise. A fourth HINT added here would turn
  -- some other trigger's refusal into a quiet answer.
  IF strpos(v_src, 'IF v_hint IS NULL OR v_hint NOT IN (''support_session_required'', '
                   '''support_session_other_company'', ''support_audit_unavailable'') THEN RAISE;') = 0
     OR (SELECT count(*) FROM regexp_matches(v_src, 'NOT\s+IN\s*\(', 'gi')) <> 1
     OR (SELECT array_agg(h ORDER BY h)
           FROM (SELECT btrim(x, ' ''') AS h
                   FROM regexp_split_to_table(
                          (regexp_match(v_src, 'v_hint NOT IN \(([^)]*)\)'))[1], ',') AS x) AS l)
        IS DISTINCT FROM ARRAY['support_audit_unavailable', 'support_session_other_company',
                               'support_session_required']::text[] THEN
    RAISE EXCEPTION '20261203120010 self-check 3: the lever must answer exactly the three trigger HINTs';
  END IF;
  IF v_src ~* '(set_config|session_replication_role|disable\s+trigger|alter\s+table|\mset\s+local\M)' THEN
    RAISE EXCEPTION '20261203120010 self-check 3: the lever sets a setting or touches a trigger';
  END IF;

  -- 4. 20261130100000's self-check 1 and 1b, restated: the client still writes
  --    no schedule, whatever role it holds. The lever is a definer; the table
  --    gains no policy and no grant.
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'public' AND tablename = 'uber_pull_schedules'
                AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')) THEN
    RAISE EXCEPTION '20261203120010 self-check 4: uber_pull_schedules has a write policy';
  END IF;
  IF has_table_privilege('authenticated', 'public.uber_pull_schedules', 'INSERT')
     OR has_table_privilege('authenticated', 'public.uber_pull_schedules', 'UPDATE')
     OR has_table_privilege('authenticated', 'public.uber_pull_schedules', 'DELETE')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'INSERT')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'UPDATE')
     OR has_table_privilege('anon', 'public.uber_pull_schedules', 'DELETE') THEN
    RAISE EXCEPTION '20261203120010 self-check 4: a client role may write uber_pull_schedules';
  END IF;

  -- 5. Both context triggers are still on the table, enabled, in their exact
  --    shape, pinned as 20261015130000 pins them: the statement-level refusal
  --    BEFORE INSERT OR UPDATE OR DELETE (tgtype 30), and the row-level record
  --    AFTER the same three events (tgtype 29) behind its WHEN gate on the
  --    support-write flag. A record trigger recreated without UPDATE fails here.
  SELECT string_agg(w.name, ', ') INTO v_wrong
    FROM (VALUES ('refuse_read_only_context_write', 'app_private.refuse_read_only_context_write'),
                 ('record_support_write',           'app_private.record_support_write')) AS w(name, fn)
   WHERE NOT EXISTS (
           SELECT 1 FROM pg_trigger t
            WHERE t.tgrelid = 'public.uber_pull_schedules'::regclass
              AND t.tgname = w.name
              AND t.tgfoid = to_regproc(w.fn)
              AND t.tgenabled IN ('O', 'A')
              AND NOT t.tgisinternal
              AND CASE w.name
                    WHEN 'refuse_read_only_context_write' THEN t.tgtype = 30
                    ELSE t.tgtype = 29
                         AND t.tgqual IS NOT NULL
                         AND pg_get_triggerdef(t.oid) ~ 'app_private\.support_write_context'
                  END);
  IF v_wrong IS NOT NULL THEN
    RAISE EXCEPTION '20261203120010 self-check 5: uber_pull_schedules lacks its context trigger(s): %', v_wrong;
  END IF;

  -- 6. The edge functions' door does not take this action: only the database
  --    writes it.
  IF EXISTS (SELECT 1 FROM app_private.platform_edge_audit_actions() a WHERE a.action = c_action) THEN
    RAISE EXCEPTION '20261203120010 self-check 6: platform_audit_record would accept %', c_action;
  END IF;

  -- 7. The capability is the matrix's, not a copy: companies.lifecycle is held
  --    by exactly owner and support. If D2 is ever re-answered, this line moves
  --    with the matrix, and the PR that moves it says so.
  IF (SELECT array_agg(m.role ORDER BY m.role)
        FROM app_private.platform_capability_matrix() m
       WHERE m.capability = 'companies.lifecycle') IS DISTINCT FROM ARRAY['owner', 'support']::text[] THEN
    RAISE EXCEPTION '20261203120010 self-check 7: companies.lifecycle is not held by exactly owner and support';
  END IF;

  RAISE NOTICE '20261203120010 self-check: passed';
END;
$$;
