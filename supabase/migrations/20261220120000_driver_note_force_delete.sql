-- 20261220120000_driver_note_force_delete.sql
--
-- Force-delete a driver note that still protects Fahrtenbuch trips, detaching
-- every live link first. The owner reversed the 06.12.2026 rule "a note with
-- protected trips cannot be deleted" on 20.12.2026 ("فك مع خيار حذف يعني سوي
-- الاتنين"): he asked for both a way to unlink every link at once (a plain
-- client bulk-remove through the permitted UPDATE path, which needs no
-- migration) and a way to delete such a note (this RPC).
--
-- Three rules this migration preserves, stated so a later change cannot lose
-- them by accident:
--
--   1. The Fahrtenbuch stays append-only and statutory. This RPC never
--      touches, re-times, reassigns or deletes a fahrtenbuch_trips row. It
--      soft-removes driver_note_trips links and deletes the driver_notes row;
--      the trips themselves are untouched, so the record a driver showed the
--      police is preserved exactly. The protected_trip_delete_wall on
--      fahrtenbuch_trips is not weakened and is never reached.
--
--   2. driver_note_trips stays soft-remove, one-way. The RPC removes links
--      through the SAME guarded UPDATE as the client (it sets removed_reason;
--      app_private.driver_note_trips_guard_update stamps removed_at = now() and
--      removed_by = auth.uid()), so the one-way invariant and the removal
--      record hold. It never reactivates a removed link, and it never disables
--      a trigger or uses session_replication_role to get past
--      driver_notes_keep_protected_trips: it removes the live links first,
--      which is exactly what makes that guard stand aside (0 live links), then
--      deletes the note.
--
--   3. The support-write audit trail stays. Both driver_notes and
--      driver_note_trips carry refuse_read_only_context_write and
--      record_support_write, so a view context is refused at the first write
--      (the whole transaction, archive row included, rolls back) and a support
--      session's rows are audited, exactly as an ordinary note delete is today.
--      This RPC adds no platform-context refusal of its own: the existing
--      triggers decide the context, which keeps it consistent with the plain
--      delete a support session may already perform on a note with no links.
--
-- Because the cascade from driver_notes hard-removes the now-removed link rows,
-- the removal record (which trips the note protected, who removed them, when,
-- why) would otherwise be lost. app_private.driver_note_delete_archive keeps
-- it, append-only and reachable by no API role, written before any write runs.

-- ─── 1. the archive ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS app_private.driver_note_delete_archive (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  note_id       uuid        NOT NULL,
  company_id    uuid        NOT NULL,
  deleted_by    uuid,
  delete_reason text        NOT NULL,
  note_row      jsonb       NOT NULL,
  link_rows     jsonb       NOT NULL,
  deleted_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE app_private.driver_note_delete_archive IS
  'The record a force-delete would otherwise destroy: the deleted driver note and the driver_note_trips links it carried, captured before the cascade. Append-only, reachable by no API role (no USAGE on app_private). 20261220120000.';

REVOKE ALL ON TABLE app_private.driver_note_delete_archive FROM PUBLIC, anon, authenticated, service_role;

-- Append-only: the only writer is the force-delete RPC's INSERT (as the table
-- owner). SECURITY INVOKER on purpose — as a definer its owner test would never
-- refuse. ENABLE ALWAYS so session_replication_role = replica does not skip it.
--
-- One DELETE is allowed, and only one: a company hard delete. The archive holds
-- a company's own note history and goes with the company, exactly as its
-- driver_notes do. platform_company_delete deletes the companies row first —
-- app_private.guard_company_hard_delete sets this transaction-local marker to
-- the deleting account's uid before any cascade runs — then purges every
-- company_id table with no foreign key, this archive among them. A non-empty
-- marker is set nowhere else, so it unambiguously means that purge is underway.
-- Every other DELETE, and every UPDATE or TRUNCATE, is still refused.
CREATE OR REPLACE FUNCTION app_private.driver_note_delete_archive_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND nullif(current_setting('app_private.company_hard_delete', true), '') IS NOT NULL THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'app_private.driver_note_delete_archive is append-only'
    USING ERRCODE = 'P0001';
END;
$$;

REVOKE ALL ON FUNCTION app_private.driver_note_delete_archive_append_only() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS driver_note_delete_archive_append_only ON app_private.driver_note_delete_archive;
CREATE TRIGGER driver_note_delete_archive_append_only
  BEFORE UPDATE OR DELETE OR TRUNCATE ON app_private.driver_note_delete_archive
  FOR EACH STATEMENT EXECUTE FUNCTION app_private.driver_note_delete_archive_append_only();
ALTER TABLE app_private.driver_note_delete_archive ENABLE ALWAYS TRIGGER driver_note_delete_archive_append_only;

