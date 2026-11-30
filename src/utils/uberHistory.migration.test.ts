import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The Uber history rebuilt by day (owner, 30.11.2026). tests/rls/uber-history-by-day.sql
// proves the behaviour against a database; this holds the migration's shape on a
// developer machine, where the kit does not run. Every rule below is one a later
// edit could lose without any screen noticing: the deleted rows are an
// administrator's income figures.
const DIR = path.resolve(__dirname, '../../supabase/migrations');
const read = (name: string) => readFileSync(path.join(DIR, name), 'utf8');
const sql = read('20261130120000_uber_history_by_day.sql');

const PUBLIC_FUNCTIONS = [
  'public.uber_history_state(uuid)',
  'public.uber_history_measure_save(uuid, jsonb, boolean, date)',
  'public.uber_history_day_stage(uuid, date, jsonb, jsonb, integer, boolean)',
  'public.uber_history_apply_week(uuid)',
  'public.uber_history_report(uuid)',
];
const PRIVATE_FUNCTIONS = [
  'app_private.uber_history_morning()',
  'app_private.uber_history_eligible(uuid)',
  'app_private.uber_history_staged_count(uuid)',
  'app_private.uber_history_cents(jsonb)',
  'app_private.uber_history_add(jsonb, jsonb)',
  'app_private.uber_history_week(uuid, date, boolean)',
  'app_private.uber_history_approve(uuid, text)',
  'app_private.uber_history_restart(uuid)',
];

/** The text of one function, from its CREATE to the end of its body. */
function bodyOf(name: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  expect(start, `${name} is created`).toBeGreaterThan(-1);
  return sql.slice(start, sql.indexOf('END $fn$;', start));
}
const fold = (text: string) => text.replace(/\s+/g, ' ');

describe('the grants', () => {
  it('lists exactly the five public and the eight app_private functions', () => {
    const created = [...sql.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_.]+)\(/g)].map((m) => m[1]);
    const expected = [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].map((s) => s.slice(0, s.indexOf('(')));
    expect([...created].sort()).toEqual([...expected].sort());
  });

  it('revokes every function from everybody and grants the public five to service_role alone', () => {
    const grants = sql.slice(sql.indexOf('DO $grants$'), sql.indexOf('$grants$;'));
    for (const sig of [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS]) expect(grants).toContain(`'${sig}'`);
    expect(grants.match(/REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role/g)).toHaveLength(2);
    expect(grants.match(/GRANT EXECUTE ON FUNCTION %s TO service_role/g)).toHaveLength(1);
    // The one GRANT sits in the first loop, which holds the public five.
    const publicLoop = grants.slice(0, grants.indexOf('FOREACH v_sig IN ARRAY ARRAY[', 40 + grants.indexOf('LOOP')));
    expect(publicLoop).toContain('GRANT EXECUTE');
    expect(grants.slice(grants.lastIndexOf('FOREACH'))).not.toContain('GRANT');
  });

  it('revokes the two tables from every API role and grants nothing on them', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE app_private.uber_history_plans FROM PUBLIC, anon, authenticated, service_role');
    expect(sql).toContain('REVOKE ALL ON TABLE app_private.uber_history_days  FROM PUBLIC, anon, authenticated, service_role');
    expect(sql).not.toMatch(/GRANT [A-Z, ]+ ON (TABLE )?app_private\.uber_history/);
  });

  it('asserts the grants again at release time, so a lost wall fails the migration', () => {
    const check = sql.slice(sql.indexOf('DO $check$'));
    for (const term of ["has_function_privilege('anon'", "has_function_privilege('authenticated'",
      "has_function_privilege('service_role'", "has_table_privilege('anon'", 'a.grantee = 0', 'self-check 7']) {
      expect(check).toContain(term);
    }
  });
});

