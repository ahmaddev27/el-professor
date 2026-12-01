import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Hand-typed copies of Uber's week, archived and removed (owner's decision of
// 30.11.2026, "do what is right"). tests/rls/uber-history-hand-copies.sql
// proves the behaviour against a database; this holds the migration's shape on
// a developer machine, where the kit does not run. A hand-typed row is income
// a person typed and nobody can pull back from Uber, so every rule below is one
// whose loss deletes something that cannot be brought back from the source.
const DIR = path.resolve(__dirname, '../../supabase/migrations');
const read = (name: string) => readFileSync(path.join(DIR, name), 'utf8');
const sql = read('20261130130000_uber_history_hand_copies.sql');
const previous = read('20261130120000_uber_history_by_day.sql');

const FUNCTIONS = [
  'app_private.uber_history_hand_line(jsonb)',
  'app_private.uber_history_week(uuid, date, boolean)',
  'app_private.uber_history_hand_restore(uuid)',
  'public.uber_history_report(uuid)',
];

/** The text of one function, from its CREATE to the end of its body. */
function bodyOf(text: string, name: string): string {
  const start = text.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  expect(start, `${name} is created`).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf('END $fn$;', start));
}
const fold = (text: string) => text.replace(/\s+/g, ' ');
const week = bodyOf(sql, 'app_private.uber_history_week');
const checkBlock = sql.slice(sql.indexOf('DO $check$'));

describe('what this migration creates', () => {
  it('restates the week and the report, and adds the archive, its restore and the report line', () => {
    const created = [...sql.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_.]+)\(/g)].map((m) => m[1]);
    expect([...created].sort()).toEqual(FUNCTIONS.map((s) => s.slice(0, s.indexOf('('))).sort());
  });

  it('adds no public table and no public column, so the driver delete guard has nothing new to classify', () => {
    // The guard (20261127130000) reads public tables only; the archive holds a
    // name inside a json document and no driver id, as public.income does.
    expect(sql).not.toMatch(/CREATE TABLE (IF NOT EXISTS )?public\./i);
    expect(sql).not.toMatch(/ALTER TABLE (IF EXISTS )?public\./i);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS app_private.uber_history_hand_archive (');
  });

  it.each(FUNCTIONS.map((s) => [s.slice(0, s.indexOf('('))]))('%s is a plpgsql definer with a pinned search_path', (name) => {
    const body = bodyOf(sql, name);
    const head = body.slice(0, body.indexOf('AS $fn$'));
    expect(head).toContain('LANGUAGE plpgsql');
    expect(head).toContain('SECURITY DEFINER');
    expect(head).toContain('SET search_path = pg_catalog, public');
  });
});

describe('the grants', () => {
  const grants = sql.slice(sql.indexOf('DO $grants$'), sql.indexOf('$grants$;'));

  it('keeps the report for service_role alone', () => {
    expect(grants).toContain(
      "EXECUTE 'REVOKE ALL ON FUNCTION public.uber_history_report(uuid) FROM PUBLIC, anon, authenticated, service_role'");
    expect(grants).toContain("EXECUTE 'GRANT EXECUTE ON FUNCTION public.uber_history_report(uuid) TO service_role'");
    expect(grants.match(/GRANT EXECUTE/g)).toHaveLength(1);
  });

  it('revokes the three app_private functions from every API role, the job included', () => {
    for (const sig of FUNCTIONS.filter((s) => s.startsWith('app_private.'))) expect(grants).toContain(`'${sig}'`);
    expect(grants).toContain("format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig)");
  });

  it('revokes the archive from every API role and grants nothing on it', () => {
    expect(sql).toContain(
      'REVOKE ALL ON TABLE app_private.uber_history_hand_archive FROM PUBLIC, anon, authenticated, service_role');
    expect(sql).not.toMatch(/GRANT [A-Z, ]+ ON (TABLE )?app_private\.uber_history_hand_archive/);
  });

  it('asserts all of it again at release time', () => {
    for (const term of ['self-check 1', 'self-check 2', 'self-check 3', "has_table_privilege('service_role', 'app_private.uber_history_hand_archive'"]) {
      expect(checkBlock).toContain(term);
    }
  });
});

