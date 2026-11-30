import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The morning writer (owner, 30.11.2026). tests/rls/uber-daily-pull.sql proves
// its behaviour against a database; this holds its shape on a developer
// machine, where the kit does not run, the way uberDailyPull.migration.test.ts
// does for the writer it replaced.
const MIGRATION = path.resolve(__dirname, '../../supabase/migrations/20261130100000_uber_pull_daily_for_every_company.sql');
const sql = readFileSync(MIGRATION, 'utf8');
const from = sql.indexOf('CREATE OR REPLACE FUNCTION public.income_uber_day_sync');
const body = sql.slice(from, sql.indexOf('COMMENT ON FUNCTION public.income_uber_day_sync'));
const folded = body.replace(/\s+/g, ' ');

describe('income_uber_day_sync', () => {
  it('deletes once, and only the changed drivers\' single-day Uber rows of the claimed day', () => {
    expect(body.match(/DELETE FROM/g)).toHaveLength(1);
    const del = /DELETE FROM public\.income[\s\S]*?;/.exec(body)?.[0].replace(/\s+/g, ' ') ?? '';
    for (const term of ['i.company_id = v_company', 'i.source = c_source', 'i.source_period_start = v_day',
      'i.source_period_end = v_day', 'i.source_driver_key = ANY (v_changed)']) {
      expect(del).toContain(term);
    }
    expect(del).not.toMatch(/\sOR\s|IS NULL|coalesce|i\.type/i);
  });

  it('holds back a driver whose day is inside a multi-day Uber row, or who has hand-typed income that week', () => {
    expect(folded).toContain('AND i.source_period_start <> i.source_period_end');
    expect(folded).toContain("THEN 'week_imported'");
    expect(folded).toContain('WHERE i.company_id = v_company AND i.source IS NULL');
    expect(folded).toContain('i.date BETWEEN v_monday AND v_monday + 6');
    expect(folded).toContain("THEN 'manual_rows'");
    // Week before manual: a driver both imported by week and typed by hand is
    // reported by the stronger reason.
    expect(folded.indexOf("'week_imported'")).toBeLessThan(folded.indexOf("'manual_rows'"));
  });

  it('compares the stored and new rows in both directions before it rewrites anything', () => {
    expect(folded.match(/ EXCEPT SELECT /g)).toHaveLength(2);
    expect(folded.indexOf('INTO v_changed')).toBeLessThan(folded.indexOf('DELETE FROM'));
  });

  it('accepts a daily claim only, takes the button\'s lock, and writes OUR name', () => {
    expect(body).toContain("IF v_run.pass <> 'daily' THEN");
    expect(body).toContain("hashtextextended('income_import_uber:' || v_company::text, 0)");
    expect(body).toContain("l.status = 'linked'");
    expect(body).toContain('d.name,   -- OUR row');
  });

  it('stores a figure below zero for umsatz, aktionen and trinkgeld only', () => {
    expect(body).toContain("OR (e->>'type' IN ('umsatz', 'aktionen', 'trinkgeld')");
  });

  it('settles the claim in the transaction that wrote, unchanged when nothing moved', () => {
    expect(folded).toContain("WHEN v_inserted + v_deleted > 0 THEN 'imported' ELSE 'unchanged'");
    expect(folded).toMatch(/UPDATE public\.uber_pull_runs SET outcome = v_outcome, settled_at = now\(\)/);
  });

  it('names no session and returns no message text', () => {
    expect(body).not.toContain('auth.uid()');
    expect(body).not.toContain('current_role_permits');
    expect(body).not.toContain('SQLERRM');
  });

  it('gives the three new functions to the service role alone, and the client no schedule write', () => {
    for (const sig of ['public.uber_pull_daily_candidates(integer, uuid)', 'public.uber_pull_claim_daily(uuid, date, date)',
      'public.income_uber_day_sync(uuid, jsonb, jsonb)']) {
      expect(sql).toContain(`'${sig}'`);
    }
    expect(sql).toContain("EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig);");
    expect(sql).toContain("EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_sig);");
    expect(sql).toContain('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.uber_pull_schedules FROM anon, authenticated;');
    for (const cmd of ['insert', 'update', 'delete']) {
      expect(sql).toContain(`DROP POLICY IF EXISTS uber_pull_schedules_${cmd} ON public.uber_pull_schedules;`);
    }
  });
});