describe('every function', () => {
  it.each([...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].map((s) => [s.slice(0, s.indexOf('(')), s]))(
    '%s is a plpgsql definer with a pinned search_path',
    (name) => {
      const head = bodyOf(name).slice(0, bodyOf(name).indexOf('AS $fn$'));
      expect(head).toContain('LANGUAGE plpgsql');
      expect(head).toContain('SECURITY DEFINER');
      expect(head).toContain('SET search_path = pg_catalog, public');
    },
  );

  it('returns an outcome, never the database\'s own message', () => {
    expect(sql).not.toMatch(/SQLERRM|SQLSTATE\s*\|\|/);
    // Every exception is a fixed sentence with an explicit class.
    const raises = [...sql.matchAll(/RAISE EXCEPTION '([^']*)'(?:\s+USING ERRCODE = '(\w+)')?/g)]
      .filter((m) => !m[1].startsWith('uber history self-check'));
    expect(raises.length).toBeGreaterThan(10);
    for (const r of raises) expect(r[1]).not.toContain('%');
  });

  it('uses no plain comparison against a value that can be NULL in its checks', () => {
    expect(sql).not.toMatch(/CHECK \([^)]*[^!<>:]=\s*NULL/);
  });
});

describe('what may delete income', () => {
  const week = bodyOf('app_private.uber_history_week');
  const deletes = [...week.matchAll(/DELETE FROM public\.income[\s\S]*?;/g)].map((m) => fold(m[0]));

  it('is the week function, with exactly two deletes', () => {
    expect(deletes).toHaveLength(2);
    expect(week.match(/DELETE FROM/g)).toHaveLength(2);
  });

  it('bounds both by the company, the constant source, the kind of row and the staged ids', () => {
    for (const del of deletes) {
      expect(del).toContain('i.company_id = p_company');
      expect(del).toContain('i.source = c_source');
      expect(del).toContain('i.id = ANY (');
      expect(del).not.toMatch(/\sOR\s|IS NULL|IS DISTINCT|coalesce/i);
    }
    expect(deletes[0]).toContain('i.source_period_start <> i.source_period_end');
    expect(deletes[1]).toContain('i.source_period_start = i.source_period_end');
    expect(week).toContain("c_source  CONSTANT text := 'uber'");
  });

  it('deletes before it inserts, because the unique index would refuse the other order', () => {
    expect(week.lastIndexOf('DELETE FROM')).toBeLessThan(week.indexOf('INSERT INTO public.income'));
  });

  it('is the only function that names a delete on income', () => {
    const everyone = [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].filter((s) => !s.includes('uber_history_week'));
    for (const sig of everyone) {
      expect(bodyOf(sig.slice(0, sig.indexOf('('))), sig).not.toMatch(/DELETE\s+FROM\s+(public\.)?income/i);
    }
    // Restart deletes the plan, never income; nothing truncates.
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?(public\.)?income/i);
  });

  it('is checked again at release time by the migration itself', () => {
    expect(sql).toContain('uber history self-check 4');
    expect(sql).toContain('uber history self-check 5');
  });
});

describe('apply', () => {
  const apply = bodyOf('public.uber_history_apply_week');

  it('takes the company lock, then reads the plan FOR UPDATE', () => {
    const lock = apply.indexOf('pg_advisory_xact_lock');
    const plan = apply.indexOf('FROM app_private.uber_history_plans p WHERE p.company_id = p_company FOR UPDATE');
    expect(lock).toBeGreaterThan(-1);
    expect(plan).toBeGreaterThan(lock);
    expect(apply.slice(0, lock)).not.toMatch(/FROM app_private\.uber_history_plans/);
  });

  it('uses the very key of the button\'s import and of the morning writer', () => {
    const literal = /hashtextextended\('income_import_uber:' \|\| (\w+)::text, 0\)/;
    expect(literal.exec(apply)).not.toBeNull();
    for (const file of ['20261130100000_uber_pull_daily_for_every_company.sql', '20261130110000_uber_pull_unlinked_gap.sql']) {
      expect(read(file), file).toMatch(literal);
    }
  });

  it('refuses before it writes: not measured, finished, not staged, not approved, not eligible', () => {
    const folded = fold(apply);
    const order = ["'not_measured'", "'finished'", "'not_staged'", "'not_approved'", "'company_not_eligible'"]
      .map((r) => folded.indexOf(r));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(folded.indexOf("'not_approved'")).toBeLessThan(folded.indexOf('uber_history_week(p_company'));
    expect(folded).toContain('v_plan.had_uber_rows AND v_plan.approved_at IS NULL');
  });

  it('moves the plan on in the same transaction that wrote the week', () => {
    expect(apply).toContain('applied_through = v_monday');
    expect(fold(apply)).toContain('v_monday + 6 >= v_plan.stage_end');
  });
});

