/**
 * What the PDF draws and the Excel carries, built from the answer of
 * `income_invoice_preview` for the printed range. Every figure is the database's
 * own sum for that range; this module only formats and adds the lines up through
 * `sumFigures`. Nothing is issued or numbered.
 */
import { formatDate, formatEuroCents } from '../../components/ui/format';
import { deriveColumns, sumFigures, type InvoiceColumns } from './columns';
import { distinctRanges } from './period';
import * as text from './text';
import { exportExcelName, exportPdfName } from './fileName';
import { letterheadLines } from '../periodExport/letterhead';
import type { DateRange, InvoiceFigures, InvoicePreview } from './types';

export interface DocumentLine {
  /** Date range, five money cells. */
  cells: string[];
  /** The five money cells as the integer cents they were written from. */
  cents: number[];
}

export interface InvoiceDocumentModel {
  companyName: string;
  letterheadLines: string[];
  title: string;
  periodLine: string;
  headers: readonly string[];
  rows: DocumentLine[];
  totals: string[];
  totalsCents: number[];
  /** One line for each booked stretch the period's edge cuts through. */
  notes: string[];
  createdAt: Date;
  pdfFileName: string;
  excelFileName: string;
}

const moneyColumns = (columns: InvoiceColumns): number[] => [
  columns.bar, columns.transferred, columns.tips, columns.transferTotal, columns.totalExclTips,
];

const centsOf = (figures: InvoiceFigures): number[] => moneyColumns(deriveColumns(figures));

const rangeCell = (range: DateRange): string => text.periodText(formatDate(range.start), formatDate(range.end));

/** `printed` is the range the preview was asked for: its end is already cut to the last completed day. */
export function buildIncomeExportDocument(
  preview: InvoicePreview, printed: DateRange, createdAt: Date,
): InvoiceDocumentModel {
  const totalsCents = centsOf(sumFigures(preview.segments));
  const company = preview.letterhead.name;
  return {
    companyName: company,
    letterheadLines: letterheadLines(preview.letterhead),
    title: text.EXPORT_TITLE,
    periodLine: text.periodLine(formatDate(printed.start), formatDate(printed.end)),
    headers: text.EXPORT_HEADERS,
    rows: preview.segments.map(segment => {
      const cents = centsOf(segment);
      return { cents, cells: [rangeCell(segment), ...cents.map(formatEuroCents)] };
    }),
    totals: totalsCents.map(formatEuroCents),
    totalsCents,
    notes: distinctRanges(preview.cutRows).map(row => text.cutRowNote(formatDate(row.start), formatDate(row.end))),
    createdAt,
    pdfFileName: exportPdfName(company, printed.start, printed.end),
    excelFileName: exportExcelName(company, printed.start, printed.end),
  };
}
