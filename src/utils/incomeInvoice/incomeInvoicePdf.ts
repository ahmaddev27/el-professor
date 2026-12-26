/**
 * Draws an Umsatzrechnung through the shared period frame. It draws what
 * `buildIncomeInvoiceDocument` made and computes no figure.
 */
import { renderTablePdf, CONTENT_W, PAD } from '../periodExport/pdfFrame';
import type { LogoImage } from '../periodExport/logoImage';
import { INVOICE_TOTALS_LABEL } from './documentText';
import type { InvoiceDocumentModel } from './documentModel';

/** Column widths in mm, in header order; they add up to `CONTENT_W`. */
export const COLUMN_W = [62, 43, 43, 43, 43, 43];
const ALIGN = ['left', 'right', 'right', 'right', 'right', 'right'] as const;

export function renderIncomeInvoicePdf(model: InvoiceDocumentModel, logo: LogoImage | null): Blob {
  return renderTablePdf({
    companyName: model.companyName,
    letterheadLines: model.letterheadLines,
    title: model.title,
    periodLine: model.periodLine,
    headers: model.headers,
    columnWidths: COLUMN_W,
    align: ALIGN,
    rows: model.rows.map(row => ({ cells: row.cells, muted: row.cancelled })),
    totals: [INVOICE_TOTALS_LABEL, ...model.totals],
    notes: [],
    createdAt: model.issuedAt,
  }, logo);
}

export { CONTENT_W, PAD };
