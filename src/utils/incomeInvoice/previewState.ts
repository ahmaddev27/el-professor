/** What a preview allows: the reasons that stop an issue, and what only deserves a warning. */
import { formatDate } from '../../components/ui/format';
import { deriveColumns, sumFigures } from './columns';
import type { DateRange, InvoiceFigures, InvoicePreview, IssuedInvoice } from './types';

export type BlockKind =
  | 'periodNotOver' | 'correctionWindow' | 'historyOpen' | 'multiDayCut' | 'overlap'
  | 'noUberRows' | 'seriesNotSet' | 'letterheadIncomplete';

export interface PreviewNote<Kind> {
  kind: Kind;
  vars?: Record<string, string | number>;
}

function periodBlock(preview: InvoicePreview, range: DateRange): PreviewNote<BlockKind> | null {
  if (range.end > preview.completedDay) return { kind: 'periodNotOver' };
  if (range.end <= preview.latestIssuableDay) return null;
  return { kind: 'correctionWindow', vars: { date: formatDate(preview.issuableFrom) } };
}

export function previewBlocks(preview: InvoicePreview, range: DateRange): PreviewNote<BlockKind>[] {
  const blocks: (PreviewNote<BlockKind> | null)[] = [
    periodBlock(preview, range),
    preview.history === 'open' ? { kind: 'historyOpen' } : null,
    ...preview.cutRows.map(row => ({
      kind: 'multiDayCut' as const, vars: { from: formatDate(row.start), to: formatDate(row.end) },
    })),
    preview.overlapping.length > 0
      ? { kind: 'overlap', vars: { numbers: preview.overlapping.map(row => row.number).join(', ') } }
      : null,
    preview.uberRows === 0 ? { kind: 'noUberRows' } : null,
    preview.nextNumber === null ? { kind: 'seriesNotSet' } : null,
    preview.letterheadComplete ? null : { kind: 'letterheadIncomplete' },
  ];
  return blocks.filter((block): block is PreviewNote<BlockKind> => block !== null);
}

export type WarningKind =
  | 'daysWithoutUber' | 'handExcluded' | 'unmatched' | 'negativeTransfer' | 'historyWaiting';

/** `handAmountCents` is the excluded fare and promotion, for the screen to format. */
export function previewWarnings(preview: InvoicePreview): PreviewNote<WarningKind>[] {
  const warnings: (PreviewNote<WarningKind> | null)[] = [
    preview.daysWithoutUber.length > 0
      ? { kind: 'daysWithoutUber', vars: { count: preview.daysWithoutUber.length } }
      : null,
    preview.hand.rows > 0
      ? { kind: 'handExcluded', vars: { count: preview.hand.rows, handAmountCents: deriveColumns(preview.hand).totalExclTips } }
      : null,
    preview.unmatchedRows > 0 ? { kind: 'unmatched', vars: { count: preview.unmatchedRows } } : null,
    preview.segments.some(segment => deriveColumns(segment).transferred < 0) ? { kind: 'negativeTransfer' } : null,
    preview.history === 'waiting' ? { kind: 'historyWaiting' } : null,
  ];
  return warnings.filter((warning): warning is PreviewNote<WarningKind> => warning !== null);
}

const sameFigures = (a: InvoiceFigures, b: InvoiceFigures): boolean =>
  a.bargeldCents === b.bargeldCents && a.umsatzCents === b.umsatzCents
  && a.trinkgeldCents === b.trinkgeldCents && a.aktionenCents === b.aktionenCents;

/**
 * Whether a live row no longer equals what the database adds up for its own
 * dates today. A preview that does not split at the same dates counts as moved.
 */
export function figuresChangedSinceIssue(invoice: IssuedInvoice, preview: InvoicePreview): boolean {
  return invoice.rows.filter(row => row.status === 'issued').some(row => {
    const within = preview.segments.filter(s => s.start >= row.start && s.end <= row.end);
    return within.length === 0 || !sameFigures(sumFigures(within), row);
  });
}