-- ─── 2. the RPC ─────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.driver_note_force_delete(p_note_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_caller  uuid    := auth.uid();
  v_company uuid    := public.get_active_company_id();
  v_reason  text    := btrim(coalesce(p_reason, ''));
  v_note    public.driver_notes%ROWTYPE;
  v_removed integer := 0;
BEGIN
  -- Authorization. get_active_company_id() already answers NULL for a blocked
  -- company or account, and the open context's company for a company-less
  -- support account, so a suspended tenant is refused here and a support
  -- session is carried through to the write triggers below, which audit the
  -- rows (write context) or refuse the first write (view context).
  IF v_caller IS NULL OR v_company IS NULL
     OR NOT public.current_role_permits('notes', true) THEN
    RAISE EXCEPTION 'Keine Berechtigung.'
      USING ERRCODE = '42501', HINT = 'not_authorized';
  END IF;

  IF p_note_id IS NULL THEN
    RAISE EXCEPTION 'driver_note_force_delete: p_note_id is required'
      USING ERRCODE = '22023', HINT = 'note_id_required';
  END IF;

  IF char_length(v_reason) < 1 OR char_length(v_reason) > 500 THEN
    RAISE EXCEPTION 'driver_note_force_delete: p_reason must be 1..500 characters'
      USING ERRCODE = '22023', HINT = 'reason_length';
  END IF;

  -- One force-delete of a note at a time. FOR NO KEY UPDATE, never FOR UPDATE:
  -- driver_note_trips.note_id holds a key share on this row, and FOR UPDATE
  -- would deadlock against a concurrent link write.
  SELECT * INTO v_note
    FROM public.driver_notes
   WHERE id = p_note_id AND company_id = v_company
   FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Die Notiz wurde nicht gefunden.'
      USING ERRCODE = 'P0002', HINT = 'not_found';
  END IF;

  -- Preserve the record the cascade would destroy, before any write. The link
  -- rows are captured whole, live and already-removed alike, in created order.
  INSERT INTO app_private.driver_note_delete_archive
    (note_id, company_id, deleted_by, delete_reason, note_row, link_rows)
  SELECT
    v_note.id,
    v_note.company_id,
    v_caller,
    v_reason,
    to_jsonb(v_note),
    coalesce(
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.created_at)
         FROM public.driver_note_trips l
        WHERE l.note_id = v_note.id),
      '[]'::jsonb
    );

  -- Detach every live link through the guarded UPDATE: the guard stamps
  -- removed_at = now() and removed_by = auth.uid(); the reason is ours. This is
  -- what makes driver_notes_keep_protected_trips stand aside below. In a view
  -- support context refuse_read_only_context_write raises here and the whole
  -- transaction (archive row included) rolls back.
  UPDATE public.driver_note_trips
     SET removed_at = now(), removed_reason = v_reason
   WHERE note_id = v_note.id AND company_id = v_company AND removed_at IS NULL;
  GET DIAGNOSTICS v_removed = ROW_COUNT;

  -- Delete the note. The keep-protected-trips guard passes (0 live links), and
  -- the cascade hard-removes the now-removed link rows and the note's own
  -- children. No fahrtenbuch_trips row is touched.
  DELETE FROM public.driver_notes
   WHERE id = v_note.id AND company_id = v_company;

  RETURN jsonb_build_object(
    'success',       true,
    'note_id',       v_note.id,
    'links_removed', v_removed
  );
END;
$$;

COMMENT ON FUNCTION public.driver_note_force_delete(uuid, text) IS
  'Deletes a driver note and soft-removes every live driver_note_trips link it holds, in one transaction, archiving the note and its links first. The protected trips are left untouched. Caller must hold notes-edit in the active company; context is decided by the tenant write triggers. 20261220120000.';

REVOKE ALL ON FUNCTION public.driver_note_force_delete(uuid, text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.driver_note_force_delete(uuid, text) TO authenticated;

-- ─── 3. self-check ──────────────────────────────────────────────────────────

DO $check$
DECLARE
  v_oid oid := 'public.driver_note_force_delete(uuid, text)'::regprocedure;
  v_cfg text[];
BEGIN
  -- the RPC is SECURITY DEFINER with a pinned search_path
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = v_oid) THEN
    RAISE EXCEPTION 'driver_note_force_delete must be SECURITY DEFINER';
  END IF;
  SELECT proconfig INTO v_cfg FROM pg_proc WHERE oid = v_oid;
  IF v_cfg IS NULL OR NOT EXISTS (
    SELECT 1 FROM unnest(v_cfg) c WHERE c LIKE 'search_path=%'
  ) THEN
    RAISE EXCEPTION 'driver_note_force_delete must pin search_path';
  END IF;

  -- only authenticated may call it
  IF has_function_privilege('anon', v_oid, 'EXECUTE')
     OR has_function_privilege('service_role', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'driver_note_force_delete must not be executable by anon/service_role';
  END IF;
  IF NOT has_function_privilege('authenticated', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'driver_note_force_delete must be executable by authenticated';
  END IF;

  -- the archive is reachable by no API role
  IF has_table_privilege('anon', 'app_private.driver_note_delete_archive', 'INSERT')
     OR has_table_privilege('authenticated', 'app_private.driver_note_delete_archive', 'INSERT')
     OR has_table_privilege('service_role', 'app_private.driver_note_delete_archive', 'INSERT') THEN
    RAISE EXCEPTION 'driver_note_delete_archive must not be writable by an API role';
  END IF;

  -- the archive stays append-only, and the trigger fires under replica too
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
     WHERE tgrelid = 'app_private.driver_note_delete_archive'::regclass
       AND tgname = 'driver_note_delete_archive_append_only'
       AND tgenabled = 'A'
  ) THEN
    RAISE EXCEPTION 'driver_note_delete_archive_append_only must exist and be ENABLE ALWAYS';
  END IF;
END;
$check$;
