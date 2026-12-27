/**
 * The German text of the Kassenübersicht, the export of the Kassenbuch page. It is a document a company sends to its
 * tax adviser, so it is German in every UI language and stays out of the dictionaries (closed list in
 * src/i18n/index.ts): the title, the headers, the block under the table and the fallback descriptions the loader
 * gives an entry that carries none live here.
 *
 * It is no Kassenbuch: a Kassenbuch lists every movement, this document sums a week to one row and names no person
 * (owner, 27.12.2026). There is no opening balance and no closing balance on purpose: the app has none (every month
 * starts at zero), so the document says `Saldo des Zeitraums` and claims nothing else.
 */
import type { CashLedgerLabels } from '../cashLedger';
import { PERIOD_HEADER } from '../periodExport/text';

export const CASH_SUMMARY_TITLE = 'Kassenübersicht';
/** The first part of the file name, written like `Umsatzuebersicht`. */
export const CASH_SUMMARY_FILE_PREFIX = 'Kassenuebersicht';
export const CASH_SUMMARY_HEADERS = [PERIOD_HEADER, 'Einnahmen (bar)', 'Ausgaben (bar)'] as const;
export const CASH_BOOK_SALDO_LABEL = 'Saldo des Zeitraums';

/** The fallback description of an entry whose row carries none; the page's loader needs it, no document prints it. */
export const CASH_BOOK_LABELS: CashLedgerLabels = {
  bargeldIncome: 'Bareinnahme',
  beleg: 'Beleg',
  gehaltsquittung: 'Gehaltsquittung',
  gehaltsquittungStorno: 'Storno Gehaltsquittung',
  salaryPayment: 'Gehaltszahlung bar',
  manualIn: 'Einzahlung',
  manualOut: 'Auszahlung',
  other: 'Kassenbewegung',
};

/** The block's lines, in order; a line is printed only when it is not zero. They name kinds, never a person. */
export const CASH_BOOK_BLOCK_LABELS = {
  bargeld: 'Bareinnahmen',
  belege: 'Belege',
  salaries: 'Gehälter bar',
  manualIn: 'Einzahlungen',
  manualOut: 'Auszahlungen',
  // One line per direction, as the two columns have it: a net Sonstige line would not match either column.
  otherIn: 'Sonstige Einnahmen',
  otherOut: 'Sonstige Ausgaben',
} as const;
