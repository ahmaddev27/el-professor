-- drivers.planning_full_salary — "everything on the bank" (owner, 13.12.2026).
--
-- When true, the Monatsplanung planner targets the driver's FULL computed salary
-- for the Uber business month (Min = Max = that salary) instead of the stored
-- Min/Max range. The salary itself is computed by the application from the
-- month's income rows ((Umsatz + Aktionen) * salary_ratio + Trinkgeld); this
-- column only records the operator's choice. Additive and NOT NULL DEFAULT false,
-- so every existing driver keeps today's Min/Max behaviour and no backfill runs.
ALTER TABLE public.drivers
  ADD COLUMN IF NOT EXISTS planning_full_salary boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.drivers.planning_full_salary IS
  'When true, the monthly planner targets the full computed salary for the Uber business month (Min=Max=full salary). Owner decision 13.12.2026.';