describe('what may delete income', () => {
  const deletes = [...week.matchAll(/DELETE FROM public\.income[\s\S]*?;/g)].map((m) => fold(m[0]));
  const HAND_DELETE =
    'DELETE FROM public.income i WHERE i.company_id = p_company AND i.source IS NULL AND i.id = ANY (v_copy_ids);';

  it('is the week function, with exactly three deletes', () => {
    expect(deletes).toHaveLength(3);
    expect(week.match(/DELETE FROM/g)).toHaveLength(3);
  });

  it('removes hand-typed rows only by the ids the classification chose, in the company, with no source', () => {
    expect(deletes.filter((d) => d.includes('IS NULL'))).toEqual([HAND_DELETE]);
  });

  it('keeps the two Uber deletes of 20261130120000 exactly as they were', () => {
    const old = [...bodyOf(previous, 'app_private.uber_history_week').matchAll(/DELETE FROM public\.income[\s\S]*?;/g)]
      .map((m) => fold(m[0]));
    expect(old).toHaveLength(2);
    expect(deletes.filter((d) => !d.includes('IS NULL'))).toEqual(old);
    for (const del of old) expect(del).not.toMatch(/\sOR\s|IS NULL|IS DISTINCT|coalesce/i);
  });

  it('chooses the ids from the groups whose final class is a copy, and nothing else', () => {
    expect(fold(week)).toContain("'id', h.id, 'group_cents', c.cents, 'uber_cents', c.uber_cents)), '[]'::jsonb) "
      + "FROM hand h JOIN hcls c ON c.nk = h.nk AND c.type = h.type WHERE c.fin = 'copy')");
    expect(fold(week)).toContain('INTO v_copy_ids FROM jsonb_array_elements(v_copies) x');
  });

  it('archives the whole row first, removes it, and refuses the week unless both touched every chosen row', () => {
    const archive = week.indexOf('INSERT INTO app_private.uber_history_hand_archive');
    const handDelete = fold(week).indexOf(HAND_DELETE);
    const mismatch = week.indexOf('IF v_archived <> cardinality(v_copy_ids) OR v_hand_gone <> v_archived THEN');
    const firstUber = week.indexOf('i.source_period_start <> i.source_period_end\n         AND i.id = ANY (v_multi_ids)');
    expect(archive).toBeGreaterThan(-1);
    expect(mismatch).toBeGreaterThan(archive);
    expect(firstUber).toBeGreaterThan(mismatch);
    expect(fold(week).indexOf('INSERT INTO app_private.uber_history_hand_archive')).toBeLessThan(handDelete);
    expect(fold(week)).toContain('SELECT i.id, i.company_id, p_monday, to_jsonb(i),');
    expect(fold(week)).toContain("USING HINT = 'hand_copy_mismatch'");
    // Both inside the block whose unique_violation handler already guards the week.
    expect(week.indexOf('    BEGIN\n')).toBeLessThan(archive);
    expect(week.indexOf('    EXCEPTION\n      WHEN unique_violation')).toBeGreaterThan(firstUber);
  });

  it('is the only function that deletes income, and nothing deletes or rewrites the archive', () => {
    for (const name of ['app_private.uber_history_hand_line', 'app_private.uber_history_hand_restore', 'public.uber_history_report']) {
      expect(bodyOf(sql, name), name).not.toMatch(/DELETE\s+FROM\s+(public\.)?income/i);
    }
    expect(sql.slice(0, sql.indexOf('DO $check$'))).not.toMatch(/TRUNCATE/i);
    expect(sql.slice(0, sql.indexOf('DO $check$'))).not.toMatch(/DELETE\s+FROM\s+app_private\.uber_history_hand_archive/i);
    expect(sql).not.toMatch(/SET\s+income_row/i);
  });

  it('is checked again at release time by the migration itself', () => {
    for (const term of ['self-check 4', 'self-check 4c', 'self-check 4e', 'self-check 5', 'self-check 5b']) {
      expect(checkBlock).toContain(term);
    }
  });
});

