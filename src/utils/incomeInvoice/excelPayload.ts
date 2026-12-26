/**
 * The Umsatzrechnung as a styled workbook. It carries what
 * `buildIncomeInvoiceDocument` made for the PDF, and computes no figure: money
 * travels as the model's own cents, written as euros. The workbook names the
 * company and nobody else.
 */
import type { ColumnKind, StyledWorkbookPayload } from '../../lib/workbookContract';
import { buildStyledWorkbook } from '../styledWorkbookPayload';
import type { InvoiceDocumentModel } from './documentModel';
import { INVOICE_PAGE_LABEL, INVOICE_TOTALS_LABEL } from './documentText';

const euros = (cents: readonly number[]): number[] => cents.map(value => value / 100);

/** Date range (text: a cancelled one says so), then five money columns. */
const kindOf = (index: number): ColumnKind => (index === 0 ? 'text' : 'money');

export function incomeInvoiceWorkbook(
  model: InvoiceDocumentModel,
  logoPng: string | null,
): StyledWorkbookPayload {
  const columns = model.headers.map((header, i) => ({ header, kind: kindOf(i) }));
  return buildStyledWorkbook({
    sheets: [{
      name: model.title,
      title: model.title,
      meta: [model.periodLine],
      columns,
      rows: model.rows.map(row => [row.cells[0], ...euros(row.cents)]),
      totals: { label: INVOICE_TOTALS_LABEL, cells: [null, ...euros(model.totalsCents)] },
    }],
    letterhead: {
      lines: [
        { role: 'name', text: model.companyName },
        ...model.letterheadLines.map(text => ({ role: 'line' as const, text })),
      ],
      ...(logoPng ? { logo: { png: logoPng } } : {}),
    },
    pageLabel: INVOICE_PAGE_LABEL,
  });
}
