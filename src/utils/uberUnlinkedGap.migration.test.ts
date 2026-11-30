/**
 * The unlinked gap (20261130110000), read as text. The RLS kit executes it
 * (`tests/rls/uber-daily-pull.sql` §16, `partner-certain-link.sql` and
 * `driver-defaults.sql`); these are the properties a later edit could lose
 * without the kit's run being the first to say so.
 *
 * - The two restated functions are their previous body plus exactly the edits
 *   this migration names, so a restatement cannot have dropped something on
 *   the way: the writer (income_uber_day_sync, from 20261130100000) gains the
 *   unlinked term in its outcome and a rewritten comment; the placement
 *   (partner_place_earners, from 20261128120000) gains the proposal's address
 *   and phone on creation and a pending row for a held earner.
 * - What the run records about an unlinked earner is a name and a reason,
 *   never an id: the column's CHECK, the recording function and the driver
 *   delete guard's exclusion say so together.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (file: string): string =>
  readFileSync(path.resolve(__dirname, '../../supabase/migrations', file), 'utf8');

const GAP_SQL = read('20261130110000_uber_pull_unlinked_gap.sql');
const DAILY_SQL = read('20261130100000_uber_pull_daily_for_every_company.sql');
const UNLINK_SQL = read('20261128120000_partner_driver_unlink.sql');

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

const REASONS = [
  'too_many', 'name_missing', 'name_ambiguous', 'name_inactive', 'name_taken', 'rejected',
  'unlinked', 'limit_reached', 'run_not_open', 'company_blocked', 'not_linked',
];

describe('income_uber_day_sync, restated', () => {
  const before = definitionIn(DAILY_SQL, 'public.income_uber_day_sync');
  const after = definitionIn(GAP_SQL, 'public.income_uber_day_sync');

  it('is 20261130100000\'s writer plus the unlinked term and one rewritten comment', () => {
    let reverted = undo(after,
      `      WHEN jsonb_array_length(v_run.unmatched) + jsonb_array_length(v_run.skipped)
           + jsonb_array_length(v_run.unlinked) > 0 THEN 'imported_with_gap'`,
      `      WHEN jsonb_array_length(v_run.unmatched) + jsonb_array_length(v_run.skipped) > 0 THEN 'imported_with_gap'`);
    reverted = undo(reverted,
      `    -- A row for a driver with no confirmed link is refused. Since 20261130110000
    -- the job sends no such row: it records the earner on the run first
    -- (uber_pull_note_unlinked) and writes the linked drivers, so this refusal
    -- is reached only when a link is taken apart between the job's read and
    -- this write.`,
      `    -- A driver with money and no confirmed link stops the whole day, as in the
    -- system writer: the job places such earners before it writes.`);
    expect(reverted).toBe(before);
  });

  it('still refuses a row for an unlinked driver, the race the comment names', () => {
    expect(after).toContain("'driver_not_linked'");
  });

  it('calls a day with a recorded unlinked earner a gap, never imported', () => {
    const folded = after.replace(/\s+/g, ' ');
    const gap = folded.indexOf("+ jsonb_array_length(v_run.unlinked) > 0 THEN 'imported_with_gap'");
    expect(gap).toBeGreaterThan(-1);
    expect(gap).toBeLessThan(folded.indexOf("THEN 'imported'", gap));
  });

  it('keeps its attributes and its service-role-only grant', () => {
    expect(headerOf(after)).toBe(headerOf(before));
    expect(GAP_SQL).toContain("'public.income_uber_day_sync(uuid, jsonb, jsonb)'");
  });
});

describe('partner_place_earners, restated', () => {
  const before = definitionIn(UNLINK_SQL, 'app_private.partner_place_earners');
  const after = definitionIn(GAP_SQL, 'app_private.partner_place_earners');

  it('is 20261128120000\'s placement plus the three edits and nothing else', () => {
    let reverted = undo(after, '  v_link_id uuid;\n  v_email   text;\n', '  v_link_id uuid;\n');
    const contact = after.slice(
      after.indexOf("      -- 20261130110000: what the earnings do not carry"),
      after.indexOf('      BEGIN\n        INSERT INTO public.drivers'),
    );
    expect(contact).toContain("v_email := nullif(lower(btrim(coalesce(v_link.proposed_email, ''))), '');");
    reverted = undo(reverted, contact, '');
    reverted = undo(reverted,
      `        INSERT INTO public.drivers (name, company_id, status, email, phone)
        VALUES (v_name, p_company, p_new_status,
                v_email, app_private.partner_normalise_phone(v_link.proposed_phone))`,
      `        INSERT INTO public.drivers (name, company_id, status)
        VALUES (v_name, p_company, p_new_status)`);
    const held = after.slice(
      after.indexOf('      -- 20261130110000: an earner the nightly rule holds'),
      after.indexOf('      END IF;\n', after.indexOf("AND v_reason IN ('name_missing'")) + '      END IF;\n'.length,
    );
    reverted = undo(reverted, held, '');
    expect(reverted).toBe(before);
  });

  it('cleans the proposal\'s address exactly as the roster import does', () => {
    const importBody = definitionIn(UNLINK_SQL, 'public.partner_drivers_import');
    for (const line of [
      "v_email := nullif(lower(btrim(coalesce(v_link.proposed_email, ''))), '');",
      "IF v_email IS NOT NULL AND v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$' THEN",
      'app_private.partner_normalise_phone(v_link.proposed_phone)',
    ]) {
      expect(importBody, line).toContain(line);
      expect(after, line).toContain(line);
    }
  });

  it('writes a pending proposal only for the four reasons a person decides, in the nightly mode', () => {
    const folded = after.replace(/\s+/g, ' ');
    expect(folded).toContain(
      "IF p_new_status = 'active' AND v_reason IN ('name_missing', 'name_ambiguous', 'name_inactive', 'name_taken') THEN",
    );
    // A row a person rejected or unlinked is never reopened by the job.
    expect(folded).toContain(
      'WHERE l.status = \'pending\' AND l.unlinked_at IS NULL AND l.decision_reason IS DISTINCT FROM EXCLUDED.decision_reason;',
    );
  });

  it('still names who made a link only through p_caller, never the session', () => {
    expect(after).toContain('v_driver, p_caller, v_method)');
    expect(after).not.toContain('auth.uid()');
    expect(headerOf(after)).toBe(headerOf(before));
  });
});

describe('uber_pull_runs.unlinked holds a name and a reason, never an id', () => {
  it('a CHECK closes the column to the job\'s reasons and two string keys', () => {
    const check = GAP_SQL.slice(
      GAP_SQL.indexOf('ADD CONSTRAINT uber_pull_runs_unlinked_check'),
      GAP_SQL.indexOf('COMMENT ON COLUMN public.uber_pull_runs.unlinked'),
    );
    for (const reason of REASONS) expect(check, reason).toContain(`"${reason}"`);
    expect(check).toContain('jsonb_array_length(unlinked) > 200');
  });

  it('the recording function takes the same reasons and keeps only the two keys', () => {
    const fn = definitionIn(GAP_SQL, 'public.uber_pull_note_unlinked');
    expect(headerOf(fn)).toMatch(/SECURITY DEFINER\s+SET search_path = pg_catalog, public/);
    for (const reason of REASONS) expect(fn, reason).toContain(`'${reason}'`);
    expect(fn).toContain('settled_at IS NULL');
    expect(fn).toMatch(/jsonb_build_object\(\s*'name',[\s\S]*?'reason',/);
  });

  it('is excluded from the driver delete guard with its reason, beside the restated list', () => {
    expect(GAP_SQL).toMatch(/\('uber_pull_runs', 'unlinked',\s*'[^']+/);
  });

  it('the grants leave the recording function to the service role alone', () => {
    expect(GAP_SQL).toContain("'public.uber_pull_note_unlinked(uuid, jsonb)'");
    expect(GAP_SQL).toMatch(/REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role/);
    expect(GAP_SQL).toMatch(/GRANT EXECUTE ON FUNCTION %s TO service_role/);
  });
});