describe('the answers carry counts and cents only', () => {
  const FORBIDDEN = /'(driver_name|name|driver_id|external_driver_id|source_driver_key|key|email|phone)'/;
  const returned = (fn: string) => {
    const b = bodyOf(fn);
    return b.slice(b.lastIndexOf('RETURN jsonb_build_object('));
  };

  it('names no driver in the report, the state or the week\'s result', () => {
    expect(returned('public.uber_history_report')).not.toMatch(FORBIDDEN);
    expect(returned('public.uber_history_state')).not.toMatch(FORBIDDEN);
    expect(returned('app_private.uber_history_week')).not.toMatch(FORBIDDEN);
    expect(returned('public.uber_history_apply_week')).not.toMatch(FORBIDDEN);
    expect(bodyOf('public.uber_history_report')).not.toMatch(/source_driver_key|driver_name|d\.name|\.reported\b[^)]*->>/);
  });

  it('keeps names out of the stored tables: no column can hold one', () => {
    const tables = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS app_private.uber_history_plans'),
      sql.indexOf('REVOKE ALL ON TABLE'));
    expect(tables).not.toMatch(/\b(driver_name|name|email|phone)\s+(text|varchar)/i);
  });
});

describe('the plan', () => {
  it('has no copy of the deleted weeks-to-days migration beside it', () => {
    expect(existsSync(path.join(DIR, '20261130120000_uber_weeks_to_days.sql'))).toBe(false);
  });

  it('uses the morning pull\'s eligibility, not one of its own', () => {
    const eligible = fold(bodyOf('app_private.uber_history_eligible'));
    const candidates = fold(read('20261130100000_uber_pull_daily_for_every_company.sql'));
    for (const term of ["c.approval_status = 'approved'", "c.status = 'active'", "c.subscription_status = 'active'",
      's.enabled IS NOT TRUE', "pc.partner = 'reidey'", 'pc.sealed_token IS NOT NULL']) {
      expect(eligible).toContain(term);
      expect(candidates).toContain(term);
    }
  });

  it('measures the end of the range as yesterday of the morning, in Europe/Berlin', () => {
    expect(bodyOf('app_private.uber_history_morning')).toContain("(now() AT TIME ZONE 'Europe/Berlin') - interval '6 hours'");
    expect(fold(bodyOf('public.uber_history_measure_save'))).toContain('v_end date := app_private.uber_history_morning() - 1');
  });

  it('decides had_uber_rows once, with the morning window excluded', () => {
    const state = fold(bodyOf('public.uber_history_state'));
    expect(state).toContain('ON CONFLICT (company_id) DO NOTHING');
    expect(state).toContain('i.source_period_start IS DISTINCT FROM i.source_period_end');
    expect(state).toContain('v_morning - 7');
  });

  it('builds the reach and the freshness from complete days only', () => {
    const week = fold(bodyOf('app_private.uber_history_week'));
    expect(week).toContain('WHERE d.company_id = p_company AND d.complete AND jsonb_array_length(d.reported) > 0');
    expect(week).toContain('WHERE d.complete AND NOT EXISTS');
    expect(week).toContain('i.created_at > d.pulled_at');
  });

  it('holds back a driver with hand-typed income in the week, as the morning writer does', () => {
    const week = fold(bodyOf('app_private.uber_history_week'));
    expect(week).toContain('h.company_id = p_company AND h.source IS NULL');
    expect(week).toContain('lower(btrim(h.driver_name)) = lower(btrim(d.name))');
    expect(week).toContain('h.date BETWEEN p_monday AND p_monday + 6');
    expect(week).toContain("THEN 'manual_rows'");
  });

  it('never creates or links a driver', () => {
    expect(sql).not.toMatch(/INSERT INTO public\.(drivers|partner_driver_links)|partner_driver_link_apply|partner_place_earners/);
  });
});

describe('the CHECKs fail closed', () => {
  it('reads an array length through a CASE, so a non-array is refused and not an error', () => {
    expect(fold(sql)).toContain("CASE WHEN jsonb_typeof(rows) = 'array' THEN jsonb_array_length(rows) <= 2000 ELSE false END");
  });

  it('wraps the row-shape validation so a missing field is a refusal, not a pass', () => {
    expect(fold(bodyOf('public.uber_history_day_stage'))).toContain('WHERE NOT coalesce(( jsonb_typeof(e)');
  });

  it('writes no block comment, whose nesting swallows a file', () => {
    expect(sql).not.toContain('/*');
    expect(sql).not.toContain('*/');
  });
});
