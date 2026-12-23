/**
 * 20261223100000, read as text because the RLS kit that executes it runs on the
 * VPS. Pins the rules that are easy to lose: strings only, cap then trim, a
 * NULL never replaces a stored proposal, a typed value is never overwritten,
 * and the helper stays closed to the API roles.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SQL = readFileSync(
  path.resolve(__dirname, '../../supabase/migrations/20261223100000_partner_vehicle_fahrzeugtyp.sql'),
  'utf8',
);

function bodyOf(schema: string, name: string): string {
  const start = SQL.indexOf(`CREATE OR REPLACE FUNCTION ${schema}.${name}(`);
  expect(start, `${name} is defined`).toBeGreaterThan(-1);
  const open = SQL.indexOf('AS $$', start);
  return SQL.slice(open, SQL.indexOf('$$;', open + 5));
}

describe('20261223100000 partner vehicle fahrzeugtyp', () => {
  const roster = bodyOf('public', 'partner_vehicle_roster_apply');
  const imp = bodyOf('public', 'partner_vehicles_import');
  const helper = bodyOf('app_private', 'partner_vehicle_fill_fahrzeugtyp');

  it('uses line comments only', () => {
    expect(SQL).not.toContain('/*');
  });

  it('adds the column with the same check as cars.fahrzeugtyp', () => {
    expect(SQL).toMatch(/ADD COLUMN IF NOT EXISTS proposed_fahrzeugtyp text NULL/);
    expect(SQL).toMatch(/btrim\(proposed_fahrzeugtyp\) <> ''\s+AND length\(proposed_fahrzeugtyp\) <= 80/);
  });

  it('reads make and model only when they are strings', () => {
    expect(roster).toMatch(/jsonb_typeof\(v_row -> 'make'\) = 'string'/);
    expect(roster).toMatch(/jsonb_typeof\(v_row -> 'model'\) = 'string'/);
  });

  it('joins the parts, caps at 80 and only then trims, storing empty as NULL', () => {
    expect(roster).toMatch(/nullif\(btrim\(left\(concat_ws\(' ', v_make, v_model\), 80\)\), ''\)/);
  });

  it('keeps the stored proposal when the new one is NULL', () => {
    expect(roster).toMatch(/coalesce\(excluded\.proposed_fahrzeugtyp, l\.proposed_fahrzeugtyp\)/);
  });

  it('keeps the roster answer exactly as it was', () => {
    expect(roster).toContain("jsonb_build_object('ok', true, 'seen', v_seen, 'new', v_new)");
  });

  it('fills only a car with no type, and both callers use the helper', () => {
    expect(helper).toMatch(/c\.fahrzeugtyp IS NULL/);
    expect(roster).toContain('app_private.partner_vehicle_fill_fahrzeugtyp(p_company_id)');
    expect(imp).toContain('app_private.partner_vehicle_fill_fahrzeugtyp(v_company)');
    expect(imp).toMatch(/'typed', v_typed/);
  });

  it('closes the helper to the API roles and pins the paths', () => {
    expect(SQL).toMatch(/REVOKE ALL ON FUNCTION app_private\.partner_vehicle_fill_fahrzeugtyp\(uuid\) FROM PUBLIC, anon, authenticated/);
    expect(SQL.match(/SET search_path = pg_catalog, public/g)?.length).toBe(3);
  });

  it('carries a self-check on owner, definer, config and ACL', () => {
    expect(SQL).toMatch(/proowner/);
    expect(SQL).toMatch(/prosecdef/);
    expect(SQL).toMatch(/proconfig/);
    expect(SQL).toMatch(/proacl/);
  });
});
