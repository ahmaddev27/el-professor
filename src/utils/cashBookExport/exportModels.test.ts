import { describe, expect, it } from 'vitest';
import { loadCashLedger } from './loadCashLedger';
import { buildCashBookDocument } from './documentModel';
import { CASH_BOOK_LABELS } from './documentText';
import { cashBookFileName, cashBookPdfModel, cashBookWorkbook } from './exportModels';
import { excelFileName } from '../periodExport/fileName';
import { COMPANY, MONTH, ledgerClient } from './testLedger';

async function load() {
  return loadCashLedger({
    client: ledgerClient(MONTH).client as never, companyId: COMPANY, from: '2026-11-01', to: '2026-11-30',
    ledgerInScope: true, labels: CASH_BOOK_LABELS, loadLabels: { income: 'a', belege: 'b', movements: 'c' },
  });
}

async function doc() {
  return buildCashBookDocument({
    entries: await load(), from: '2026-11-01', to: '2026-11-30', companyName: 'Beispiel Taxi GmbH', letterheadLines: ['Musterweg 1'],
  });
}

describe('Kassenübersicht PDF model and workbook', () => {
  it('fits the frame: three columns of 277 mm, one row per week, a totals row and the bold Saldo', async () => {
    const d = await doc();
    const model = cashBookPdfModel(d, new Date('2026-12-01T10:00:00Z'));
    expect(model.columnWidths.reduce((a, b) => a + b, 0)).toBe(277);
    // In a 90 mm column a right edge leaves the amounts far from their header (owner, 27.12.2026).
    expect(model.columnWidths).toEqual([97, 90, 90]);
    expect(model.align).toEqual(['left', 'figures', 'figures']);
    expect(model.headers).toEqual(['Datum (von ... bis ...)', 'Einnahmen (bar)', 'Ausgaben (bar)']);
    expect(model.rows.map(row => row.cells)).toEqual(d.rows.map(row => [row.periodText, row.incomeText, row.expenseText]));
    expect(model.totals).toEqual(['Summe', d.totals.incomeText, d.totals.expenseText]);
    expect(model.summary?.[(model.summary?.length ?? 1) - 1]).toMatchObject({ label: 'Saldo des Zeitraums', bold: true });
  });

  it('writes the period as text and the two figures as numbers, an empty week as 0, with a totals row', async () => {
    const d = await doc();
    const sheet = cashBookWorkbook(d, null).sheets[0];
    expect(sheet.columns.map(c => c.kind)).toEqual(['text', 'money', 'money']);
    expect(sheet.rows.map(row => row[0])).toEqual(d.rows.map(row => row.periodText));
    expect(sheet.rows.flatMap(row => [row[1], row[2]]).every(v => typeof v === 'number')).toBe(true);
    expect(sheet.rows[3].slice(1)).toEqual([0, 0]);
    expect(sheet.rows.map(row => row[2])).toContain(-22.5);
    expect(sheet.totals?.cells.slice(1)).toEqual([d.totals.incomeCents / 100, d.totals.expenseCents / 100]);
    expect(sheet.notes?.[(sheet.notes?.length ?? 1) - 1]).toBe(`Saldo des Zeitraums: ${d.saldo.text}`);
  });

  it('names no driver and no description in the PDF model or the workbook', async () => {
    const entries = await load();
    const d = buildCashBookDocument({ entries, from: '2026-11-01', to: '2026-11-30', companyName: 'Beispiel Taxi GmbH', letterheadLines: [] });
    const all = JSON.stringify([cashBookPdfModel(d, new Date(0)), cashBookWorkbook(d, null)]);
    const fallbacks: string[] = Object.values(CASH_BOOK_LABELS);
    const people = [...entries.map(e => e.driverName), ...entries.map(e => e.description)].filter(w => w && !fallbacks.includes(w));
    expect(people.length).toBeGreaterThan(0);
    for (const word of new Set(people)) expect(all).not.toContain(word);
  });

  it('names the company, never the product, in the file name, the PDF model and the workbook', async () => {
    const d = await doc();
    expect(cashBookFileName(d)).toBe('Kassenuebersicht_Beispiel_Taxi_GmbH_01.11.2026_30.11.2026.pdf');
    expect(excelFileName(cashBookFileName(d))).toBe('Kassenuebersicht_Beispiel_Taxi_GmbH_01.11.2026_30.11.2026.xlsx');
    const all = JSON.stringify([cashBookPdfModel(d, new Date(0)), cashBookWorkbook(d, null)]);
    expect(all).not.toMatch(/El-Professor|El Professor|ElProfessor/i);
    expect(cashBookWorkbook(d, null).sheets[0].title).toBe('Kassenübersicht');
  });
});
