/**
 * The Kassenbuch document in the two shapes the shared period export draws: the PDF frame's table model and the
 * styled workbook. Both carry what `buildCashBookDocument` made and add nothing up.
 */
import type { StyledWorkbookPayload } from '../../lib/workbookContract';
import type { PdfTableModel } from '../periodExport/pdfFrame';
import { periodFileName } from '../periodExport/fileName';
import { periodWorkbook, euros } from '../periodExport/workbook';
import { TOTALS_LABEL } from '../periodExport/text';
import { formatDate } from '../../components/ui/format';
import type { CashBookDocument } from './documentModel';

/** Millimetres per column; they add up to the frame's 277. */
const COLUMN_WIDTHS = [24, 28, 50, 105, 35, 35] as const;

export const cashBookFileName = (doc: CashBookDocument): string =>
  periodFileName(doc.title, doc.companyName, formatDate(doc.from), formatDate(doc.to));

const blockNotes = (doc: CashBookDocument): string[] =>
  [...doc.block, doc.saldo].map(item => `${item.label}: ${item.text}`);

/** The PDF draws the block as label and figure; the Saldo, the line the others add up to, in bold. */
const blockSummary = (doc: CashBookDocument): NonNullable<PdfTableModel['summary']> => [
  ...doc.block.map(item => ({ label: item.label, value: item.text })),
  { label: doc.saldo.label, value: doc.saldo.text, bold: true },
];

export function cashBookPdfModel(doc: CashBookDocument, createdAt: Date): PdfTableModel {
  return {
    companyName: doc.companyName,
    letterheadLines: doc.letterheadLines,
    title: doc.title,
    periodLine: doc.periodLine,
    headers: doc.headers,
    columnWidths: COLUMN_WIDTHS,
    align: ['left', 'left', 'left', 'left', 'right', 'right'],
    rows: doc.rows.map(row => ({ cells: row.cells })),
    totals: [TOTALS_LABEL, '', '', '', doc.totals.incomeText, doc.totals.expenseText],
    notes: [],
    summary: blockSummary(doc),
    createdAt,
  };
}

/** Dates are dates and money is euros as numbers; the block sits under the table as notes. */
export function cashBookWorkbook(doc: CashBookDocument, logoPng: string | null): StyledWorkbookPayload {
  return periodWorkbook({
    sheetName: doc.title,
    title: doc.title,
    meta: [doc.periodLine],
    headers: doc.headers,
    kinds: ['date', 'text', 'text', 'text', 'money', 'money'],
    rows: doc.rows.map(row => [
      row.isoDate, row.cells[1], row.cells[2], row.cells[3],
      row.incomeCents ? euros([row.incomeCents])[0] : null,
      row.expenseCents ? euros([row.expenseCents])[0] : null,
    ]),
    totals: [null, null, null, null, ...euros([doc.totals.incomeCents, doc.totals.expenseCents])],
    notes: blockNotes(doc),
    companyName: doc.companyName,
    letterheadLines: doc.letterheadLines,
    logoPng,
  });
}
