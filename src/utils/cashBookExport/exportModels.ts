/**
 * The Kassenübersicht in the two shapes the shared period export draws: the PDF frame's table model and the styled
 * workbook. Both carry what `buildCashBookDocument` made and add nothing up.
 */
import type { StyledWorkbookPayload } from '../../lib/workbookContract';
import type { PdfTableModel } from '../periodExport/pdfFrame';
import { periodFileName } from '../periodExport/fileName';
import { periodWorkbook, euros } from '../periodExport/workbook';
import { TOTALS_LABEL } from '../periodExport/text';
import { formatDate } from '../../components/ui/format';
import type { CashBookDocument } from './documentModel';
import { CASH_SUMMARY_FILE_PREFIX } from './documentText';

/** Millimetres per column (period, Einnahmen, Ausgaben); they add up to the frame's 277. */
const COLUMN_WIDTHS = [97, 90, 90] as const;

/** `Kassenuebersicht_<Firma>_<von>_<bis>.pdf`; the Excel of the same document carries the same name. */
export const cashBookFileName = (doc: CashBookDocument): string =>
  periodFileName(CASH_SUMMARY_FILE_PREFIX, doc.companyName, formatDate(doc.from), formatDate(doc.to));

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
    // In a 90 mm column a right edge leaves the amounts far from their header: `figures` centres the widest one.
    align: ['left', 'figures', 'figures'],
    rows: doc.rows.map(row => ({ cells: [row.periodText, row.incomeText, row.expenseText] })),
    totals: [TOTALS_LABEL, doc.totals.incomeText, doc.totals.expenseText],
    notes: [],
    summary: blockSummary(doc),
    createdAt,
  };
}

/** The period is text and the two figures euros as numbers, a week without a movement 0; the block sits under the table as notes. */
export function cashBookWorkbook(doc: CashBookDocument, logoPng: string | null): StyledWorkbookPayload {
  return periodWorkbook({
    sheetName: doc.title,
    title: doc.title,
    meta: [doc.periodLine],
    headers: doc.headers,
    kinds: ['text', 'money', 'money'],
    rows: doc.rows.map(row => [row.periodText, ...euros([row.incomeCents, row.expenseCents])]),
    totals: [null, ...euros([doc.totals.incomeCents, doc.totals.expenseCents])],
    notes: blockNotes(doc),
    companyName: doc.companyName,
    letterheadLines: doc.letterheadLines,
    logoPng,
  });
}
