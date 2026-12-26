import { describe, expect, it } from 'vitest';
import { callsOf } from '../../test-utils/fakeSupabase';
import { summarizeCashLedger } from '../cashLedger';
import { CASH_BOOK_LABELS } from './documentText';
import { loadCashLedger, type LoadCashLedgerParams } from './loadCashLedger';
import { COMPANY, MONTH, ledgerClient, type LedgerData } from './testLedger';

const loadLabels = { income: 'Einnahmen', belege: 'Belege', movements: 'Bewegungen' };

const params = (client: LoadCashLedgerParams['client'], over: Partial<LoadCashLedgerParams> = {}): LoadCashLedgerParams => ({
  client, companyId: COMPANY, from: '2026-11-01', to: '2026-11-30', ledgerInScope: true,
  labels: CASH_BOOK_LABELS, loadLabels, ...over,
});

describe('loadCashLedger', () => {
  it('reads the three tables by their own date column, ordered by id, for the company', async () => {
    const { client, calls } = ledgerClient(MONTH);
    await loadCashLedger(params(client as never));
    const tags = (table: string) => callsOf(calls, table, 'select')[0].filters;
    expect(tags('income')).toEqual(expect.arrayContaining([
      `eq:company_id`, 'eq:type', 'gte:date', 'lte:date', 'order:id', 'range:0']));
    expect(tags('receipts')).toEqual(expect.arrayContaining(['gte:business_date', 'lte:business_date', 'order:id']));
    expect(tags('cash_movements')).toEqual(expect.arrayContaining(['gte:movement_date', 'lte:movement_date', 'order:id']));
  });

  it('counts only Belege paid in cash, on their business date', async () => {
    const { client } = ledgerClient(MONTH);
    const entries = await loadCashLedger(params(client as never));
    const belege = entries.filter(e => e.source === 'beleg');
    expect(belege.map(e => [e.id, e.date]).sort()).toEqual([['r1', '2026-11-04'], ['r3', '2026-11-08']]);
  });

  it('names the driver behind a payout and keeps the fallback description German', async () => {
    const { client } = ledgerClient(MONTH);
    const entries = await loadCashLedger(params(client as never));
    expect(entries.find(e => e.id === 'm1')).toMatchObject({ driverName: 'Zeynep Çelik', description: 'Gehaltsquittung' });
    expect(entries.find(e => e.id === 'i2')?.description).toBe('Bareinnahme');
  });

  it('pages the drivers too: a payout of the 1101st driver still carries a name', async () => {
    const drivers = Array.from({ length: 1200 }, (_, i) => ({ id: `d${i}`, name: `Fahrer ${i}` }));
    const data: LedgerData = {
      ...MONTH, drivers, salaryReceipts: [{ id: 'q1', driver_id: 'd1100' }],
    };
    const entries = await loadCashLedger(params(ledgerClient(data).client as never));
    expect(entries.find(e => e.id === 'm1')?.driverName).toBe('Fahrer 1100');
  });

  it('reads every page: more than 1000 rows of each paged table all arrive', async () => {
    const id = (prefix: string, i: number) => `${prefix}${String(i).padStart(5, '0')}`;
    const many: LedgerData = {
      ...MONTH,
      income: Array.from({ length: 2300 }, (_, i) => ({
        id: id('i', i), amount: 1, type: 'bargeld', description: 'x', driver_name: 'A', date: '2026-11-03',
      })),
      receipts: Array.from({ length: 2300 }, (_, i) => ({
        id: id('r', i), expense: 1, description: 'x', driver_name: 'A', date: '2026-11-03', business_date: '2026-11-03',
        payment_method: 'bar',
      })),
      movements: Array.from({ length: 2300 }, (_, i) => ({
        id: id('m', i), direction: 'in', amount: 1, movement_date: '2026-11-03', source_type: 'manual_in',
        source_id: null, description: 'x',
      })),
    };
    const entries = await loadCashLedger(params(ledgerClient(many).client as never));
    for (const source of ['bargeld_income', 'beleg', 'manual_in'] as const) {
      expect(entries.filter(e => e.source === source)).toHaveLength(2300);
    }
  });

  it('asks for no movement while the ledger is out of scope', async () => {
    const { client, calls } = ledgerClient(MONTH);
    const entries = await loadCashLedger(params(client as never, { ledgerInScope: false }));
    expect(callsOf(calls, 'cash_movements', 'select')).toHaveLength(0);
    expect(entries.some(e => e.id === 'm1')).toBe(false);
  });

  it.each(['income', 'receipts', 'cash_movements', 'salary_cash_receipts', 'drivers'])(
    'throws when the read of %s fails and returns nothing in its place',
    async table => {
      const { client } = ledgerClient(MONTH, table);
      await expect(loadCashLedger(params(client as never))).rejects.toThrow();
    },
  );

  it('sums to the figures the page computes from the same entries', async () => {
    const { client } = ledgerClient(MONTH);
    const totals = summarizeCashLedger(await loadCashLedger(params(client as never)));
    expect(totals).toMatchObject({
      bargeldIncomeCents: 20050, belegExpenseCents: 5515, salaryPayoutCents: 25750, manualInCents: 50000, manualOutCents: 2000,
    });
  });
});
