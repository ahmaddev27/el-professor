import { describe, expect, it } from 'vitest';
import { figuresChangedSinceIssue, previewBlocks, previewWarnings } from './previewState';
import { samplePreview } from './samplePreview';
import { sampleInvoice } from './sampleInvoice';

const RANGE = { start: '2026-01-05', end: '2026-01-11' };

describe('what blocks an issue', () => {
  it('is nothing for a clean preview', () => {
    expect(previewBlocks(samplePreview(), RANGE)).toEqual([]);
  });

  it('names each reason the database would refuse for', () => {
    const preview = samplePreview({
      latestIssuableDay: '2026-01-08', issuableFrom: '2026-01-19', history: 'open',
      cutRows: [{ start: '2025-12-29', end: '2026-01-05' }],
      overlapping: [{ number: 100, ...RANGE }], uberRows: 0, nextNumber: null, letterheadComplete: false,
    });
    expect(previewBlocks(preview, RANGE).map(b => b.kind)).toEqual([
      'correctionWindow', 'historyOpen', 'multiDayCut', 'overlap', 'noUberRows', 'seriesNotSet', 'letterheadIncomplete',
    ]);
  });

  it('tells a period still running from one still being corrected', () => {
    const preview = samplePreview({ completedDay: '2026-01-10' });
    expect(previewBlocks(preview, RANGE)).toEqual([{ kind: 'periodNotOver' }]);
  });

  it('only warns about days, hand rows, unmatched earners and a negative transfer', () => {
    const preview = samplePreview({
      daysWithoutUber: ['2026-01-07'], unmatchedRows: 2,
      hand: { rows: 1, bargeldCents: 0, umsatzCents: 500, trinkgeldCents: 9, aktionenCents: 50 },
      segments: [{ ...samplePreview().segments[0], bargeldCents: 999_999 }],
    });
    expect(previewWarnings(preview).map(w => w.kind))
      .toEqual(['daysWithoutUber', 'handExcluded', 'unmatched', 'negativeTransfer']);
    expect(previewWarnings(preview)[1].vars).toEqual({ count: 1, handAmountCents: 550 });
    expect(previewBlocks(preview, RANGE)).toEqual([]);
  });
});

describe('checking an issued document against today', () => {
  it('is quiet when the figures are the stored ones and speaks when one cent moved', () => {
    const invoice = sampleInvoice(1);
    const preview = samplePreview();
    expect(figuresChangedSinceIssue(invoice, preview)).toBe(false);
    preview.segments[0].umsatzCents += 1;
    expect(figuresChangedSinceIssue(invoice, preview)).toBe(true);
  });
});
