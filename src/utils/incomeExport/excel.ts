/**
 * The Umsatzübersicht as a styled workbook. It carries what
 * `buildIncomeExportDocument` made for the PDF, and computes no figure: money
 * travels as the model's own cents, written as euros. The workbook names the
 * company and nobody else.
 */
import type { ColumnKind, StyledWorkbookPayload } from '../../lib/workbookContract';
import { euros, periodWorkbook } from '../periodExport/workbook';
import type { InvoiceDocumentModel } from './documentModel';

/** Date range (text), then five money columns. */
const kindOf = (index: number): ColumnKind => (index === 0 ? 'text' : 'money');

export function incomeExportWorkbook(
  model: InvoiceDocumentModel,
  logoPng: string | null,
): StyledWorkbookPayload {
  return periodWorkbook({
    sheetName: model.title,
    title: model.title,
    meta: [model.periodLine],
    headers: model.headers,
    kinds: model.headers.map((_, i) => kindOf(i)),
    rows: model.rows.map(row => [row.cells[0], ...euros(row.cents)]),
    totals: [null, ...euros(model.totalsCents)],
    notes: model.notes.length > 0 ? model.notes : undefined,
    companyName: model.companyName,
    letterheadLines: model.letterheadLines,
    logoPng,
  });
}
