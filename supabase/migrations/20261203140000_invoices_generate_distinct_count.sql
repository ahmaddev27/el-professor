/*
  # platform_invoices_generate: a company named twice is one requested company

  Follow-up to 20261203100000 (panel R3, PR #446), from the steering review of
  03.12.2026. #446 was merged before the review's fixes reached it, so they
  come here; 20261203100000 is already applied on staging and is not edited.

  The audit row of a click carries `requested_companies`. It was
  `cardinality(p_company_ids)`, so a list naming one company twice counted it
  twice, while the loop answers it once and skips the second mention. It is
  now the number of distinct ids; NULL (a call over every active
  subscription) stays NULL.

  ## How

  One expression in the live body is replaced, read from the catalogue with
  pg_get_functiondef, the way 20260919160000 rewrote one assignment: the old
  expression must occur exactly once, and nothing else in the body moves.
  CREATE OR REPLACE keeps the owner and the grants; the self-check compares
  both with what they were before.

  ## Compatibility

  Backward compatible, **no SCHEMA_EPOCH bump**: the answer to the browser is
  unchanged, and only one number in the audit row differs, for a list that
  names a company twice, which the dialog never sends.
*/

DO $mig$
DECLARE
  v_proc    constant regprocedure := 'public.platform_invoices_generate(integer,integer,uuid[])'::regprocedure;
  v_old     constant text := '''requested_companies'',   cardinality(p_company_ids),';
  v_new_txt constant text :=
    '-- Distinct: a company named twice is one request, as the loop and the' || E'\n' ||
    '    -- skip above treat it. NULL is a call over every active subscription.' || E'\n' ||
    '    ''requested_companies'',   CASE WHEN p_company_ids IS NULL THEN NULL' || E'\n' ||
    '                                  ELSE (SELECT count(DISTINCT u.company_id)::integer' || E'\n' ||
    '                                          FROM unnest(p_company_ids) AS u(company_id)) END,';
  v_def     text;
  v_hits    integer;
  v_owner   oid;
  v_acl     aclitem[];
  v_after   record;
BEGIN
  SELECT p.proowner, p.proacl INTO v_owner, v_acl FROM pg_proc p WHERE p.oid = v_proc;
  v_def := pg_get_functiondef(v_proc);

  v_hits := (length(v_def) - length(replace(v_def, v_old, ''))) / length(v_old);
  IF v_hits <> 1 THEN
    RAISE EXCEPTION '20261203140000: % names its requested companies % times in the shape this migration recognises, expected exactly 1; read its body before changing this',
      v_proc, v_hits;
  END IF;

  EXECUTE replace(v_def, v_old, v_new_txt);

  -- Self-check: the count is distinct, the old count is gone, and the function
  -- kept its owner, its grants, SECURITY DEFINER and its pinned search_path.
  SELECT p.proowner, p.proacl, p.prosecdef, p.proconfig, p.provolatile, p.prosrc
    INTO v_after FROM pg_proc p WHERE p.oid = v_proc;
  IF position('count(DISTINCT u.company_id)' IN v_after.prosrc) = 0
     OR position('cardinality(p_company_ids)' IN v_after.prosrc) > 0 THEN
    RAISE EXCEPTION '20261203140000 self-check: % does not count distinct requested companies', v_proc;
  END IF;
  IF v_after.proowner IS DISTINCT FROM v_owner OR v_after.proacl IS DISTINCT FROM v_acl THEN
    RAISE EXCEPTION '20261203140000 self-check: % changed its owner or its grants', v_proc;
  END IF;
  IF NOT v_after.prosecdef OR v_after.provolatile <> 'v'
     OR NOT (v_after.proconfig @> ARRAY['search_path=pg_catalog, public']) THEN
    RAISE EXCEPTION '20261203140000 self-check: % is no longer SECURITY DEFINER, VOLATILE and search_path-pinned', v_proc;
  END IF;
  RAISE NOTICE '20261203140000: % counts distinct requested companies', v_proc;
END $mig$;
