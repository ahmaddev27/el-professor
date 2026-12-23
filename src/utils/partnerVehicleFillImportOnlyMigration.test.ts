/**
 * 20261224100000, read as text because the RLS kit that executes it runs
 * elsewhere. The fill belongs to the administrator's import alone: a call from
 * the service role would change cars with no support audit row, and would leave
 * the import nothing to count.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) =>
  readFileSync(path.resolve(__dirname, '../../supabase/migrations', name), 'utf8');
const SQL = read('20261224100000_partner_vehicle_fill_import_only.sql');
const BEFORE = read('20261223100000_partner_vehicle_fahrzeugtyp.sql');

function rosterOf(sql: string): string {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.partner_vehicle_roster_apply(');
  expect(start).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('$$;', sql.indexOf('AS $$', start) + 5));
}

describe('20261224100000 partner vehicle fill in the import only', () => {
  const roster = rosterOf(SQL);

  it('uses line comments only', () => {
    expect(SQL).not.toContain('/*');
  });

  it('restates the roster apply with only the fill removed and the trim widened', () => {
    const trimmed = (sql: string) => sql
      .replace(/\s*-- btrim strips spaces only[\s\S]*?c_edges[^\n]*/, '')
      .replace(/regexp_replace\((.*?), c_edges, '', 'g'\)/g, 'btrim($1)')
      .replace(/\s*PERFORM app_private\.partner_vehicle_fill_fahrzeugtyp\(p_company_id\);/, '');
    expect(trimmed(roster)).toBe(trimmed(rosterOf(BEFORE)));
    expect(roster).not.toContain('partner_vehicle_fill_fahrzeugtyp');
  });

  it('trims every kind of whitespace, the no-break space included', () => {
    expect(roster).toContain(String.raw`'^[\s\u00A0]+|[\s\u00A0]+$'`);
    expect(roster.match(/c_edges, '', 'g'/g)?.length).toBe(3);
  });

  it('keeps the roster apply for service_role and closes the helper to every API role', () => {
    expect(SQL).toContain(
      'GRANT EXECUTE ON FUNCTION public.partner_vehicle_roster_apply(uuid, text, jsonb) TO service_role;');
    expect(SQL).toMatch(
      /REVOKE ALL ON FUNCTION app_private\.partner_vehicle_fill_fahrzeugtyp\(uuid\)\s+FROM PUBLIC, anon, authenticated, service_role;/);
  });

  it('checks that the import\'s owner can reach the helper', () => {
    expect(SQL).toContain('has_function_privilege(v_owner, c_fill, \'EXECUTE\')');
    expect(SQL).toContain('has_schema_privilege(v_owner, \'app_private\', \'USAGE\')');
  });

  it('writes no data', () => {
    const outside = SQL.replace(rosterOf(SQL), '').replace(/--[^\n]*/g, '');
    expect(outside).not.toMatch(/\b(INSERT INTO|DELETE FROM|UPDATE\s+public\.)/i);
  });
});
