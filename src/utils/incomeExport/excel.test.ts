import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatEuroCents } from '../../components/ui/format';
import type { StyledWorkbookPayload } from '../../lib/workbookContract';
import { buildIncomeExportDocument, type InvoiceDocumentModel } from './documentModel';
import { incomeExportWorkbook } from './excel';
import { samplePreview, sampleSegments } from './samplePreview';

/** The document the export service's pytest builds; both sides read one file. */
const FIXTURE = 'deploy/export-service/tests/fixtures/income_export.json';

const CUT = [{ start: '2026-01-02', end: '2026-01-06' }];

function sampleModel(): InvoiceDocumentModel {
  const preview = samplePreview({ segments: sampleSegments(3), cutRows: CUT });
  return buildIncomeExportDocument(preview, { start: '2026-01-05', end: '2026-01-25' }, new Date('2026-02-15T11:00:00Z'));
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

describe('the Umsatzübersicht workbook', () => {
  const model = sampleModel();
  const payload = incomeExportWorkbook(model, null);

  it('prints exactly the figures and rows of the PDF', () => {
    expect(printed(payload)).toEqual(pdfTable(model));
  });

  it('control: one cent of difference is seen', () => {
    const tampered = incomeExportWorkbook(
      { ...model, totalsCents: model.totalsCents.map((v, i) => (i === 0 ? v + 1 : v)) }, null,
    );
    expect(printed(tampered)).not.toEqual(pdfTable(model));
  });

  it('carries the title, period, letterhead and the cut line of the PDF, and nothing of the hidden items', () => {
    const [sheet] = payload.sheets;
    expect(sheet.title).toBe('Umsatzübersicht');
    expect(sheet.subtitle).toBeUndefined();
    expect(sheet.meta).toEqual([model.periodLine]);
    expect(sheet.notes).toEqual([
      'Nicht enthalten: Buchungen vom 02.01.2026 bis 06.01.2026, sie reichen über den Zeitraum hinaus.',
    ]);
    expect(sheet.columns).toHaveLength(6);
    expect(JSON.stringify(payload)).not.toMatch(/Dashboard|Rechnungsnummer|Erstellt am|Ein Tag umfasst/);
    expect(sheet.columns.map(c => c.header)).toEqual([...model.headers]);
    expect(payload.letterhead!.lines.map(l => l.text)).toEqual([model.companyName, ...model.letterheadLines]);
    expect(payload.letterhead!.logo).toBeUndefined();
    expect(incomeExportWorkbook(model, 'UE5H').letterhead!.logo).toEqual({ png: 'UE5H' });
  });

  it('writes no notes at all when nothing is cut', () => {
    const clean = buildIncomeExportDocument(
      samplePreview({ segments: sampleSegments(1) }), { start: '2026-01-05', end: '2026-01-11' }, new Date(),
    );
    expect(incomeExportWorkbook(clean, null).sheets[0].notes).toBeUndefined();
  });

  it('writes every amount column as money and only the period as text', () => {
    expect(payload.sheets[0].columns.map(c => c.kind)).toEqual(['text', 'money', 'money', 'money', 'money', 'money']);
    expect(payload.sheets[0].rows[1][0]).toBe('12.01.2026 bis 18.01.2026');
  });

  it('names nothing but the company', () => {
    expect(JSON.stringify(payload)).not.toMatch(/professor/i);
  });

  it('is the document the export service is tested with', () => {
    if (process.env.WRITE_FIXTURE) writeFileSync(FIXTURE, `${JSON.stringify(payload, null, 2)}\n`);
    expect(payload).toEqual(JSON.parse(readFileSync(FIXTURE, 'utf8')));
  });
});
