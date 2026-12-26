import { describe, expect, it } from 'vitest';
import { previewBlocks, previewHints } from './previewState';
import { samplePreview, sampleSegments } from './samplePreview';

const RANGE = { start: '2026-01-05', end: '2026-01-11' };

describe('a booked stretch several drivers hold', () => {
  it('gives one cut hint', () => {
    const stretch = { start: '2026-01-01', end: '2026-01-06' };
    const hints = previewHints(samplePreview({ cutRows: [stretch, { ...stretch }] }), { start: '2026-01-05', end: '2026-01-25' });
    expect(hints.filter(hint => hint.kind === 'cut')).toHaveLength(1);
  });
});

describe('what blocks the download', () => {
  it('is nothing for a clean preview', () => {
    expect(previewBlocks(samplePreview())).toEqual([]);
  });

  it('is a period with no Uber row, and nothing else', () => {
    const preview = samplePreview({
      uberRows: 0, history: 'open', letterhead: { name: '', streetLine: null, cityLine: null, email: null, vatId: null, logoPath: null },
      cutRows: [{ start: '2026-01-01', end: '2026-01-06' }], latestIssuableDay: '2025-01-01',
    });
    expect(previewBlocks(preview)).toEqual([{ kind: 'noUberRows' }]);
  });
});

describe('what only deserves a hint', () => {
  it('names each of them and blocks none', () => {
    const preview = samplePreview({
      latestIssuableDay: '2026-01-08', issuableFrom: '2026-01-19', history: 'waiting',
      cutRows: [{ start: '2025-12-29', end: '2026-01-05' }],
      daysWithoutUber: ['2026-01-07'], unmatchedRows: 2,
      hand: { rows: 1, bargeldCents: 0, umsatzCents: 500, trinkgeldCents: 9, aktionenCents: 50 },
      segments: sampleSegments(1).map(segment => ({ ...segment, bargeldCents: 999_999 })),
      letterhead: { name: 'Muster', streetLine: null, cityLine: null, email: null, vatId: null, logoPath: null },
    });
    const hints = previewHints(preview, RANGE);
    expect(hints.map(hint => hint.kind)).toEqual([
      'cut', 'correctionWindow', 'historyWaiting', 'daysWithoutUber', 'handExcluded', 'unmatched',
      'negativeTransfer', 'letterheadIncomplete',
    ]);
    expect(hints[0].vars).toEqual({ from: '29.12.2025', to: '05.01.2026' });
    expect(hints[1].vars).toEqual({ date: '19.01.2026' });
    expect(hints[4].vars).toEqual({ count: 1, handAmountCents: 550 });
    expect(previewBlocks(preview)).toEqual([]);
  });

  it('is quiet for a clean preview of a settled period', () => {
    expect(previewHints(samplePreview({ latestIssuableDay: '2026-01-11' }), RANGE)).toEqual([]);
  });

  it('warns about the correction window by the printed end, one day past the limit', () => {
    const preview = samplePreview({ latestIssuableDay: '2026-01-10' });
    expect(previewHints(preview, RANGE).map(hint => hint.kind)).toEqual(['correctionWindow']);
    expect(previewHints(preview, { start: '2026-01-05', end: '2026-01-10' })).toEqual([]);
  });
});
