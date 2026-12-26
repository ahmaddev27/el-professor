/** An invented clean preview of one week, for the tests. */
import { addDaysIso } from '../../../supabase/functions/_shared/uber-earnings-core';
import type { InvoicePreview, InvoiceSegment } from './types';

const FIGURES = { bargeldCents: 22626, umsatzCents: 63619, trinkgeldCents: 2800, aktionenCents: 2800 };

/** `count` consecutive weeks from Monday 05.01.2026, each with the same invented figures. */
export function sampleSegments(count: number): InvoiceSegment[] {
  return Array.from({ length: count }, (_, index) => {
    const start = addDaysIso('2026-01-05', 7 * index);
    return { start, end: addDaysIso(start, 6), ...FIGURES, uberRows: 20, handRowsExcluded: 0, daysWithoutUber: 0 };
  });
}

export function samplePreview(overrides: Partial<InvoicePreview> = {}): InvoicePreview {
  const segments = overrides.segments ?? sampleSegments(1);
  return {
    segments,
    cutRows: [],
    hand: { rows: 0, bargeldCents: 0, umsatzCents: 0, trinkgeldCents: 0, aktionenCents: 0 },
    uberRows: segments.reduce((sum, segment) => sum + segment.uberRows, 0),
    unmatchedRows: 0,
    daysWithoutUber: [],
    completedDay: '2026-03-01',
    latestIssuableDay: '2026-02-20',
    issuableFrom: '2026-02-20',
    history: 'none',
    letterhead: {
      name: 'Muster Fahrdienst GmbH', streetLine: 'Musterweg 1', cityLine: '12345 Musterstadt',
      email: 'buero@example.com', vatId: 'DE000000000', logoPath: null,
    },
    ...overrides,
  };
}
