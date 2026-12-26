/**
 * The German text of the Umsatzrechnung. It is a document a company sends to its
 * tax adviser, so it is German in every UI language and stays out of the
 * dictionaries (closed list in src/i18n/index.ts). The column headers are the
 * owner's words; do not reword them. The subtitle, the last column (invoice
 * number), the day footnote and the issue date of the footer were taken off on
 * 26.12.2026 by his decision: do not bring them back.
 */
export const INVOICE_TITLE = 'Rechnung';
export const INVOICE_HEADERS = [
  'Datum (von ... bis ...)',
  'Vom Rechnungsbetrag Bar erhalten',
  'Vom Rechnungsbetrag überwiesen',
  'Überwiesene Trinkgelder (Unversteuert)',
  'Überweisungssumme',
  'Gesamtbetrag ohne Trinkgeld (Versteuert)',
] as const;

export { emailLine, pageLine, periodLine, periodText, vatLine } from '../periodExport/text';
export { PAGE_LABEL as INVOICE_PAGE_LABEL, TOTALS_LABEL as INVOICE_TOTALS_LABEL } from '../periodExport/text';
/** A cancelled row says so behind its period: the sum leaves it out. */
export const cancelledPeriod = (period: string): string => `${period} (storniert)`;
