/**
 * What a preview allows. Exactly one thing blocks the download (a period with no
 * Uber row: there is nothing to export); everything else deserves a hint and
 * never stops anyone. An invalid range is judged before the preview is asked.
 */
import { formatDate } from '../../components/ui/format';
import { deriveColumns } from './columns';
import { distinctRanges } from './period';
import type { DateRange, InvoicePreview } from './types';

export interface PreviewNote<Kind> {
  kind: Kind;
  vars?: Record<string, string | number>;
}

export type BlockKind = 'noUberRows';

export const previewBlocks = (preview: InvoicePreview): PreviewNote<BlockKind>[] =>
  preview.uberRows === 0 ? [{ kind: 'noUberRows' }] : [];

export type HintKind =
  | 'cut' | 'correctionWindow' | 'historyOpen' | 'historyWaiting' | 'daysWithoutUber'
  | 'handExcluded' | 'unmatched' | 'negativeTransfer' | 'letterheadIncomplete';

/** `handAmountCents` is the excluded fare and promotion, for the screen to format. */
export function previewHints(preview: InvoicePreview, printed: DateRange): PreviewNote<HintKind>[] {
  const hints: (PreviewNote<HintKind> | null)[] = [
    ...distinctRanges(preview.cutRows).map(row => ({
      kind: 'cut' as const, vars: { from: formatDate(row.start), to: formatDate(row.end) },
    })),
    printed.end > preview.latestIssuableDay
      ? { kind: 'correctionWindow', vars: { date: formatDate(preview.issuableFrom) } }
      : null,
    preview.history === 'open' ? { kind: 'historyOpen' } : null,
    preview.history === 'waiting' ? { kind: 'historyWaiting' } : null,
    preview.daysWithoutUber.length > 0
      ? { kind: 'daysWithoutUber', vars: { count: preview.daysWithoutUber.length } }
      : null,
    preview.hand.rows > 0
      ? { kind: 'handExcluded', vars: { count: preview.hand.rows, handAmountCents: deriveColumns(preview.hand).totalExclTips } }
      : null,
    preview.unmatchedRows > 0 ? { kind: 'unmatched', vars: { count: preview.unmatchedRows } } : null,
    preview.segments.some(segment => deriveColumns(segment).transferred < 0) ? { kind: 'negativeTransfer' } : null,
    isLetterheadIncomplete(preview) ? { kind: 'letterheadIncomplete' } : null,
  ];
  return hints.filter((hint): hint is PreviewNote<HintKind> => hint !== null);
}

const isLetterheadIncomplete = ({ letterhead }: InvoicePreview): boolean =>
  !letterhead.name || !letterhead.streetLine || !letterhead.cityLine;
