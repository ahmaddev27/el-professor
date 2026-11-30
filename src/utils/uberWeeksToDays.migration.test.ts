import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The swap deletes income rows, so the statement that does it is read as text:
// a hand-typed row, a day row, another driver or another company must stay out
// of its reach. The kit (tests/rls/uber-weeks-to-days.sql) proves the behaviour;
// this holds the shape where the kit cannot run on a developer machine.
const MIGRATION = path.resolve(__dirname, '../../supabase/migrations/20261130120000_uber_weeks_to_days.sql');
const sql = readFileSync(MIGRATION, 'utf8');
const body = sql.slice(sql.indexOf('CREATE FUNCTION public.income_import_uber_split_week'), sql.indexOf('COMMENT ON FUNCTION'));
const deleteStatement = /DELETE FROM public\.income[\s\S]*?RETURNING/.exec(body)?.[0] ?? '';

describe('income_import_uber_split_week: the delete', () => {
  it('is the only delete and runs after the gates and before the import it calls', () => {
    expect(body.match(/DELETE FROM/g)).toHaveLength(1);
    expect(body.indexOf('current_role_permits')).toBeLessThan(body.indexOf('DELETE FROM'));
    expect(body.indexOf('DELETE FROM')).toBeLessThan(body.indexOf('public.income_import_uber(p_rows, false)'));
  });

  it('is bounded by the company, the source constant, multi-day rows, the span and the payload keys', () => {
    for (const term of [
      'i.company_id = v_company',
      'i.source = c_source',
      'i.source_period_start <> i.source_period_end',
      'i.source_period_start >= p_from',
      'i.source_period_end <= p_to',
      'i.source_driver_key IN',
    ]) {
      expect(deleteStatement).toContain(term);
    }
    expect(body).toContain("c_source CONSTANT text := 'uber'");
  });

  it('cannot match a hand-typed row or read the source from the payload', () => {
    expect(deleteStatement).not.toMatch(/IS NULL|\sOR\s|coalesce/i);
    expect(deleteStatement).not.toContain("'source'");
  });
});

describe('income_import_uber_split_week: the contract', () => {
  it('asks the human import its gates, in its order', () => {
    const order = ['not_authorized', 'platform_session_not_allowed', "current_role_permits('income', true)"].map((t) => body.indexOf(t));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(body).toContain('public.get_active_company_id()');
  });

  it('writes through the human import and catches nothing, so a refusal undoes the delete', () => {
    expect(body).toContain('public.income_import_uber(p_rows, false)');
    expect(body).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS|SQLERRM|INSERT INTO public\.income/);
  });

  it('is a definer with a pinned search path, closed to anon and PUBLIC', () => {
    expect(body).toContain('SECURITY DEFINER');
    expect(body).toContain('SET search_path = pg_catalog, public');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.income_import_uber_split_week(date, date, jsonb) FROM PUBLIC, anon, authenticated;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.income_import_uber_split_week(date, date, jsonb) TO authenticated;');
  });

  it('keeps its own self-check', () => {
    expect(sql).toContain("RAISE EXCEPTION 'self-check:");
  });
});
