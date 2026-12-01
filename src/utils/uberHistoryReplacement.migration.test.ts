import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// A replacement, never a deletion (owner, 01.12.2026: a day is deleted only
// when it is on Uber and we can pull it again, and only when it is 100 %
// certain). tests/rls/uber-history-replacement.sql proves the behaviour against
// a database; this holds the migration's shape on a developer machine, where
// the kit does not run.
const DIR = path.resolve(__dirname, '../../supabase/migrations');
const read = (name: string) => readFileSync(path.join(DIR, name), 'utf8');
const sql = read('20261201100000_uber_history_replacement_only.sql');
const previous = read('20261130130000_uber_history_hand_copies.sql');

/** The text of one function, from its CREATE to the end of its body. */
function bodyOf(text: string, name: string): string {
  const start = text.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  expect(start, `${name} is created`).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf('END $fn$;', start));
}
const fold = (text: string) => text.replace(/\s+/g, ' ').trim();
const deletesOf = (body: string) => [...body.matchAll(/DELETE FROM public\.income[^;]*;/g)].map((m) => fold(m[0]));

const week = bodyOf(sql, 'app_private.uber_history_week');
const report = bodyOf(sql, 'public.uber_history_report');
const helper = bodyOf(sql, 'app_private.uber_history_replacement_problem');
// The replacement's own part of the file, up to the first section after its self-check.
const own = sql.slice(0, sql.indexOf('$check$;') + '$check$;'.length);
const checkBlock = own.slice(own.indexOf('DO $check$'));

const NEW_REPORT_KEYS = [
  'multi_day_held_sum_differs', 'sum_differs_stored_cents', 'sum_differs_uber_cents',
  'changed_driver_days', 'changed_cents_before', 'changed_cents_after', 'largest_drop_cents',
  'driver_days_kept_reported_empty', 'driver_days_kept_type_missing',
];

