/**
 * What the Kassenübersicht PDF draws and the workbook carries, built from the ledger entries of a range: one row per
 * calendar week of the range, cut at both ends like the income export's weekly segments, and the block under the
 * table. Every figure comes out of `summarizeCashLedger` (the page's own function), in integer cents; nothing here adds
 * up money itself.
 *
 * ## The rule this preserves
 *
 * A row reads `Einnahmen = cashIn − Storno` and `Ausgaben = cashOut − Storno`, where Storno is the cash that came back
 * for a voided Gehaltsquittung (`gehaltsquittung_storno`). With the single movements gone, a Storno counted as
 * income would read as money earned; netted against the salaries it is what it is, a salary that was not paid. So
 * Einnahmen are Bareinnahmen + Einzahlungen (+ incoming Sonstige), Ausgaben are Belege + Gehälter bar + Auszahlungen
 * (+ outgoing Sonstige), and `Einnahmen − Ausgaben` stays the till's balance. A void in a later week than its payment
 * lowers that later week's Ausgaben, below zero if nothing else went out, and is printed with its minus.
 *
 * No driver, no description and no single movement reaches the document: an entry is only ever summed.
 */
import { formatDate, formatEuroCents } from '../../components/ui/format';
import { mondayOf } from '../../../supabase/functions/_shared/uber-earnings-core';
import { summarizeCashLedger, type CashLedgerEntry } from '../cashLedger';
import { weekSegments } from '../periodExport/periods';
import { periodLine, periodText } from '../periodExport/text';
import type { DateRange } from '../periodExport/types';
import * as text from './documentText';

export interface CashFigures {
  incomeCents: number;
  expenseCents: number;
  incomeText: string;
  expenseText: string;
}

export interface CashBookRow extends CashFigures {
  /** The week as printed, cut to the range. */
  range: DateRange;
  /** `21.12.2026 bis 27.12.2026`. */
  periodText: string;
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
  totals: CashFigures;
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

/** Einnahmen and Ausgaben of some entries, the Storno netted out of both (see the rule above). */
function figuresOf(entries: readonly CashLedgerEntry[]): CashFigures {
  const all = summarizeCashLedger(entries);
  const storno = summarizeCashLedger(entries.filter(entry => entry.source === 'gehaltsquittung_storno')).balanceCents;
  const incomeCents = all.cashInCents - storno;
  const expenseCents = all.cashOutCents - storno;
  return { incomeCents, expenseCents, incomeText: formatEuroCents(incomeCents), expenseText: formatEuroCents(expenseCents) };
}

/**
 * The entries of each week, by the week's first printed day. An entry outside the range throws: it would leave the
 * rows while the total still held it, and the document would no longer add up.
 */
function entriesByWeek(weeks: readonly DateRange[], entries: readonly CashLedgerEntry[], range: DateRange) {
  const byStart = new Map(weeks.map(week => [week.start, [] as CashLedgerEntry[]]));
  for (const entry of entries) {
    if (entry.date < range.start || entry.date > range.end) {
      throw new RangeError(`Kassenübersicht: entry ${entry.id} of ${entry.date} lies outside ${range.start} to ${range.end}`);
    }
    const monday = mondayOf(entry.date);
    byStart.get(monday < range.start ? range.start : monday)!.push(entry);
  }
  return byStart;
}

const line = (label: string, cents: number): CashBookBlockLine => ({ label, cents, text: formatEuroCents(cents) });

/**
 * Bareinnahmen, Belege, Gehälter bar, Einzahlungen, Auszahlungen, Sonstige Einnahmen, Sonstige Ausgaben; zero lines stay
 * out. The signs are the till's: money in is positive, money out negative, so the lines add up to the Saldo.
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
    line(labels.otherIn, others.cashInCents),
    line(labels.otherOut, -others.cashOutCents),
  ];
  return { block: all.filter(item => item.cents !== 0), saldo: line(text.CASH_BOOK_SALDO_LABEL, totals.balanceCents) };
}

export function buildCashBookDocument(input: CashBookInput): CashBookDocument {
  const range: DateRange = { start: input.from, end: input.to };
  const weeks = weekSegments(range);
  const byWeek = entriesByWeek(weeks, input.entries, range);
  return {
    companyName: input.companyName,
    letterheadLines: [...input.letterheadLines],
    title: text.CASH_SUMMARY_TITLE,
    periodLine: periodLine(formatDate(input.from), formatDate(input.to)),
    headers: text.CASH_SUMMARY_HEADERS,
    rows: weeks.map(week => ({
      range: week,
      periodText: periodText(formatDate(week.start), formatDate(week.end)),
      ...figuresOf(byWeek.get(week.start)!),
    })),
    totals: figuresOf(input.entries),
    ...blockLines(input.entries),
    from: input.from,
    to: input.to,
  };
}
