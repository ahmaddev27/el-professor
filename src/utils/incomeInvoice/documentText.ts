/**
 * The German text of the Umsatzrechnung. It is a document a company sends to its
 * tax adviser, so it is German in every UI language and stays out of the
 * dictionaries (closed list in src/i18n/index.ts). The column headers and the
 * subtitle are the owner's words; do not reword them.
 */
export const INVOICE_TITLE = 'Rechnung';
export const INVOICE_SUBTITLE = '( Die Rechnung wurde laut dem Dashboard erstellt )';
export const INVOICE_HEADERS = [
  'Datum (von ... bis ...)',
  'Vom Rechnungsbetrag Bar erhalten',
  'Vom Rechnungsbetrag überwiesen',
  'Überwiesene Trinkgelder (Unversteuert)',
  'Überweisungssumme',
  'Gesamtbetrag ohne Trinkgeld (Versteuert)',
  'Rechnungsnummer',
] as const;
export const INVOICE_TOTALS_LABEL = 'Summe';
export const INVOICE_FOOTNOTE = 'Ein Tag umfasst den Zeitraum von 04:00 Uhr bis 04:00 Uhr des Folgetags.';

export const periodText = (from: string, to: string): string => `${from} bis ${to}`;
export const periodLine = (from: string, to: string): string => `Zeitraum: ${periodText(from, to)}`;
export const issuedLine = (date: string): string => `Erstellt am ${date}`;
export const vatLine = (vatId: string): string => `USt-IdNr.: ${vatId}`;
export const emailLine = (email: string): string => `E-Mail: ${email}`;
export const pageLine = (page: number, pages: number): string => `Seite ${page} / ${pages}`;
/** The service fills both placeholders with the workbook's own page fields. */
export const INVOICE_PAGE_LABEL = 'Seite {page} / {pages}';
export const cancelledNumber = (number: number): string => `${number} (storniert)`;