describe('what is a copy', () => {
  const folded = fold(week);

  it('compares whole cents of the group with whole cents of the staged week, nothing rounded twice', () => {
    expect(folded).toContain('round(sum(h.amount) * 100)::bigint AS cents');
    expect(folded).toContain('coalesce(round(sum(n.amount) * 100), 0)::bigint AS uber_cents');
    // Uber's figure is the staged day rows of the week, read through the confirmed keys.
    expect(folded).toContain('FROM inc n JOIN dkeys x ON x.key = n.key WHERE x.driver_id = dn.driver_id AND n.type = g.type) u');
  });

  it('matches a name exactly as the hold-back does, and a shared name is nobody\'s', () => {
    expect(folded).toContain('SELECT h.id, lower(btrim(h.driver_name)) AS nk, h.type, h.amount FROM public.income h '
      + 'WHERE h.company_id = p_company AND h.source IS NULL AND h.date BETWEEN p_monday AND p_monday + 6');
    expect(folded).toContain('CASE WHEN count(*) = 1 THEN (array_agg(d.id))[1] END AS driver_id');
  });

  it('decides the classes in this order, typed twice before differs', () => {
    const cases = folded.slice(folded.indexOf("WHEN NOT v_whole THEN 'week_not_whole'"), folded.indexOf("ELSE 'copy' END AS class"));
    const order = ["'week_not_whole'", "THEN 'no_uber'", "'name_shared'", "'not_linked'", "THEN 'no_uber'",
      "WHEN u.uber_rows = 0 THEN 'differs'", "g.cents = 2 * u.uber_cents THEN 'typed_twice'", "WHEN g.cents <> u.uber_cents THEN 'differs'"];
    let at = -1;
    for (const term of order) {
      const next = cases.indexOf(term, at + 1);
      expect(next, term).toBeGreaterThan(at);
      at = next;
    }
  });

  it('judges only a week wholly in the measured range with seven complete days', () => {
    expect(folded).toContain('v_whole := p_monday >= v_plan.oldest_day AND p_monday + 6 <= v_plan.stage_end '
      + 'AND (SELECT count(*) FROM app_private.uber_history_days d WHERE d.company_id = p_company AND d.complete '
      + 'AND d.day BETWEEN p_monday AND p_monday + 6) = 7;');
  });

  it('removes nothing of a driver-week unless every group is a copy and the week is rebuilt in full', () => {
    expect(folded).toContain("WHEN c.class <> 'copy' THEN c.class WHEN NOT w.all_copy THEN 'mixed_week' "
      + "WHEN NOT w.rebuilt THEN 'not_rebuilt' WHEN NOT v_may_remove THEN 'copy_needs_approval' ELSE 'copy' END AS fin");
    expect(folded).toContain("GROUP BY c.driver_id HAVING bool_and(c.fin = 'copy')");
  });

  it('waits for the owner\'s yes: the preview shows the yes only for a plan that needs one', () => {
    expect(week).toContain('v_may_remove := v_plan.approved_at IS NOT NULL OR (NOT p_write AND v_plan.had_uber_rows);');
    expect(checkBlock).toContain('self-check 4f');
  });

  it('holds back every other driver-week with hand-typed income exactly as before', () => {
    expect(folded).toMatch(/\(k\.linked AND EXISTS \( SELECT 1 FROM public\.income h .*lower\(btrim\(h\.driver_name\)\) = lower\(btrim\(k\.name\)\)/);
    expect(folded).toContain('AND NOT EXISTS (SELECT 1 FROM removable r');
  });
});

describe('the restore', () => {
  const restore = fold(bodyOf(sql, 'app_private.uber_history_hand_restore'));

  it('takes the key every income writer of the company takes', () => {
    expect(restore).toContain("pg_advisory_xact_lock(hashtextextended('income_import_uber:' || v_row.company_id::text, 0))");
  });

  it('puts back the very row, once, and never over a row that is there', () => {
    expect(restore).toContain("RETURN jsonb_build_object('ok', false, 'reason', 'not_archived')");
    expect(restore).toContain("RETURN jsonb_build_object('ok', false, 'reason', 'row_exists')");
    expect(restore).toContain('INSERT INTO public.income SELECT (jsonb_populate_record(NULL::public.income, v_row.income_row)).*;');
    expect(restore).toContain('SET restored_at = greatest(now(), a.archived_at)');
  });
});

describe('the report', () => {
  const ADDED = [
    "'hand_copies', app_private.uber_history_hand_line(v_sum->'hand_copies'),",
    "'hand_copy_rows', coalesce((v_sum #>> '{hand_copies,rows}')::bigint, 0),",
    "'hand_copy_cents', coalesce((v_sum #>> '{hand_copies,total_cents}')::bigint, 0),",
    "'hand_held', coalesce(v_sum->'hand_held', '{}'::jsonb),",
    "'hand_held_rows', (SELECT coalesce(sum((e.value->>'rows')::bigint), 0)",
    "FROM jsonb_each(coalesce(v_sum->'hand_held', '{}'::jsonb)) e),",
  ];

  it('is 20261130120000\'s body with exactly the six lines of the copies added', () => {
    const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('--'));
    const now = lines(bodyOf(sql, 'public.uber_history_report'));
    for (const line of ADDED) expect(now).toContain(line);
    expect(now.filter((l) => !ADDED.includes(l))).toEqual(lines(bodyOf(previous, 'public.uber_history_report')));
  });

  it('names no driver: counts and cents only, in the report and in the week\'s result', () => {
    const FORBIDDEN = /'(driver_name|name|driver_id|external_driver_id|source_driver_key|key|email|phone|id)'/;
    const ret = (fn: string) => {
      const b = bodyOf(sql, fn);
      return b.slice(b.lastIndexOf('RETURN jsonb_build_object('));
    };
    expect(ret('public.uber_history_report')).not.toMatch(FORBIDDEN);
    expect(ret('app_private.uber_history_week')).not.toMatch(FORBIDDEN);
    const summary = fold(week).slice(fold(week).indexOf("'hand_copies', jsonb_build_object("), fold(week).indexOf('INTO v_multi_ids'));
    expect(summary).not.toMatch(FORBIDDEN);
  });
});

describe('the archive\'s CHECKs fail closed', () => {
  const table = fold(sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS app_private.uber_history_hand_archive'),
    sql.indexOf('CREATE UNIQUE INDEX IF NOT EXISTS uber_history_hand_archive_live')));

  it('compares with IS NOT DISTINCT FROM and reads a date through a CASE that ends false', () => {
    expect(table).toContain("(income_row->>'id') IS NOT DISTINCT FROM income_id::text");
    expect(table).toContain("(income_row->>'company_id') IS NOT DISTINCT FROM company_id::text");
    expect(table).toContain("jsonb_typeof(income_row->'source') IS NOT DISTINCT FROM 'null'");
    expect(table).toContain('ELSE false END');
    expect(table).toContain('CHECK (group_cents = uber_cents AND group_cents >= 0)');
  });

  it('is probed at release time with rows it must refuse', () => {
    expect(checkBlock).toContain('self-check 7');
    expect(checkBlock).toContain('check_violation');
  });

  it('writes no block comment, whose nesting swallows a file', () => {
    expect(sql).not.toContain('/*');
  });
});

describe('the edge job reads the report it is given', () => {
  it('asks only for numbers the restated report returns', () => {
    const delivery = readFileSync(path.resolve(__dirname, '../../supabase/functions/_shared/uber-history-delivery.ts'), 'utf8');
    const whole = delivery.slice(delivery.indexOf('const REPORT_NUMBERS = ['), delivery.indexOf('] as const;', delivery.indexOf('const REPORT_NUMBERS')));
    // Only the keys up to 20261201100000's: that migration restates the report and adds
    // its own, which uberHistoryReplacement.migration.test.ts checks against its body.
    const later = whole.indexOf('// 20261201100000');
    const list = later === -1 ? whole : whole.slice(0, later);
    const keys = [...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(keys).toEqual(expect.arrayContaining(['hand_copy_rows', 'hand_copy_cents', 'hand_held_rows']));
    const report = bodyOf(sql, 'public.uber_history_report');
    const returned = report.slice(report.lastIndexOf('RETURN jsonb_build_object('));
    for (const key of keys) expect(returned, key).toContain(`'${key}', `);
  });
});
