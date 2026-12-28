import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CORRECTION_DAYS, MAX_PERIOD_DAYS } from './rules';

// The later file restates two of the functions, so both are read.
const sql = ['20261224130000_income_invoices', '20261224140000_income_invoices_history_replay']
  .map(name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8'))
  .join('\n');

describe('Umsatzübersicht rules agree with the migration', () => {
  it('uses the same morning cut and correction window', () => {
    expect(sql).toContain(`interval '6 hours')::date - ${CORRECTION_DAYS}`);
  });

  it('caps the period at the same length', () => {
    expect(sql).toContain(`p_to - p_from > ${MAX_PERIOD_DAYS - 1}`);
  });
});
