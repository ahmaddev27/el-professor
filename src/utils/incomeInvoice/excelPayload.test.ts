import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatEuroCents } from '../../components/ui/format';
import type { StyledWorkbookPayload } from '../../lib/workbookContract';
import { buildIncomeInvoiceDocument, type InvoiceDocumentModel } from './documentModel';
import { incomeInvoiceWorkbook } from './excelPayload';
import { excelFileName } from './fileName';
import { sampleInvoice } from './sampleInvoice';

/** The document the export service's pytest builds; both sides read one file. */
const FIXTURE = 'deploy/export-service/tests/fixtures/income_invoice.json';

function cancelledSample() {
  const invoice = sampleInvoice(3);
  invoice.rows[1].status = 'cancelled';
  return invoice;
}

/** Every cell of the sheet written back as the PDF writes it. */
function printed(payload: StyledWorkbookPayload): string[][] {
  const [sheet] = payload.sheets;
  return [...sheet.rows, sheet.totals!.cells].map(row =>
    row.map(cell => (typeof cell === 'number' ? formatEuroCents(Math.round(cell * 100)) : String(cell ?? ''))),
  );
}

const pdfTable = (model: InvoiceDocumentModel): string[][] => [
  ...model.rows.map(row => row.cells),
  ['', ...model.totals],
];

describe('the Umsatzrechnung workbook', () => {
  const model = buildIncomeInvoiceDocument(cancelledSample());
  const payload = incomeInvoiceWorkbook(model, null);

  it('prints exactly the figures, rows and numbers of the PDF', () => {
    expect(printed(payload)).toEqual(pdfTable(model));
  });

  it('control: one cent of difference is seen', () => {
    const tampered = incomeInvoiceWorkbook(
      { ...model, totalsCents: model.totalsCents.map((v, i) => (i === 0 ? v + 1 : v)) }, null,
    );
    expect(printed(tampered)).not.toEqual(pdfTable(model));
  });

  it('carries the title, period and letterhead of the PDF, and nothing of the four hidden items', () => {
    const [sheet] = payload.sheets;
    expect(sheet.title).toBe(model.title);
    expect(sheet.subtitle).toBeUndefined();
    expect(sheet.meta).toEqual([model.periodLine]);
    expect(sheet.notes).toBeUndefined();
    expect(sheet.columns).toHaveLength(6);
    expect(JSON.stringify(payload)).not.toMatch(/Dashboard|Rechnungsnummer|Erstellt am|Ein Tag umfasst/);
    expect(sheet.columns.map(c => c.header)).toEqual([...model.headers]);
    expect(payload.letterhead!.lines.map(l => l.text)).toEqual([model.companyName, ...model.letterheadLines]);
    expect(payload.letterhead!.logo).toBeUndefined();
    expect(incomeInvoiceWorkbook(model, 'UE5H').letterhead!.logo).toEqual({ png: 'UE5H' });
  });

  it('writes every amount column as money and only the period as text', () => {
    expect(payload.sheets[0].columns.map(c => c.kind)).toEqual(['text', 'money', 'money', 'money', 'money', 'money']);
    expect(payload.sheets[0].rows[1][0]).toBe('12.01.2026 bis 18.01.2026 (storniert)');
  });

  it('names nothing but the company', () => {
    expect(JSON.stringify(payload)).not.toMatch(/professor/i);
    expect(excelFileName(model.fileName)).toBe('Rechnung_Muster_Fahrdienst_GmbH_2026-01-05_2026-01-25_Nr_100-102.xlsx');
  });

  it('is the document the export service is tested with', () => {
    expect(payload).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });
});