describe('what the replacement part creates', () => {
  it('adds the guard\'s rule and restates the week and the report, nothing else', () => {
    const created = [...own.matchAll(/CREATE OR REPLACE FUNCTION ([a-z_.]+)\(/g)].map((m) => m[1]).sort();
    expect(created).toEqual([
      'app_private.uber_history_replacement_problem', 'app_private.uber_history_week', 'public.uber_history_report',
    ]);
  });

  it.each([
    ['app_private.uber_history_replacement_problem', helper],
    ['app_private.uber_history_week', week],
    ['public.uber_history_report', report],
  ])('%s is a plpgsql definer with a pinned search_path', (_name, body) => {
    const head = body.slice(0, body.indexOf('AS $fn$'));
    expect(head).toContain('LANGUAGE plpgsql');
    expect(head).toContain('SECURITY DEFINER');
    expect(head).toContain('SET search_path = pg_catalog, public');
  });

  it('writes no block comment, whose nesting swallows a file', () => {
    expect(sql).not.toContain('/*');
  });
});

describe('the grants', () => {
  const grants = own.slice(own.indexOf('DO $grants$'), own.indexOf('$grants$;'));

  it('keeps the report for service_role alone', () => {
    expect(grants).toContain(
      "EXECUTE 'REVOKE ALL ON FUNCTION public.uber_history_report(uuid) FROM PUBLIC, anon, authenticated, service_role'");
    expect(grants).toContain("EXECUTE 'GRANT EXECUTE ON FUNCTION public.uber_history_report(uuid) TO service_role'");
    expect(grants.match(/GRANT EXECUTE/g)).toHaveLength(1);
  });

  it('revokes the week and the guard\'s rule from every API role, the job included', () => {
    expect(grants).toContain("'app_private.uber_history_week(uuid, date, boolean)'");
    expect(grants).toContain("'app_private.uber_history_replacement_problem(jsonb, jsonb, jsonb)'");
    expect(grants).toContain("format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role', v_sig)");
  });
});

describe('the deletes', () => {
  it('are exactly three, and each is the one 20261130130000 shipped', () => {
    const now = deletesOf(week);
    const before = deletesOf(bodyOf(previous, 'app_private.uber_history_week'));
    expect(now).toHaveLength(3);
    expect(now).toEqual(before);
  });

  it('are bounded by the company, a constant source and the chosen ids', () => {
    for (const statement of deletesOf(week)) {
      expect(statement).toContain('WHERE i.company_id = p_company AND i.source');
      expect(statement).toMatch(/AND i\.id = ANY \(v_(copy|multi|day)_ids\);$/);
    }
    expect(week).toContain("c_source  CONSTANT text := 'uber';");
  });
});

describe('the guard in the write block', () => {
  const positions = [
    'INTO v_gone_multi',
    'GET DIAGNOSTICS v_multi_gone = ROW_COUNT;',
    'INTO v_gone_day',
    'GET DIAGNOSTICS v_day_gone = ROW_COUNT;',
    'INSERT INTO public.income',
    'GET DIAGNOSTICS v_inserted = ROW_COUNT;',
    'v_mismatch := app_private.uber_history_replacement_problem(v_gone_multi, v_gone_day, v_ins);',
    "USING HINT = 'replacement_mismatch';",
    'WHEN unique_violation THEN',
  ];

  it('reads what each delete removes, then checks the inserts against it, inside the block that rolls back', () => {
    let last = -1;
    for (const term of positions) {
      const at = week.indexOf(term, last + 1);
      expect(at, term).toBeGreaterThan(last);
      last = at;
    }
  });

  it('refuses on a count that differs before it compares any cent', () => {
    const count = week.indexOf("v_mismatch := 'count'");
    expect(count).toBeGreaterThan(week.indexOf('GET DIAGNOSTICS v_inserted = ROW_COUNT;'));
    expect(count).toBeLessThan(week.indexOf('v_mismatch := app_private.uber_history_replacement_problem('));
  });

  it('raises on any answer but NULL', () => {
    expect(fold(week)).toContain('IF v_mismatch IS NOT NULL THEN RAISE EXCEPTION');
  });

  it('compares per span and per key, and fails closed on a field it cannot read', () => {
    for (const answer of ["'span_sum'", "'key_sum'", "'day_not_replaced'", "'type_not_replaced'", "'malformed'"]) {
      expect(helper, answer).toContain(answer);
    }
    expect(helper).toContain("USING ERRCODE = '22023'");
  });
});

describe('the selection never chooses what the guard refuses', () => {
  it('converts a driver-span only when every type matches to the cent', () => {
    expect(week).toContain('NOT EXISTS (SELECT 1 FROM mtype t WHERE t.key = c.key AND t.stored IS DISTINCT FROM t.uber) AS ok');
    expect(week).toContain('WHERE x.driver_id = c.driver_id AND k.ok IS NOT TRUE)');
    expect(week).toContain("WHEN kd.sumd THEN 'sum_differs'");
  });

  it('clears a stored day only when Uber gave that driver-day a figure', () => {
    expect(fold(week)).toContain(
      'WHERE p.reported AND EXISTS (SELECT 1 FROM inc n WHERE n.key = p.key AND n.day = p.day) AND NOT EXISTS');
  });

  it('keeps a stored day that would lose a type with a figure, in the change, the weekly sum and the rebuild', () => {
    const folded = fold(week);
    expect(folded).toContain(
      'HAVING sum(s.amount) IS DISTINCT FROM 0 AND NOT EXISTS (SELECT 1 FROM inc n WHERE n.key = s.key AND n.day = s.day AND n.type = s.type)');
    expect(folded).toContain('AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = p.key AND t.day = p.day) AND (');
    expect(folded).toContain('AND NOT EXISTS (SELECT 1 FROM tmiss_all t WHERE t.key = c.key AND t.day = w.day)');
    expect(folded).toContain('AND NOT EXISTS (SELECT 1 FROM dkeys x JOIN tmiss_all t ON t.key = x.key WHERE x.driver_id = c.driver_id) AS rebuilt');
  });

  it('lets the guard refuse a type with a figure that got no row of its own type, and let a zero type go', () => {
    const folded = fold(helper);
    expect(folded).toContain(
      'HAVING sum(g.cents) <> 0 AND NOT EXISTS (SELECT 1 FROM ins n WHERE n.key = g.key AND n.day = g.day AND n.type = g.type)) THEN \'type_not_replaced\'');
  });
});

describe('the report', () => {
  const returned = report.slice(report.lastIndexOf('RETURN jsonb_build_object('));

  it('carries the new flat numbers', () => {
    for (const key of NEW_REPORT_KEYS) expect(returned, key).toContain(`'${key}', `);
  });

  it('keeps the largest drop a maximum over the weeks, not their sum', () => {
    expect(report).toContain("v_drop  := greatest(v_drop, coalesce((v_week->>'largest_drop_cents')::bigint, 0));");
    expect(returned).toContain("'largest_drop_cents', v_drop,");
  });

  it('names no driver: the week\'s answer and its new figures hold counts and cents only', () => {
    const answer = week.slice(week.lastIndexOf('RETURN jsonb_build_object('));
    expect(answer).not.toMatch(/name|driver_id|'key'/);
    const repl = week.slice(week.indexOf('v_repl := jsonb_build_object('));
    expect(repl.slice(0, repl.indexOf(';'))).not.toMatch(/name|driver_id/);
  });
});

describe('the edge job reads the report it is given', () => {
  it('asks for every new number, and the report returns each one', () => {
    const delivery = readFileSync(path.resolve(__dirname, '../../supabase/functions/_shared/uber-history-delivery.ts'), 'utf8');
    const list = delivery.slice(delivery.indexOf('const REPORT_NUMBERS = ['), delivery.indexOf('] as const;', delivery.indexOf('const REPORT_NUMBERS')));
    const keys = [...list.slice(list.indexOf('// 20261201100000')).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    expect(keys).toEqual(NEW_REPORT_KEYS);
  });
});

describe('the self-check', () => {
  it('fails a release that loses a wall', () => {
    for (let n = 1; n <= 8; n += 1) expect(checkBlock).toContain(`replacement self-check ${n}`);
  });

  it('probes the guard\'s rule with a case for every answer', () => {
    for (const answer of ['span_sum', 'key_sum', 'day_not_replaced', 'type_not_replaced', 'malformed']) {
      expect(checkBlock).toContain(answer);
    }
  });
});
