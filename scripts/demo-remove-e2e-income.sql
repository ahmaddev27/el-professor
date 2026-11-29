-- Removes the income rows the Excel-export e2e spec left in DEMO Monatsplanung GmbH.
--
-- `e2e/tests/excel-exports.spec.ts` asked whether Umsätze was empty under the
-- list's default filter, the current business month, so every run in a month
-- with no rows yet typed four more through the form (Anna Beispiel, today's
-- date, "E2E Prüfung Export"). Audit round 8 found 21 hand-typed rows in DEMO's
-- October 2026, the month it simulates from Uber's figures, most of them these.
-- The spec is fixed in the same commit; this removes what it already wrote.
-- Owner, 29.11.2026: "زبط سوي الصح".
--
-- What it removes, and nothing else: a row of that company with no `source`
-- (hand-typed, never an Uber import), whose description ends in the spec's
-- text, and whose type and amount are exactly one of the four the spec fills
-- in. A hand-typed row of any other shape is kept and listed at the end.
--
-- Staging only. It aborts unless exactly one company named
-- `DEMO Monatsplanung GmbH` exists, and it rolls everything back if it deletes
-- a different number of rows than it listed. A second run deletes nothing.
--
--   git show <sha>:scripts/demo-remove-e2e-income.sql | \
--     docker exec -i ya-mobility-staging-db-1 psql -U postgres -d postgres -v ON_ERROR_STOP=1

\set ON_ERROR_STOP on

BEGIN;

CREATE TEMP TABLE ctx ON COMMIT DROP AS
SELECT c.id AS company_id
  FROM companies c
 WHERE c.name = 'DEMO Monatsplanung GmbH';

DO $guard$
BEGIN
  IF (SELECT count(*) FROM ctx) <> 1 THEN
    RAISE EXCEPTION
      'demo-remove-e2e-income: expected exactly one "DEMO Monatsplanung GmbH", found %. '
      'This script only cleans that company and is not meant to run on production.',
      (SELECT count(*) FROM ctx);
  END IF;
END
$guard$;

CREATE TEMP TABLE e2e_rows ON COMMIT DROP AS
SELECT i.id, i.date, i.driver_name, i.type, i.amount, i.description
  FROM income i
  JOIN ctx ON ctx.company_id = i.company_id
 WHERE i.source IS NULL
   AND i.description LIKE '%E2E Prüfung Export'
   AND (i.type, i.amount) IN (('umsatz', 1234.56), ('aktionen', 80.00),
                              ('trinkgeld', 45.50), ('bargeld', 600.00));

SELECT 'remove' AS what, date, driver_name, type, amount, description
  FROM e2e_rows
 ORDER BY date, type;

DO $remove$
DECLARE
  v_listed  bigint;
  v_deleted bigint;
BEGIN
  SELECT count(*) INTO v_listed FROM e2e_rows;
  DELETE FROM income i USING e2e_rows r WHERE i.id = r.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  IF v_deleted <> v_listed THEN
    RAISE EXCEPTION 'demo-remove-e2e-income: listed % rows but deleted %; nothing is kept',
      v_listed, v_deleted;
  END IF;
  RAISE NOTICE 'demo-remove-e2e-income: deleted % rows', v_deleted;
END
$remove$;

SELECT 'kept, hand-typed' AS what, i.date, i.driver_name, i.type, i.amount, i.description
  FROM income i
  JOIN ctx ON ctx.company_id = i.company_id
 WHERE i.source IS NULL
 ORDER BY i.date, i.type;

COMMIT;
