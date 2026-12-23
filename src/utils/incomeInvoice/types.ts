/** The shapes `20261224130000_income_invoices.sql` answers with, as the screen holds them. */
export type SplitMode = 'weekly' | 'single';
export type InvoiceStatus = 'issued' | 'cancelled';

/** The four stored figures of one line, in integer cents. */
export interface InvoiceFigures {
  bargeldCents: number;
  umsatzCents: number;
  trinkgeldCents: number;
  aktionenCents: number;
}

export interface DateRange {
  start: string;
  end: string;
}

export interface InvoiceSegment extends DateRange, InvoiceFigures {
  uberRows: number;
  handRowsExcluded: number;
  daysWithoutUber: number;
}

export interface InvoiceLetterhead {
  name: string;
  streetLine: string | null;
  cityLine: string | null;
  email: string | null;
  vatId: string | null;
  logoPath: string | null;
}

export interface OverlappingInvoice extends DateRange {
  number: number;
}

export interface InvoicePreview {
  segments: InvoiceSegment[];
  cutRows: DateRange[];
  hand: InvoiceFigures & { rows: number };
  uberRows: number;
  unmatchedRows: number;
  daysWithoutUber: string[];
  overlapping: OverlappingInvoice[];
  completedDay: string;
  latestIssuableDay: string;
  issuableFrom: string;
  history: 'open' | 'waiting' | 'none';
  letterhead: InvoiceLetterhead;
  letterheadComplete: boolean;
  nextNumber: number | null;
}

export interface InvoiceRow extends InvoiceFigures, DateRange {
  id: string;
  number: number;
  status: InvoiceStatus;
  cancelReason: string | null;
}

/** One issued document with its rows: everything a re-print needs, frozen at issue. */
export interface IssuedInvoice {
  id: string;
  periodFrom: string;
  periodTo: string;
  splitMode: SplitMode;
  issuedAt: string;
  letterhead: InvoiceLetterhead;
  rows: InvoiceRow[];
}
