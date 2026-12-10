-- The old import-refusal trigger was removed; normal RLS remains in force.
\set ON_ERROR_STOP on
BEGIN;
CREATE OR REPLACE FUNCTION _sx_ok(p_desc text, p_ok boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF p_ok IS NOT TRUE THEN RAISE EXCEPTION 'simulated-import-allowed: FAIL - %', p_desc; END IF;
  RAISE NOTICE 'simulated-import-allowed: ok - %', p_desc;
END $$;
DO $$
BEGIN
  PERFORM _sx_ok('the old trigger function is absent',
    to_regprocedure('public.fahrtenbuch_imports_refuse_simulated_import()') IS NULL);
  PERFORM _sx_ok('the old import refusal trigger is absent',
    NOT EXISTS (SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'public.fahrtenbuch_imports'::regclass
        AND tgname = 'fahrtenbuch_imports_a_refuse_simulated_import'));
END $$;
ROLLBACK;
