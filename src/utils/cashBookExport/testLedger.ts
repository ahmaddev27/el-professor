/** Invented rows and a scripted client for the Kassenbuch tests: one month, a storno and a booking by hand included. */
import { createFakeSupabase, type FakeCall } from '../../test-utils/fakeSupabase';

export const COMPANY = 'c0ffee00-0000-4000-8000-000000000001';

export interface LedgerData {
  income: Record<string, unknown>[];
  receipts: Record<string, unknown>[];
  movements: Record<string, unknown>[];
  drivers: Record<string, unknown>[];
  salaryReceipts: Record<string, unknown>[];
}

export const MONTH: LedgerData = {
  income: [
    { id: 'i2', amount: 120.5, type: 'bargeld', description: null, driver_name: 'Ayşe Demir', date: '2026-11-03' },
    { id: 'iOct', amount: 1000, type: 'bargeld', description: 'Oktober', driver_name: 'Max Muster', date: '2026-10-31' },
    { id: 'iDec', amount: 2000, type: 'bargeld', description: 'Dezember', driver_name: 'Max Muster', date: '2026-12-01' },
    { id: 'i1', amount: 80, type: 'bargeld', description: 'Wochenabgabe', driver_name: 'Max Muster', date: '2026-11-03' },
  ],
  receipts: [
    { id: 'r1', expense: 45.1, description: 'Tanken', driver_name: 'Max Muster', date: '2026-11-04', business_date: '2026-11-04', payment_method: 'bar' },
    { id: 'r2', expense: 99, description: 'Reifen', driver_name: 'Max Muster', date: '2026-11-05', business_date: '2026-11-05', payment_method: 'uberweisung' },
    { id: 'r3', expense: 10.05, description: null, driver_name: null, date: '2026-11-09', business_date: '2026-11-08', payment_method: 'bar' },
  ],
  movements: [
    { id: 'm1', direction: 'out', amount: 300, movement_date: '2026-11-06', source_type: 'gehaltsquittung', source_id: 'q1', description: null },
    { id: 'm2', direction: 'in', amount: 50, movement_date: '2026-11-10', source_type: 'gehaltsquittung_storno', source_id: 'q1', description: null },
    { id: 'm3', direction: 'in', amount: 500, movement_date: '2026-11-02', source_type: 'manual_in', source_id: '', description: 'Wechselgeld' },
    { id: 'm4', direction: 'out', amount: 20, movement_date: '2026-11-11', source_type: 'manual_out', source_id: '', description: null },
    { id: 'm5', direction: 'out', amount: 7.5, movement_date: '2026-11-12', source_type: 'salary_payment', source_id: '', description: 'Gehalt Max Muster' },
  ],
  drivers: [{ id: 'd1', name: 'Zeynep Çelik' }],
  salaryReceipts: [{ id: 'q1', driver_id: 'd1' }],
};

/** The column each table's range is applied to, as the loader asks it. */
const RANGE_COLUMN: Record<string, string> = { income: 'date', receipts: 'business_date', cash_movements: 'movement_date' };

/** Keeps the rows a `gte`/`lte` on the table's date column lets through, so a dropped bound changes the answer. */
function inRange(rows: Record<string, unknown>[], call: FakeCall): Record<string, unknown>[] {
  const column = RANGE_COLUMN[call.table];
  if (!column) return rows;
  const bound = (op: string) => call.filterArgs?.find(f => f[0] === op && f[1] === column)?.[2] as string | undefined;
  const lo = bound('gte');
  const hi = bound('lte');
  return rows.filter(r => (lo === undefined || String(r[column]) >= lo) && (hi === undefined || String(r[column]) <= hi));
}

const TABLE_KEY: Record<string, keyof LedgerData> = {
  income: 'income', receipts: 'receipts', cash_movements: 'movements', drivers: 'drivers', salary_cash_receipts: 'salaryReceipts',
};

/** Answers each table from `data`, paged by the `range` filter; `fail` makes one table answer an error. */
export function ledgerClient(data: LedgerData, fail?: string) {
  return createFakeSupabase((call: FakeCall) => {
    if (call.table === fail) return { data: null, error: { message: 'refused' } };
    const rows = inRange(data[TABLE_KEY[call.table]] ?? [], call);
    const range = call.filterArgs?.find(f => f[0] === 'range');
    // PostgREST answers at most 1000 rows, ranged or not, and says nothing when it cuts.
    if (!range) return { data: rows.slice(0, 1000), error: null };
    return { data: rows.slice(Number(range[1]), Number(range[2]) + 1).slice(0, 1000), error: null };
  });
}
