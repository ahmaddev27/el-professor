/**
 * Draws the Umsatzübersicht through the shared period frame. It draws what
 * `buildIncomeExportDocument` made and computes no figure.
 */
import { renderTablePdf, CONTENT_W, PAD } from '../periodExport/pdfFrame';
import type { LogoImage } from '../periodExport/logoImage';
import type { TextPictureDrawer } from '../periodExport/textPicture';
import { TOTALS_LABEL } from '../periodExport/text';
import type { InvoiceDocumentModel } from './documentModel';

/** Column widths in mm, in header order; they add up to `CONTENT_W`. */
export const COLUMN_W = [62, 43, 43, 43, 43, 43];
const ALIGN = ['left', 'right', 'right', 'right', 'right', 'right'] as const;

export function renderIncomeExportPdf(
  model: InvoiceDocumentModel, logo: LogoImage | null, picture?: TextPictureDrawer,
): Blob {
  return renderTablePdf({
    companyName: model.companyName,
    letterheadLines: model.letterheadLines,
    title: model.title,
    periodLine: model.periodLine,
    headers: model.headers,
    columnWidths: COLUMN_W,
    align: ALIGN,
    rows: model.rows.map(row => ({ cells: row.cells })),
    totals: [TOTALS_LABEL, ...model.totals],
    notes: model.notes,
    createdAt: model.createdAt,
  }, logo, picture);
}

export { CONTENT_W, PAD };
