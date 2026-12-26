/**
 * The German text of the Kassenbuch export. It is a document a company sends to its tax adviser, so it is German in
 * every UI language and stays out of the dictionaries (closed list in src/i18n/index.ts): the `Art` names, the
 * fallback descriptions of an entry that carries none, the headers and the block under the table live here.
 *
 * There is no opening balance and no closing balance on purpose: the app has none (every month starts at zero), so the
 * document says `Saldo des Zeitraums` and claims nothing else.
 */
import type { CashLedgerLabels, CashLedgerSource } from '../cashLedger';

export const CASH_BOOK_TITLE = 'Kassenbuch';
export const CASH_BOOK_HEADERS = ['Datum', 'Art', 'Fahrer', 'Beschreibung', 'Einnahme', 'Ausgabe'] as const;
export const CASH_BOOK_SALDO_LABEL = 'Saldo des Zeitraums';

/** The fallback description of an entry whose row carries none. */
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

/** The `Art` column: what kind of movement a row is. */
export const CASH_BOOK_ART: Readonly<Record<CashLedgerSource, string>> = {
  bargeld_income: 'Bareinnahme',
  beleg: 'Beleg',
  gehaltsquittung: 'Gehalt bar',
  gehaltsquittung_storno: 'Storno Gehalt',
  salary_payment: 'Gehalt bar',
  manual_in: 'Einzahlung',
  manual_out: 'Auszahlung',
  other: 'Sonstige',
};

/** The block's lines, in order; a line is printed only when it is not zero. */
export const CASH_BOOK_BLOCK_LABELS = {
  bargeld: 'Bareinnahmen',
  belege: 'Belege',
  salaries: 'Gehälter bar',
  manualIn: 'Einzahlungen',
  manualOut: 'Auszahlungen',
  other: 'Sonstige',
} as const;
