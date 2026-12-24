/**
 * Earnings of earners Reidey cannot place, booked without a driver
 * (20261202100000), read as text. The RLS kit executes it
 * (`tests/rls/uber-unmatched-income.sql`, `uber-daily-pull.sql`,
 * `income-import-uber.sql`); these are the properties a later edit could lose
 * without the kit's run being the first to say so.
 *
 * - The earner key is one rule in the database and in the edge's code, and a
 *   lookalike is a key in neither.
 * - The recording function is its previous body plus exactly the `booked`
 *   mark, and the driver delete guard's exclusions are the previous list with
 *   one reason reworded.
 * - Neither writer creates, links or touches a driver, and an earner's row
 *   never goes through a link.
 * - Each restated writer still carries the old rules it is trusted for.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { uberKeyOfUuid } from '../../supabase/functions/_shared/uber-earnings-core';

const read = (file: string): string =>
  readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8');

const SQL = read('20261202100000_uber_unmatched_income.sql');
const GAP_SQL = read('20261016130000_uber_pull_gap.sql');
const UNLINKED_SQL = read('20261130110000_uber_pull_unlinked_gap.sql');

/** One function from its CREATE to the closing dollar quote it opened with. */
function definitionIn(sql: string, signature: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${signature}(`);
  expect(start, `${signature} is defined`).toBeGreaterThan(-1);
  const open = /AS (\$[a-z]*\$)/.exec(sql.slice(start));
  expect(open, `${signature} has a dollar-quoted body`).not.toBeNull();
  const quote = open![1];
  const bodyStart = start + open!.index + open![0].length;
  return sql.slice(start, sql.indexOf(quote, bodyStart) + quote.length);
}

const headerOf = (definition: string): string => definition.slice(0, definition.search(/AS \$[a-z]*\$/));

/** `text` with `from` replaced by `to`, after checking `from` occurs exactly once. */
function undo(text: string, from: string, to: string): string {
  expect(text.split(from).length - 1, `exactly one occurrence of: ${from.slice(0, 60)}`).toBe(1);
  return text.replace(from, to);
}

const fold = (text: string): string => text.replace(/\s+/g, ' ');

/** Every `(tbl, col, reason)` row of an exclusions definition. */
function exclusionsOf(sql: string): Map<string, string> {
  const body = definitionIn(sql, 'app_private.driver_reference_json_exclusions');
  const rows = new Map<string, string>();
  for (const m of body.matchAll(/\('([a-z_]+)'(?:::name)?, '([a-z_]+)'(?:::name)?,\s*'((?:[^']|'')*)'\)/g)) {
    rows.set(`${m[1]}.${m[2]}`, m[3]);
  }
  return rows;
}

const EARNER_KEY = "'^uber:[a-z0-9-]{1,64}$'";
const KEY_RE = /^uber:[a-z0-9-]{1,64}$/;

describe('the earner key', () => {
  it('is written one way in both writers and the self-check', () => {
    const daySync = definitionIn(SQL, 'public.income_uber_day_sync');
    const button = definitionIn(SQL, 'public.income_import_uber');
    expect(daySync).toContain(EARNER_KEY);
    expect(button).toContain(EARNER_KEY);
    expect(SQL).toContain(`v_key    constant text := ${EARNER_KEY};`);
  });

  it('is what the edge builds from Reidey\'s uuid, and a lookalike is a key in neither', () => {
    for (const uuid of ['a', 'A1b2-C3', '0F8E-1C2D-AA', 'x'.repeat(64)]) {
      const key = uberKeyOfUuid(uuid);
      expect(key, uuid).not.toBeNull();
      expect(KEY_RE.test(key!), uuid).toBe(true);
    }
    for (const uuid of ['', 'a b', 'a/b', 'a_b', 'a.b', ':a', 'x'.repeat(65), 'a\n']) {
      expect(uberKeyOfUuid(uuid), JSON.stringify(uuid)).toBeNull();
      expect(KEY_RE.test(`uber:${uuid}`), JSON.stringify(uuid)).toBe(false);
    }
  });
});

describe('uber_pull_note_unmatched, restated', () => {
  const before = definitionIn(GAP_SQL, 'public.uber_pull_note_unmatched');
  const after = definitionIn(SQL, 'public.uber_pull_note_unmatched');

  it('is 20261016130000\'s function plus the booked mark and nothing else', () => {
    let reverted = undo(after,
      `       -- 20261202100000: an earner booked without a driver is marked true;
       -- anything else under the key is a malformed entry, not "not booked".
       AND (e->'booked' IS NULL OR e->'booked' = 'true'::jsonb)
`, '');
    reverted = undo(reverted,
      '  -- Rebuilt from the known keys,', '  -- Rebuilt from the two known keys,');
    reverted = undo(reverted,
      `           || CASE WHEN e->'booked' = 'true'::jsonb THEN '{"booked": true}'::jsonb ELSE '{}'::jsonb END
`, '');
    expect(reverted).toBe(before);
    expect(headerOf(after)).toBe(headerOf(before));
  });

  it('keeps the function to the service role alone', () => {
    expect(SQL).toContain(
      'REVOKE ALL ON FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) FROM PUBLIC, anon, authenticated, service_role;');
    expect(SQL).toContain('GRANT EXECUTE ON FUNCTION public.uber_pull_note_unmatched(uuid, jsonb) TO service_role;');
  });
});

describe('the run\'s two name columns stay names', () => {
  it('unmatched is closed to name, trips and a true booked mark', () => {
    const check = SQL.slice(
      SQL.indexOf('ADD CONSTRAINT uber_pull_runs_unmatched_check'),
      SQL.indexOf('COMMENT ON COLUMN public.uber_pull_runs.unmatched'),
    );
    expect(check).toContain('jsonb_array_length(unmatched) > 200');
    expect(check).toContain('@.key != "name" && @.key != "trips" && @.key != "booked"');
    expect(check).toContain('@.booked == false');
    // Every branch is a plain true or false, so a NULL never lets a row through.
    expect(check).toMatch(/ELSE true\s+END\)/);
  });

  it('held_back takes the new reason beside the two it had', () => {
    const check = SQL.slice(
      SQL.indexOf('ADD CONSTRAINT uber_pull_runs_held_back_check'),
      SQL.indexOf('COMMENT ON COLUMN public.uber_pull_runs.held_back'),
    );
    expect(check).toContain(
      '@.reason != "week_imported" && @.reason != "manual_rows" && @.reason != "driver_rows_unreported"');
  });

  it('the exclusions are 20261130110000\'s list with held_back\'s reason reworded and nothing else', () => {
    const before = exclusionsOf(UNLINKED_SQL);
    const after = exclusionsOf(SQL);
    expect(before.size).toBe(15);
    expect([...after.keys()]).toEqual([...before.keys()]);
    const changed = [...after].filter(([k, v]) => before.get(k) !== v).map(([k]) => k);
    expect(changed).toEqual(['uber_pull_runs.held_back']);
    expect(after.get('uber_pull_runs.held_back')).toContain('drivers or earners');
    expect(after.get('uber_pull_runs.held_back')).toContain('never an id');
    // unmatched is searched, not excluded: it may only ever hold names.
    expect(after.has('uber_pull_runs.unmatched')).toBe(false);
  });
});

describe('neither writer touches a driver', () => {
  for (const signature of ['public.income_uber_day_sync', 'public.income_import_uber']) {
    it(`${signature} writes no driver and no link, and books an earner without a link`, () => {
      const body = definitionIn(SQL, signature);
      expect(body).not.toMatch(/(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\.(drivers|partner_driver_links)\b/i);
      // The earner's INSERT is its own statement, reading no link.
      const earnerInsert = body.slice(body.lastIndexOf('INSERT INTO public.income'));
      const end = earnerInsert.indexOf(';');
      expect(earnerInsert.slice(0, end)).not.toContain('partner_driver_links');
      expect(earnerInsert.slice(0, end)).toContain(`~ ${EARNER_KEY}`);
      expect(earnerInsert.slice(0, end)).toContain(
        "regexp_replace(btrim(e->>'driver_name'), '[[:cntrl:]]', ' ', 'g')");
    });
  }
});

describe('income_uber_day_sync keeps its rules', () => {
  const body = definitionIn(SQL, 'public.income_uber_day_sync');
  const folded = fold(body);
  const old = definitionIn(UNLINKED_SQL, 'public.income_uber_day_sync');

  it('keeps its header, so attributes and signature are unchanged', () => {
    expect(headerOf(body)).toBe(headerOf(old));
  });

  it('still reads a plain string as before and stores a driver under OUR name', () => {
    expect(folded).toContain("WHEN jsonb_typeof(k) = 'string' THEN coalesce((k #>> '{}') ~ '^[0-9]{1,18}$', false)");
    expect(folded).toContain("d.name, -- OUR row's name, character for character");
    expect(folded).toContain("HINT = 'driver_not_linked'");
  });

  it('holds back in the old order and the new reason last, for earners only', () => {
    const week = folded.indexOf("THEN 'week_imported'");
    const manual = folded.indexOf("THEN 'manual_rows'");
    const unreported = folded.indexOf("THEN 'driver_rows_unreported'");
    expect(week).toBeGreaterThan(-1);
    expect(manual).toBeGreaterThan(week);
    expect(unreported).toBeGreaterThan(manual);
    expect(folded.slice(manual, unreported)).toContain('WHEN k.earner AND EXISTS (');
  });

  it('takes along only the single-day earner rows of the day, for drivers judged and not held', () => {
    expect(folded).toContain(
      'AND i.source_period_start = v_day AND i.source_period_end = v_day AND i.source_driver_key = ANY (v_along);');
    expect(folded).toContain(
      "coalesce(array_agg('uber:' || j.uuid ORDER BY j.uuid) FILTER (WHERE j.held IS NULL AND NOT j.earner AND j.uuid IS NOT NULL)");
    expect(body.split('DELETE FROM public.income').length - 1).toBe(2);
  });

  it('counts an unmatched note as a gap unless it is booked and reported under the same name', () => {
    expect(folded).toContain("WHERE NOT (coalesce(n->'booked' = 'true'::jsonb, false)");
    expect(folded).toContain(
      "WHEN v_unbooked + jsonb_array_length(v_run.skipped) + jsonb_array_length(v_run.unlinked) > 0 THEN 'imported_with_gap'");
    // The previous term counted every note; it must not survive beside the new one.
    expect(folded).not.toContain('jsonb_array_length(v_run.unmatched)');
  });

  it('turns only its own refusals into values', () => {
    expect(folded).toContain("IF v_state NOT IN ('22023', '23505', '42501') OR coalesce(v_hint, '') = '' THEN RAISE;");
  });

  it('stays the service role\'s alone', () => {
    expect(SQL).toContain(
      'REVOKE ALL ON FUNCTION public.income_uber_day_sync(uuid, jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;');
    expect(SQL).toContain('GRANT EXECUTE ON FUNCTION public.income_uber_day_sync(uuid, jsonb, jsonb) TO service_role;');
  });
});

describe('income_import_uber keeps its rules', () => {
  const body = definitionIn(SQL, 'public.income_import_uber');
  const folded = fold(body);

  it('keeps its gates in their order', () => {
    const order = [
      'IF v_company IS NULL OR auth.uid() IS NULL THEN',
      "HINT = 'platform_session_not_allowed'",
      "IF NOT public.current_role_permits('income', true) THEN",
      'IF p_replace IS NULL THEN',
      'PERFORM pg_advisory_xact_lock(',
      "HINT = 'driver_not_linked', DETAIL = v_unlinked;",
      "HINT = 'invalid_period'",
      "HINT = 'unmatched_day_has_driver_rows'",
    ].map((frag) => folded.indexOf(frag));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('carries the amount clause of 20261016170000 once', () => {
    const neg = "'^-(0\\.(0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(\\.[0-9]{1,2})?)$'";
    expect(body.split(neg).length - 1).toBe(1);
  });

  it('asks a link only of a driver key', () => {
    expect(folded).toContain(
      "FROM (SELECT DISTINCT e->>'external_driver_id' AS key FROM jsonb_array_elements(p_rows) e WHERE e->>'external_driver_id' ~ '^[0-9]{1,18}$') k");
  });

  it('takes along an earner\'s single-day rows inside the driver\'s period, always', () => {
    const along = folded.indexOf("SELECT DISTINCT 'uber:' || (e->>'uber_driver_uuid') AS earner_key");
    expect(along).toBeGreaterThan(-1);
    expect(folded.slice(folded.lastIndexOf('IF p_replace THEN', along), along)).toContain('END IF;');
    expect(folded).toContain(
      'AND i.source_driver_key = k.earner_key AND i.source_period_start = i.source_period_end AND i.source_period_start BETWEEN k.period_start AND k.period_end;');
  });

  it('stays callable by a signed-in user only', () => {
    expect(SQL).toContain('REVOKE ALL ON FUNCTION public.income_import_uber(jsonb, boolean) FROM PUBLIC, anon, authenticated;');
    expect(SQL).toContain('GRANT EXECUTE ON FUNCTION public.income_import_uber(jsonb, boolean) TO authenticated;');
  });
});

describe('the migration is backward compatible', () => {
  it('does not bump the schema epoch', () => {
    const epoch = readFileSync(path.resolve(__dirname, '../../deploy/SCHEMA_EPOCH'), 'utf8').trim();
    // 3 when this migration shipped; 20261224170000 (the Uber trips pull's run ledger dropped) moved it to 4.
    expect(epoch).toBe('4');
  });
});
