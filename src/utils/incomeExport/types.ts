/** The shapes `income_invoice_preview` answers with, as the screen holds them. */
import type { DateRange, Letterhead } from '../periodExport/types';

export type { DateRange };
export type SplitMode = 'weekly' | 'single';

/** The four stored figures of one line, in integer cents. */
export interface InvoiceFigures {
  bargeldCents: number;
  umsatzCents: number;
  trinkgeldCents: number;
  aktionenCents: number;
}

export interface InvoiceSegment extends DateRange, InvoiceFigures {
  uberRows: number;
  handRowsExcluded: number;
  daysWithoutUber: number;
}

export type InvoiceLetterhead = Letterhead;

export interface InvoicePreview {
  segments: InvoiceSegment[];
  cutRows: DateRange[];
  hand: InvoiceFigures & { rows: number };
  uberRows: number;
  unmatchedRows: number;
  daysWithoutUber: string[];
  completedDay: string;
  latestIssuableDay: string;
  issuableFrom: string;
  history: 'open' | 'waiting' | 'none';
  letterhead: InvoiceLetterhead;
}
