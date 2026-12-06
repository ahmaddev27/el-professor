/*
  A saved Stundennachweis records that it was mailed (brief of 06.12.2026,
  Part 2: "Per E-Mail an die Verwaltung senden").

  The edge function `send-document`, kind `stundennachweis`, mails the stored
  PDFs of one month to the company's administrators and then writes two columns
  on every row it sent:

    mailed_at               when the mail went out (the function's clock)
    mailed_recipient_count  how many administrators it reached, at least 1

  Additive and backward compatible: two nullable columns, no default, no
  rewrite of a row, no epoch bump. The previous release neither reads nor
  writes them; a rollback leaves them standing and unread.

  Written by the function only. The function writes with the service role;
  the browser's two writers of this table (the Monatsplanung save and the
  Stundennachweis page) never name either column and keep working unchanged,
  because the guard below compares a change, not a mention: an upsert that
  leaves both columns as they are passes, and an INSERT passes while both are
  NULL. What `anon` and `authenticated` may not do is set or change either
  column, so a record of a send cannot be forged or erased from the browser.
  The guard is SECURITY INVOKER so `current_user` is the API role; as a definer
  it would always be its owner and would refuse nobody (the wall of
  `20260920120000` states the same rule).

  The two columns belong together: both NULL (never mailed) or both set, and a
  count is never below 1 (the function records nothing when no administrator
  was reached). `IS NULL` on both sides keeps the pair rule from passing on a
  NULL comparison.

  A re-save of the sheet does not clear the record: the screen compares
  `mailed_at` with `generated_at`, the moment the Monatsplanung save made the
  PDF, and says "neu gespeichert nach dem Versand" when the sheet is newer than
  the mail. A trigger that cleared the record on a browser write would change
  what the Stundennachweis page's save does to a row, and that page is not
  touched by this slice.

  Kit: tests/rls/saved-stundennachweise-mailed.sql (who may write the columns,
  the pair rule, a mutation control).
*/

ALTER TABLE public.saved_stundennachweise
  ADD COLUMN IF NOT EXISTS mailed_at timestamptz,
  ADD COLUMN IF NOT EXISTS mailed_recipient_count integer;

ALTER TABLE public.saved_stundennachweise
  DROP CONSTRAINT IF EXISTS saved_stundennachweise_mailed_pair,
  ADD CONSTRAINT saved_stundennachweise_mailed_pair
    CHECK ((mailed_at IS NULL) = (mailed_recipient_count IS NULL)),
  DROP CONSTRAINT IF EXISTS saved_stundennachweise_mailed_count_positive,
  ADD CONSTRAINT saved_stundennachweise_mailed_count_positive
    CHECK (mailed_recipient_count IS NULL OR mailed_recipient_count >= 1);

COMMENT ON COLUMN public.saved_stundennachweise.mailed_at IS
  'When send-document (kind stundennachweis) last mailed this sheet''s stored PDF to the company''s administrators. Written by that function with the service role only; NULL = never mailed.';
COMMENT ON COLUMN public.saved_stundennachweise.mailed_recipient_count IS
  'How many administrators that mail reached (at least 1). Set together with mailed_at, by the same function only.';

CREATE OR REPLACE FUNCTION public.saved_stundennachweise_mailed_by_function()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  -- The roles a browser request runs as. The service role (send-document) and a
  -- SECURITY DEFINER function, which runs as its owner, are not on the list.
  c_browser_roles CONSTANT text[] := ARRAY['anon', 'authenticated'];
BEGIN
  IF NOT (current_user::text = ANY (c_browser_roles)) THEN
    RETURN NEW;
  END IF;

  IF (TG_OP = 'INSERT' AND (NEW.mailed_at IS NOT NULL OR NEW.mailed_recipient_count IS NOT NULL))
     OR (TG_OP = 'UPDATE' AND (NEW.mailed_at IS DISTINCT FROM OLD.mailed_at
                               OR NEW.mailed_recipient_count IS DISTINCT FROM OLD.mailed_recipient_count)) THEN
    RAISE EXCEPTION 'saved_stundennachweise: mailed_at and mailed_recipient_count are written by send-document only'
      USING ERRCODE = '42501',
            HINT = 'stundennachweis_mailed_by_function';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS saved_stundennachweise_mailed_by_function ON public.saved_stundennachweise;
