/**
 * The one read of the till for a range of days. The Bargeldbestand page (a month) and the accountant's Kassenbuch
 * export (any range) both call it, so the document carries the page's figures and cannot drift from them.
 *
 * It reads `income` (type `bargeld`), `receipts` and `cash_movements`, the names behind the payouts, and builds the
 * ledger entries with the labels it is given. It returns entries in no particular order and does no sum:
 * `summarizeCashLedger` is the only arithmetic. A failed read throws; nothing is returned in its place.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllPaginated } from '../fetchAllPaginated';
import { UUID_LOOKUP_CHUNK } from '../postgrestLookup';
import {
  bargeldIncomeEntries,
  belegEntries,
  cashBelegRows,
  cashMovementEntries,
  type BargeldIncomeRow,
  type BelegRow,
  type CashLedgerEntry,
  type CashLedgerLabels,
  type CashMovementRow,
} from '../cashLedger';

/** The three phrases a failed page read names what it was loading with, already translated by the caller. */
export interface CashLedgerLoadLabels {
  income: string;
  belege: string;
  movements: string;
}

export interface LoadCashLedgerParams {
  client: Pick<SupabaseClient, 'from'>;
  companyId: string | null;
  /** Inclusive `YYYY-MM-DD`. */
  from: string;
  to: string;
  /**
   * Out of scope the policy answers an empty set, which reads exactly like "no payouts". Don't ask, and don't claim
   * a zero.
   */
  ledgerInScope: boolean;
  labels: CashLedgerLabels;
  loadLabels: CashLedgerLoadLabels;
}

/** PostgREST puts the whole `.in()` list in the URL, so ask in chunks — see postgrestLookup.ts for the bound. */
const RECEIPT_LOOKUP_CHUNK = UUID_LOOKUP_CHUNK;

/**
 * The driver behind each payout. cash_movements carries none on purpose —
 * source_id names the Gehaltsquittung, and the driver is on that. Without
 * this lookup a payout would vanish whenever the driver filter is used.
 */
async function loadPayoutDriverNames(
  client: Pick<SupabaseClient, 'from'>,
  companyId: string | null,
  sourceIds: string[],
  label: string,
): Promise<Record<string, string>> {
  if (sourceIds.length === 0) return {};

  // Paged like the three other reads: PostgREST cuts a response at 1000 rows and says nothing.
  const driverRows = await fetchAllPaginated<{ id: string; name: string }>(
    (from, to) => client
      .from('drivers')
      .select('id, name')
      .eq('company_id', companyId)
      .order('id', { ascending: true })
      .range(from, to),
    { label: label },
  );

  const nameByDriverId = new Map(driverRows.map(d => [d.id as string, d.name as string]));
  const nameBySourceId: Record<string, string> = {};

  for (let i = 0; i < sourceIds.length; i += RECEIPT_LOOKUP_CHUNK) {
    const { data, error } = await client
      .from('salary_cash_receipts')
      .select('id, driver_id')
      .eq('company_id', companyId)
      .in('id', sourceIds.slice(i, i + RECEIPT_LOOKUP_CHUNK));
    if (error) throw error;

    for (const receipt of data ?? []) {
      const name = nameByDriverId.get(receipt.driver_id as string);
      if (name) nameBySourceId[receipt.id as string] = name;
    }
  }

  // A salary_payment movement needs no lookup: its description names the driver
  // (salary_payment_till_set), and reading salary tables here would make the
  // Bargeldbestand cross into the salaries module (moduleReadScope.test.ts).

  return nameBySourceId;
}

/** The range's movements. Written only by confirm_salary_cash_payment, void_salary_cash_receipt and the till RPCs. */
async function loadCashMovements(
  { client, companyId, loadLabels }: LoadCashLedgerParams,
  rangeStart: string,
  rangeEnd: string,
): Promise<CashMovementRow[]> {
  return fetchAllPaginated<CashMovementRow>(
    (from, to) => client
      .from('cash_movements')
      .select('id, direction, amount, movement_date, source_type, source_id, description')
      .eq('company_id', companyId)
      .gte('movement_date', rangeStart)
      .lte('movement_date', rangeEnd)
      .order('id', { ascending: true })
      .range(from, to),
    { label: loadLabels.movements },
  );
}

export async function loadCashLedger(params: LoadCashLedgerParams): Promise<CashLedgerEntry[]> {
  const { client, companyId, ledgerInScope, labels: ledgerLabels, loadLabels } = params;
  const monthStart = params.from;
  const monthEnd = params.to;

  // All three sources are paginated, ordered by id so that a page boundary
  // cannot duplicate or drop a row. PostgREST caps a response at 1000 rows
  // and reports no error when it truncates, so a bare .select() would leave
  // the balance, the cards and the Excel export quietly under-reporting
  // cash. The largest company on staging already holds 836 Belege and 677
  // income rows in a single month — one busy month from the cap. The
  // OverviewPage reads the same tables this way.
  const [incomeRows, receiptRows, movementRows] = await Promise.all([
    fetchAllPaginated<BargeldIncomeRow>(
      (from, to) => client
        .from('income')
        .select('id, amount, type, description, driver_name, date')
        .eq('company_id', companyId)
        .eq('type', 'bargeld')
        .gte('date', monthStart)
        .lte('date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
      { label: loadLabels.income },
    ),
    fetchAllPaginated<BelegRow>(
      (from, to) => client
        .from('receipts')
        // payment_method is load-bearing, not decoration: without it
        // cashBelegRows() below keeps nothing and the Belege total reads
        // 0,00 €. src/utils/moneyScreenFailures.test.ts pins it.
        .select('id, expense, description, driver_name, date, business_date, payment_method')
        .eq('company_id', companyId)
        .gte('business_date', monthStart)
        .lte('business_date', monthEnd)
        .order('id', { ascending: true })
        .range(from, to),
      { label: loadLabels.belege },
    ),
    ledgerInScope ? loadCashMovements(params, monthStart, monthEnd) : Promise.resolve<CashMovementRow[]>([]),
  ]);

  const payoutDrivers = await loadPayoutDriverNames(
    client,
    companyId,
    Array.from(new Set(movementRows.filter(m => m.source_id).map(m => m.source_id))),
    loadLabels.movements,
  );

  return [
    ...bargeldIncomeEntries(incomeRows, ledgerLabels),
    // Only the cash ones: a bank transfer never passed through the till.
    ...belegEntries(cashBelegRows(receiptRows), ledgerLabels),
    ...cashMovementEntries(movementRows, ledgerLabels, payoutDrivers),
  ];
}
