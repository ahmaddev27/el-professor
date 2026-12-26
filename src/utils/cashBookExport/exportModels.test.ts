import { describe, expect, it } from 'vitest';
import { loadCashLedger } from './loadCashLedger';
import { buildCashBookDocument } from './documentModel';
import { CASH_BOOK_LABELS } from './documentText';
import { cashBookFileName, cashBookPdfModel, cashBookWorkbook } from './exportModels';
import { COMPANY, MONTH, ledgerClient } from './testLedger';

async function doc() {
  const entries = await loadCashLedger({
    client: ledgerClient(MONTH).client as never, companyId: COMPANY, from: '2026-11-01', to: '2026-11-30',
    ledgerInScope: true, labels: CASH_BOOK_LABELS, loadLabels: { income: 'a', belege: 'b', movements: 'c' },
  });
  return buildCashBookDocument({
    entries, from: '2026-11-01', to: '2026-11-30', companyName: 'Beispiel Taxi GmbH', letterheadLines: ['Musterweg 1'],
  });
}

describe('Kassenbuch PDF model and workbook', () => {
  it('fits the frame: column widths add up to 277 mm and every row has six cells', async () => {
    const model = cashBookPdfModel(await doc(), new Date('2026-12-01T10:00:00Z'));
    expect(model.columnWidths.reduce((a, b) => a + b, 0)).toBe(277);
    expect(model.rows.every(row => row.cells.length === 6)).toBe(true);
    expect(model.totals).toHaveLength(6);
    expect(model.summary?.[(model.summary?.length ?? 1) - 1]).toMatchObject({ label: 'Saldo des Zeitraums', bold: true });
  });

  it('writes dates as dates and money as numbers, with a totals row', async () => {
    const d = await doc();
    const payload = cashBookWorkbook(d, null);
    const sheet = payload.sheets[0];
    expect(sheet.columns.map(c => c.kind)).toEqual(['date', 'text', 'text', 'text', 'money', 'money']);
    expect(sheet.rows[0][0]).toEqual({ t: 'd', v: d.rows[0].isoDate });
    const moneyCells = sheet.rows.flatMap(row => [row[4], row[5]]).filter(v => v !== null);
    expect(moneyCells.every(v => typeof v === 'number')).toBe(true);
    expect(sheet.totals?.cells.slice(4)).toEqual([d.totals.incomeCents / 100, d.totals.expenseCents / 100]);
  });

  it('names the company, never the product, in the file name, the PDF model and the workbook', async () => {
    const d = await doc();
    expect(cashBookFileName(d)).toBe('Kassenbuch_Beispiel_Taxi_GmbH_01.11.2026_30.11.2026.pdf');
    const all = JSON.stringify([cashBookPdfModel(d, new Date(0)), cashBookWorkbook(d, null)]);
    expect(all).not.toMatch(/El-Professor|El Professor|ElProfessor/i);
  });
});