CREATE TRIGGER saved_stundennachweise_mailed_by_function
  BEFORE INSERT OR UPDATE ON public.saved_stundennachweise
  FOR EACH ROW EXECUTE FUNCTION public.saved_stundennachweise_mailed_by_function();
ALTER TABLE public.saved_stundennachweise ENABLE ALWAYS TRIGGER saved_stundennachweise_mailed_by_function;

REVOKE ALL ON FUNCTION public.saved_stundennachweise_mailed_by_function() FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.saved_stundennachweise_mailed_by_function() IS
  'Refuses a change of saved_stundennachweise.mailed_at / mailed_recipient_count made as anon or authenticated (42501, HINT stundennachweis_mailed_by_function). SECURITY INVOKER on purpose: current_user must be the caller.';

DO $selfcheck$
DECLARE
  v_fn  regprocedure := to_regprocedure('public.saved_stundennachweise_mailed_by_function()');
  v_got text;
BEGIN
  -- 1. The two columns: types, nullable, no default.
  -- The booleans are cast to text: format('%s') prints a boolean as t / f,
  -- the cast as true / false, and the comparison below spells it out.
  SELECT string_agg(format('%s %s null=%s default=%s', a.attname, format_type(a.atttypid, a.atttypmod),
                           (NOT a.attnotnull)::text, a.atthasdef::text), '; ' ORDER BY a.attname)
    INTO v_got
    FROM pg_attribute a
   WHERE a.attrelid = 'public.saved_stundennachweise'::regclass
     AND a.attname IN ('mailed_at', 'mailed_recipient_count') AND NOT a.attisdropped;
  IF v_got IS DISTINCT FROM 'mailed_at timestamp with time zone null=true default=false; mailed_recipient_count integer null=true default=false' THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 1: the columns are not two nullable columns without a default: %', v_got;
  END IF;

  -- 2. Both constraints exist and are validated.
  SELECT string_agg(c.conname || ':' || c.convalidated::text, ',' ORDER BY c.conname) INTO v_got
    FROM pg_constraint c
   WHERE c.conrelid = 'public.saved_stundennachweise'::regclass
     AND c.conname IN ('saved_stundennachweise_mailed_pair', 'saved_stundennachweise_mailed_count_positive');
  IF v_got IS DISTINCT FROM 'saved_stundennachweise_mailed_count_positive:true,saved_stundennachweise_mailed_pair:true' THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 2: the pair and count constraints are missing: %', v_got;
  END IF;

  -- 3. The guard: SECURITY INVOKER, search_path pinned, executable by no API
  --    role, and naming no confined schema (it runs as the browser's role).
  IF v_fn IS NULL THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 3: the guard function is missing';
  END IF;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = v_fn) THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 3: the guard is SECURITY DEFINER, so current_user would always be its owner';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p, unnest(coalesce(p.proconfig, '{}'::text[])) c(setting)
                  WHERE p.oid = v_fn AND c.setting LIKE 'search_path=%') THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 3: the guard has no pinned search_path';
  END IF;
  IF has_function_privilege('anon', v_fn, 'EXECUTE')
     OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
     OR has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 3: an API role may execute the guard';
  END IF;
  IF (SELECT prosrc FROM pg_proc WHERE oid = v_fn) ~ 'app_private\.' THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 3: the guard names app_private, which the browser''s role cannot use';
  END IF;

  -- 4. The trigger: BEFORE INSERT OR UPDATE, per row, enabled ALWAYS.
  SELECT format('%s/%s', t.tgtype, t.tgenabled) INTO v_got
    FROM pg_trigger t
   WHERE t.tgrelid = 'public.saved_stundennachweise'::regclass
     AND t.tgname = 'saved_stundennachweise_mailed_by_function'
     AND t.tgfoid = v_fn;
  -- tgtype 23 = ROW (1) | BEFORE (2) | INSERT (4) | UPDATE (16)
  IF v_got IS DISTINCT FROM '23/A' THEN
    RAISE EXCEPTION 'saved_stundennachweise mailed self-check 4: the trigger is not BEFORE INSERT OR UPDATE FOR EACH ROW, enabled ALWAYS: %', v_got;
  END IF;
END
$selfcheck$;
