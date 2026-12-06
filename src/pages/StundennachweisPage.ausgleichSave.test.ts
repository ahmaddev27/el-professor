import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

import { storageRowsOfPage, type DayRow } from './StundennachweisPage';

/**
 * A re-save on /stundennachweis must not keep an Ausgleich the Monatsplanung
 * stored: DocumentsPage prints the disclosure from generation_settings_json
 * over the rows, and these rows may have been edited by hand.
 */

const PAGE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'StundennachweisPage.tsx'), 'utf8');

function row(extra: Record<string, unknown> = {}): DayRow {
  return {
    date: new Date(2026, 2, 2),
    dayIndex: 2,
    von1: '07:45',
    bis1: '12:00',
    grundlohn: '04:15',
    ...extra,
  } as unknown as DayRow;
}

describe('storageRowsOfPage', () => {
  it('strips both Ausgleich keys and keeps every other key and the date_key', () => {
    const [out] = storageRowsOfPage([row({ ausgleich_min: 15, ausgleich_side: 'before' })], 2026, 3);
    expect('ausgleich_min' in out).toBe(false);
    expect('ausgleich_side' in out).toBe(false);
    expect('date' in out).toBe(false);
    expect(out).toMatchObject({ dayIndex: 2, von1: '07:45', bis1: '12:00', grundlohn: '04:15', date_key: '2026-03-02' });
  });

  it('leaves a row without the keys as it is', () => {
    const [out] = storageRowsOfPage([row()], 2026, 3);
    expect(Object.keys(out).sort()).toEqual(['bis1', 'date_key', 'dayIndex', 'grundlohn', 'von1']);
  });
});

describe('handleSave', () => {
  const save = PAGE.slice(PAGE.indexOf('const handleSave = async'));
  const upsert = save.slice(save.indexOf('.upsert({'), save.indexOf("{ onConflict: 'company_id,driver_id,month,year' }"));

  it('clears the stored Ausgleich disclosure in the upsert', () => {
    expect(upsert).toContain('generation_settings_json: null');
  });

  it('builds its rows through the helper', () => {
    expect(save.slice(0, save.indexOf('.upsert({'))).toContain('storageRowsOfPage(rows, selYear, selMonth)');
  });
});
