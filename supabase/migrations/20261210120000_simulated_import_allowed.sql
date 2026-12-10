-- Allow generated workbooks through the normal Fahrtenbuch import flow again.
DROP TRIGGER IF EXISTS fahrtenbuch_imports_a_refuse_simulated_import
  ON public.fahrtenbuch_imports;

DROP FUNCTION IF EXISTS public.fahrtenbuch_imports_refuse_simulated_import();
