/**
 * What the PDF draws, built from a stored invoice document alone: every figure is
 * the snapshot taken at issue, never a fresh read of `income`.
 */
import { formatDate, formatEuroCents } from '../../components/ui/format';
import { deriveColumns, sumFigures, type InvoiceColumns } from './columns';
import * as text from './documentText';
import { invoiceFileName } from './fileName';
import type { InvoiceFigures, InvoiceLetterhead, IssuedInvoice } from './types';

export interface DocumentLine {
  /** Date range, five money cells, invoice number. */
  cells: string[];
  cancelled: boolean;
}

export interface InvoiceDocumentModel {
  companyName: string;
  letterheadLines: string[];
  title: string;
  periodLine: string;
  subtitle: string;
  headers: readonly string[];
  rows: DocumentLine[];
  /** Live rows only. */
  totals: string[];
  issuedLine: string;
  footnote: string;
  issuedAt: Date;
  fileName: string;
}

const moneyCells = (columns: InvoiceColumns): string[] => [
  columns.bar, columns.transferred, columns.tips, columns.transferTotal, columns.totalExclTips,
].map(formatEuroCents);

const moneyOf = (figures: InvoiceFigures): string[] => moneyCells(deriveColumns(figures));

const letterheadLines = (head: InvoiceLetterhead): string[] => [
  head.streetLine,
  head.cityLine,
  head.email ? text.emailLine(head.email) : null,
  head.vatId ? text.vatLine(head.vatId) : null,
].filter((line): line is string => !!line);

/** `2026-12-21T09:00:00Z` → the calendar date in Berlin, `21.12.2026`. */
export const berlinDate = (instant: string): string =>
  new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric',
  }).format(new Date(instant));

export function buildIncomeInvoiceDocument(invoice: IssuedInvoice): InvoiceDocumentModel {
  const rows = [...invoice.rows].sort((a, b) => a.number - b.number);
  return {
    companyName: invoice.letterhead.name,
    letterheadLines: letterheadLines(invoice.letterhead),
    title: text.INVOICE_TITLE,
    periodLine: text.periodLine(formatDate(invoice.periodFrom), formatDate(invoice.periodTo)),
    subtitle: text.INVOICE_SUBTITLE,
    headers: text.INVOICE_HEADERS,
    rows: rows.map(row => ({
      cancelled: row.status === 'cancelled',
      cells: [
        text.periodText(formatDate(row.start), formatDate(row.end)),
        ...moneyOf(row),
        row.status === 'cancelled' ? text.cancelledNumber(row.number) : String(row.number),
      ],
    })),
    totals: moneyOf(sumFigures(rows.filter(row => row.status !== 'cancelled'))),
    issuedLine: text.issuedLine(berlinDate(invoice.issuedAt)),
    footnote: text.INVOICE_FOOTNOTE,
    issuedAt: new Date(invoice.issuedAt),
    fileName: invoiceFileName(
      invoice.letterhead.name, invoice.periodFrom, invoice.periodTo, rows.map(row => row.number),
    ),
  };
}

/** The characters helvetica's WinAnsi encoding can draw. */
const WIN_ANSI = /^[\x20-\x7E\xA0-\xFF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]*$/;

/** Whether part of the letterhead would print as the wrong characters. */
export function hasUnprintableLetterhead(head: InvoiceLetterhead): boolean {
  return [head.name, ...letterheadLines(head)].some(line => !WIN_ANSI.test(line));
}
