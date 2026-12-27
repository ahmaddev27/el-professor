/**
 * The German words both period documents share. A document goes to a tax adviser,
 * so it is German in every UI language and stays out of the dictionaries.
 */
export const TOTALS_LABEL = 'Summe';
/** The first column of both documents, one row per stretch of days. The owner's words: do not reword. */
export const PERIOD_HEADER = 'Datum (von ... bis ...)';
export const periodText = (from: string, to: string): string => `${from} bis ${to}`;
export const periodLine = (from: string, to: string): string => `Zeitraum: ${periodText(from, to)}`;
export const vatLine = (vatId: string): string => `USt-IdNr.: ${vatId}`;
export const emailLine = (email: string): string => `E-Mail: ${email}`;
export const pageLine = (page: number, pages: number): string => `Seite ${page} / ${pages}`;
/** The service fills both placeholders with the workbook's own page fields. */
export const PAGE_LABEL = 'Seite {page} / {pages}';
