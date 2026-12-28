/**
 * The German text of the Umsatzübersicht. It is a document a company sends to its
 * tax adviser, so it is German in every UI language and stays out of the
 * dictionaries (closed list in src/i18n/index.ts). The column headers are the
 * owner's words; do not reword them. The subtitle, the last column (number), the
 * day footnote and the issue date of the footer were taken off on 26.12.2026 by
 * his decision: do not bring them back.
 */
import { PERIOD_HEADER } from '../periodExport/text';

export const EXPORT_TITLE = 'Umsatzübersicht';
export const EXPORT_HEADERS = [
  PERIOD_HEADER,
  'Vom Rechnungsbetrag Bar erhalten',
  'Vom Rechnungsbetrag überwiesen',
  'Überwiesene Trinkgelder (Unversteuert)',
  'Überweisungssumme',
  'Gesamtbetrag ohne Trinkgeld (Versteuert)',
] as const;

export { periodLine, periodText } from '../periodExport/text';

/** A booked stretch that reaches over the period's edge is in no sum; the document says so. */
export const cutRowNote = (from: string, to: string): string =>
  `Nicht enthalten: Buchungen vom ${from} bis ${to}, sie reichen über den Zeitraum hinaus.`;
