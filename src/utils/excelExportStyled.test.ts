/**
 * The house style of an operational export, as the payload describes it: the
 * company's letterhead, a title block, typed columns, a totals row and notes.
 * How it is drawn is asserted in deploy/export-service/tests.
 */
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildStyledExport, buildTableWorkbook, type ExportOptions } from './excelExport';
import { buildIncomeSheets } from './listExportSheets';
import type { Income } from '../types/receipt';

const OPTIONS: ExportOptions = {
  filename: 'belege',
  sheetTitle: 'BELEGE-TITEL',
  moduleName: 'Belege',
  filterSummary: ['Zeitraum: Oktober', 'Fahrer: Alle'],
  columns: [
    { key: 'nr', label: 'Belegnummer' },
    { key: 'preis', label: 'Literpreis', type: 'number3' },
    { key: 'betrag', label: 'Betrag', type: 'money' },
    { key: 'km', label: 'Kilometer', type: 'kilometres' },
    { key: 'anteil', label: 'Anteil', type: 'percent' },
  ],
  rows: [
    { nr: 'BEL-1', preis: 2.049, betrag: 41.47, km: 120345, anteil: 0.42 },
    { nr: 'BEL-2', preis: null, betrag: 0, km: undefined, anteil: 'kein Wert' },
  ],
  totals: { betrag: 41.47 },
  labels: { footer: 'Fussnote' },
};

const first = async (options: ExportOptions) => (await buildStyledExport([options])).sheets[0];

describe('the styled export payload', () => {
  it('is version 2 and carries title, module, filters and creation date', async () => {
    const payload = await buildStyledExport([OPTIONS]);
    const [sheet] = payload.sheets;
    expect(payload.version).toBe(2);
    expect(sheet).toMatchObject({ name: 'Belege', title: 'BELEGE-TITEL', subtitle: 'Belege', layout: 'table' });
    expect(sheet.meta?.[0]).toBe('Aktive Filter: Zeitraum: Oktober · Fahrer: Alle');
    expect(sheet.meta?.slice(-1)[0]).toMatch(/^Erstellt am \d{2}\.\d{2}\.\d{4}$/);
    expect(payload.pageLabel).toBe('Seite {page} von {pages}');
    expect(payload.letterhead).toBeUndefined();
  });

  it('keeps a missing figure empty, a real zero a zero and a percent the stored fraction', async () => {
    const sheet = await first(OPTIONS);
    expect(sheet.columns.map(c => c.kind)).toEqual(['text', 'number3', 'money', 'kilometres', 'percent']);
    expect(sheet.rows).toEqual([['BEL-1', 2.049, 41.47, 120345, 0.42], ['BEL-2', null, 0, null, null]]);
    expect(sheet.totals).toEqual({ label: 'Gesamt  (2 Einträge)', cells: [null, null, 41.47, null, null] });
    expect(sheet.notes).toEqual(['Fussnote']);
  });

  it('says so in a note when there is nothing to list', async () => {
    const sheet = await first({ ...OPTIONS, rows: [] });
    expect(sheet.rows).toEqual([]);
    expect(sheet.notes?.[0]).toMatch(/Keine Daten/);
  });

  it('carries the letterhead it is given and survives a logo that cannot be loaded', async () => {
    const lines = [{ text: 'Muster Fahrdienst GmbH', role: 'name' as const }];
    const payload = await buildStyledExport([{ ...OPTIONS, letterhead: { lines, logoUrl: 'http://127.0.0.1:9/none.png' } }]);
    expect(payload.letterhead).toEqual({ lines });
  });

  it('carries no mark of ours anywhere', async () => {
    expect(JSON.stringify(await buildStyledExport([OPTIONS]))).not.toMatch(/professor/i);
  });

  it('refuses a numeric total it would otherwise drop', async () => {
    await expect(buildStyledExport([{ ...OPTIONS, totals: { betrag: '+2.00 / -1.00' } }])).rejects.toThrow(/"betrag" is not a number/);
  });

  it('leaves a blank numeric total empty', async () => {
    expect((await first({ ...OPTIONS, totals: { betrag: '' } })).totals?.cells[2]).toBeNull();
  });

  it('refuses a totals entry on the first column', async () => {
    await expect(buildStyledExport([{ ...OPTIONS, totals: { nr: 'x' } }])).rejects.toThrow(/can never be rendered/);
  });

  it('numbers a repeated sheet name', async () => {
    const payload = await buildStyledExport([OPTIONS, OPTIONS]);
    expect(payload.sheets.map(s => s.name)).toEqual(['Belege', 'Belege (2)']);
  });

  it('leaves buildTableWorkbook, which the monthly plan documents still use, with its bands', () => {
    const sheet = buildTableWorkbook(OPTIONS).Sheets.Belege;
    expect(XLSX.utils.encode_cell({ r: 1, c: 0 })).toBe('A2');
    expect((sheet.A2 as { v: string }).v).toBe('BELEGE-TITEL');
  });

  it('a real caller (Umsätze, Anteil by type) sends a real percentage', async () => {
    const income = (type: string, amount: number) => ({ id: type, driver_name: 'Ali', type, amount, description: '', date: '2026-10-01' }) as unknown as Income;
    const [, byType] = buildIncomeSheets([income('umsatz', 75), income('trinkgeld', 25)], '2026-10-01', '2026-10-31');
    const sheet = await first(byType);
    expect(sheet.columns.map(c => [c.header, c.kind])).toContainEqual(['Anteil', 'percent']);
    const shares = sheet.rows.map(row => row[2]);
    expect(shares).toContain(0.75);
    expect(shares).toContain(0.25);
  });
});
