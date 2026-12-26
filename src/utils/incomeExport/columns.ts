/**
 * The five money columns of an Umsatzrechnung line, in integer cents. The same
 * arithmetic is the three generated columns of `income_invoices`.
 */
import type { InvoiceFigures } from './types';

export interface InvoiceColumns {
  /** Cash the driver received. */
  bar: number;
  /** Fare and promotion, less the cash. */
  transferred: number;
  tips: number;
  transferTotal: number;
  /** Fare and promotion, without tips. */
  totalExclTips: number;
}

export function deriveColumns(figures: InvoiceFigures): InvoiceColumns {
  const totalExclTips = figures.umsatzCents + figures.aktionenCents;
  const transferred = totalExclTips - figures.bargeldCents;
  return {
    bar: figures.bargeldCents,
    transferred,
    tips: figures.trinkgeldCents,
    transferTotal: transferred + figures.trinkgeldCents,
    totalExclTips,
  };
}

export function sumFigures(lines: readonly InvoiceFigures[]): InvoiceFigures {
  return lines.reduce<InvoiceFigures>(
    (sum, line) => ({
      bargeldCents: sum.bargeldCents + line.bargeldCents,
      umsatzCents: sum.umsatzCents + line.umsatzCents,
      trinkgeldCents: sum.trinkgeldCents + line.trinkgeldCents,
      aktionenCents: sum.aktionenCents + line.aktionenCents,
    }),
    { bargeldCents: 0, umsatzCents: 0, trinkgeldCents: 0, aktionenCents: 0 },
  );
}
