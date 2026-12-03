-- # Study mode for the simulator (FleetBook round 8, owner request 02.12.2026)
--
-- ## What this is
--
-- An opt-in study mode that calibrates the simulated fare tariff so the month's
-- total fares match a target Umsatz (revenue figure). This is for a study phase
-- of an Uber-like app to test whether higher per-ride prices would be accepted.
--
-- ## What it does
--
-- When `study_mode = true`:
--   1. The simulator first generates a month with the base tariff (normal behavior)
--   2. It computes a scale factor = target_umsatz_cents / simulated_fare_cents
--   3. It re-computes every ride's fare using the scaled tariff (same rides, same
--      km, same addresses, same driver hours — only fares change)
--   4. All output is labeled "STUDY MODE" with the scale factor in provenance
--
-- ## What it does NOT do
--
-- - Does not change driver hours, ride count, addresses, or km
-- - Does not make the output importable (still refused by findSimulationMarker)
-- - Does not affect normal calendar mode (which continues to show the gap)
-- - Does not book anything; the share is still computed on imported Umsatz
--
-- ## Access
--
-- Same as the base table: company administrator or platform write.
-- The study_mode toggle is only visible to company administrators in the UI.
--
-- ## Compatibility
--
-- New columns on an existing table. No existing behavior changes.
-- Does NOT bump deploy/SCHEMA_EPOCH.

ALTER TABLE public.company_simulation_settings
  ADD COLUMN IF NOT EXISTS study_mode boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS study_target_umsatz_cents integer NULL;

-- Shape constraint: study_mode requires a target; no target without study_mode
ALTER TABLE public.company_simulation_settings
  ADD CONSTRAINT company_simulation_settings_study_shape CHECK (
    (study_mode = false AND study_target_umsatz_cents IS NULL)
    OR (study_mode = true AND study_target_umsatz_cents IS NOT NULL AND study_target_umsatz_cents > 0)
  );

COMMENT ON COLUMN public.company_simulation_settings.study_mode IS
  'When true, the simulator calibrates fares to match study_target_umsatz_cents. '
  'The month is generated once with the base tariff, then fares are re-computed '
  'with a scaled tariff so total fares equal the target. Output is labeled '
  'STUDY MODE and is never importable (20261202...).';

COMMENT ON COLUMN public.company_simulation_settings.study_target_umsatz_cents IS
  'Target Umsatz in cents for study mode. Pre-filled from the last Uber pull '
  'sum of umsatz rows, editable by the company administrator.';

-- Update the table comment
COMMENT ON TABLE public.company_simulation_settings IS
  'The simulator''s company settings (FleetBook round 8): the share rate of '
  'section 5 (fixed 30..33 %, or a seeded draw per month or per day; NULL mode = '
  'not configured), whether a shift ends at the Betriebssitz (off by default), '
  'and an optional study mode that calibrates fares to a target Umsatz. '
  'The share''s meaning is not stored: it stays CONFIGURATION_REQUIRED (20261127200000).';

-- Self-check for the new columns (appended to the existing self-check logic)
DO $selfcheck$
DECLARE
  c_tbl constant text := 'company_simulation_settings';
BEGIN
  -- New columns exist
  -- Same shape as 20261127200000's check 6 (return_to_base): the default lives in
  -- pg_attrdef, so it is a LEFT JOIN, and a missing column (no row) reads as a
  -- failure through the COALESCE, never as a pass.
  IF COALESCE((SELECT a.attnotnull IS NOT TRUE OR pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM 'false'
                 FROM pg_attribute a
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = format('public.%I', c_tbl)::regclass AND a.attname = 'study_mode'), true) THEN
    RAISE EXCEPTION 'simulation settings study self-check: study_mode column missing or not NOT NULL DEFAULT false';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = format('public.%I', c_tbl)::regclass
                    AND a.attname = 'study_target_umsatz_cents' AND NOT a.attnotnull) THEN
    RAISE EXCEPTION 'simulation settings study self-check: study_target_umsatz_cents column missing';
  END IF;

  -- Shape constraint exists
  IF NOT EXISTS (SELECT 1 FROM pg_constraint k
                  WHERE k.conrelid = format('public.%I', c_tbl)::regclass
                    AND k.contype = 'c' AND k.conname = 'company_simulation_settings_study_shape') THEN
    RAISE EXCEPTION 'simulation settings study self-check: study_shape constraint missing';
  END IF;

  -- Constraint rejects study_mode=true without target
  BEGIN
    INSERT INTO public.company_simulation_settings (company_id, study_mode, study_target_umsatz_cents)
    VALUES (gen_random_uuid(), true, NULL);
    RAISE EXCEPTION 'simulation settings study self-check: study_mode=true without target was allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Constraint rejects target without study_mode
  BEGIN
    INSERT INTO public.company_simulation_settings (company_id, study_mode, study_target_umsatz_cents)
    VALUES (gen_random_uuid(), false, 10000);
    RAISE EXCEPTION 'simulation settings study self-check: target without study_mode was allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE NOTICE 'simulation settings study self-check: passed';
END $selfcheck$;