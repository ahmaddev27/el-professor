/** An invented issued document for the tests of this folder and of the screen. */
import { addDaysIso } from '../../../supabase/functions/_shared/uber-earnings-core';
import type { InvoiceRow, IssuedInvoice } from './types';

function sampleRow(index: number): InvoiceRow {
  const start = addDaysIso('2026-01-05', 7 * index);
  return {
    id: `row-${index}`,
    number: 100 + index,
    start,
    end: addDaysIso(start, 6),
    bargeldCents: 22626,
    umsatzCents: 63619,
    trinkgeldCents: 2800,
    aktionenCents: 2800,
    status: 'issued',
    cancelReason: null,
  };
}

export function sampleInvoice(rowCount: number): IssuedInvoice {
  const rows = Array.from({ length: rowCount }, (_, index) => sampleRow(index));
  return {
    id: 'document-1',
    periodFrom: rows[0].start,
    periodTo: rows[rows.length - 1].end,
    splitMode: 'weekly',
    issuedAt: '2026-02-03T09:00:00Z',
    letterhead: {
      name: 'Muster Fahrdienst GmbH',
      streetLine: 'Musterweg 1',
      cityLine: '12345 Musterstadt',
      email: 'buero@example.com',
      vatId: 'DE000000000',
      logoPath: null,
    },
    rows,
  };
}
