/**
 * What the Kassenbuch PDF draws and the workbook carries, built from the ledger entries of a range. Every figure comes
 * out of `summarizeCashLedger` (the page's own function) on those entries, in integer cents; nothing here adds up
 * money itself.
 */
import { formatDate, formatEuroCents } from '../../components/ui/format';
import { summarizeCashLedger, type CashLedgerEntry } from '../cashLedger';
import { periodLine } from '../periodExport/text';
import * as text from './documentText';

export interface CashBookRow {
  /** Datum, Art, Fahrer, Beschreibung, Einnahme, Ausgabe: text as printed. */
  cells: string[];
  /** The two money cells as integer cents; the empty side is 0. */
  incomeCents: number;
  expenseCents: number;
  /** The row's stored date, `YYYY-MM-DD`. */
  isoDate: string;
}

export interface CashBookBlockLine {
  label: string;
  /** Signed: what the line did to the till. */
  cents: number;
  text: string;
}

export interface CashBookDocument {
  companyName: string;
  letterheadLines: string[];
  title: string;
  periodLine: string;
  headers: readonly string[];
  rows: CashBookRow[];
  totals: { incomeCents: number; expenseCents: number; incomeText: string; expenseText: string };
  block: CashBookBlockLine[];
  saldo: CashBookBlockLine;
  from: string;
  to: string;
}

export interface CashBookInput {
  entries: readonly CashLedgerEntry[];
  /** Inclusive `YYYY-MM-DD`, the range as printed. */
  from: string;
  to: string;
  companyName: string;
  letterheadLines: readonly string[];
}

/** Ascending by date, then id, so a re-run never reshuffles two entries of one day. */
function sortAscending(entries: readonly CashLedgerEntry[]): CashLedgerEntry[] {
  return [...entries].sort((a, b) => (a.date === b.date ? a.id.localeCompare(b.id) : a.date < b.date ? -1 : 1));
}

function rowOf(entry: CashLedgerEntry): CashBookRow {
  const income = entry.direction === 'in' ? entry.amountCents : 0;
  const expense = entry.direction === 'out' ? entry.amountCents : 0;
  return {
    isoDate: entry.date,
    incomeCents: income,
    expenseCents: expense,
    cells: [
      formatDate(entry.date),
      text.CASH_BOOK_ART[entry.source],
      entry.driverName,
      entry.description,
      entry.direction === 'in' ? formatEuroCents(income) : '',
      entry.direction === 'out' ? formatEuroCents(expense) : '',
    ],
  };
}

const line = (label: string, cents: number): CashBookBlockLine => ({ label, cents, text: formatEuroCents(cents) });

/**
 * Bareinnahmen, Belege, Gehälter bar, Einzahlungen, Auszahlungen, Sonstige; zero lines stay out. The signs are the
 * till's: money in is positive, money out negative, so the lines add up to the Saldo.
 */
function blockLines(entries: readonly CashLedgerEntry[]): { block: CashBookBlockLine[]; saldo: CashBookBlockLine } {
  const totals = summarizeCashLedger(entries);
  const others = summarizeCashLedger(entries.filter(entry => entry.source === 'other'));
  const labels = text.CASH_BOOK_BLOCK_LABELS;
  const all = [
    line(labels.bargeld, totals.bargeldIncomeCents),
    line(labels.belege, -totals.belegExpenseCents),
    line(labels.salaries, -totals.salaryPayoutCents),
    line(labels.manualIn, totals.manualInCents),
    line(labels.manualOut, -totals.manualOutCents),
    line(labels.other, others.balanceCents),
  ];
  return { block: all.filter(item => item.cents !== 0), saldo: line(text.CASH_BOOK_SALDO_LABEL, totals.balanceCents) };
}

export function buildCashBookDocument(input: CashBookInput): CashBookDocument {
  const entries = sortAscending(input.entries);
  const totals = summarizeCashLedger(entries);
  return {
    companyName: input.companyName,
    letterheadLines: [...input.letterheadLines],
    title: text.CASH_BOOK_TITLE,
    periodLine: periodLine(formatDate(input.from), formatDate(input.to)),
    headers: text.CASH_BOOK_HEADERS,
    rows: entries.map(rowOf),
    totals: {
      incomeCents: totals.cashInCents,
      expenseCents: totals.cashOutCents,
      incomeText: formatEuroCents(totals.cashInCents),
      expenseText: formatEuroCents(totals.cashOutCents),
    },
    ...blockLines(entries),
    from: input.from,
    to: input.to,
  };
}
