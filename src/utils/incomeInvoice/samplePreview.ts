/** An invented clean preview of one week, for the tests. */
import type { InvoicePreview } from './types';

export function samplePreview(overrides: Partial<InvoicePreview> = {}): InvoicePreview {
  const figures = { bargeldCents: 22626, umsatzCents: 63619, trinkgeldCents: 2800, aktionenCents: 2800 };
  return {
    segments: [{ start: '2026-01-05', end: '2026-01-11', ...figures, uberRows: 20, handRowsExcluded: 0, daysWithoutUber: 0 }],
    cutRows: [],
    hand: { rows: 0, bargeldCents: 0, umsatzCents: 0, trinkgeldCents: 0, aktionenCents: 0 },
    uberRows: 20,
    unmatchedRows: 0,
    daysWithoutUber: [],
    overlapping: [],
    completedDay: '2026-02-01',
    latestIssuableDay: '2026-01-25',
    issuableFrom: '2026-01-19',
    history: 'none',
    letterhead: {
      name: 'Muster Fahrdienst GmbH', streetLine: 'Musterweg 1', cityLine: '12345 Musterstadt',
      email: null, vatId: null, logoPath: null,
    },
    letterheadComplete: true,
    nextNumber: 100,
    ...overrides,
  };
}
