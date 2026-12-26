import { describe, expect, it } from 'vitest';
import { loadCashLedger } from './loadCashLedger';
import { buildCashBookDocument } from './documentModel';
import { CASH_BOOK_LABELS } from './documentText';
import {
  sortCashEntriesByDateDesc, summarizeCashLedger,
} from '../cashLedger';
import { formatEuroCents } from '../../components/ui/format';
import { COMPANY, MONTH, ledgerClient } from './testLedger';

async function entries() {
  const { client } = ledgerClient(MONTH);
  return loadCashLedger({
    client: client as never, companyId: COMPANY, from: '2026-11-01', to: '2026-11-30', ledgerInScope: true,
    labels: CASH_BOOK_LABELS, loadLabels: { income: 'a', belege: 'b', movements: 'c' },
  });
}

const base = { from: '2026-11-01', to: '2026-11-30', companyName: 'Beispiel Taxi GmbH', letterheadLines: [] as string[] };

describe('buildCashBookDocument', () => {
  it('carries exactly the page cards of the same month, to the cent, a storno and a booking by hand included', async () => {
    const list = await entries();
    // What the page does with the very same entries: newest first, then the summary behind its cards.
    const page = summarizeCashLedger(sortCashEntriesByDateDesc(list));
    const doc = buildCashBookDocument({ ...base, entries: list });
    const byLabel = Object.fromEntries(doc.block.map(b => [b.label, b.cents]));
    expect(byLabel['Bareinnahmen']).toBe(page.bargeldIncomeCents);
    expect(byLabel['Belege']).toBe(-page.belegExpenseCents);
    expect(byLabel['Gehälter bar']).toBe(-page.salaryPayoutCents);
    expect(byLabel['Einzahlungen']).toBe(page.manualInCents);
    expect(byLabel['Auszahlungen']).toBe(-page.manualOutCents);
    expect(doc.saldo.cents).toBe(page.balanceCents);
    expect(doc.totals.incomeCents).toBe(page.cashInCents);
    expect(doc.totals.expenseCents).toBe(page.cashOutCents);
    expect(doc.saldo.text).toBe(formatEuroCents(page.balanceCents));
    // The two column sums are the sum of the printed rows.
    expect(doc.rows.reduce((s, r) => s + r.incomeCents, 0)).toBe(doc.totals.incomeCents);
    expect(doc.rows.reduce((s, r) => s + r.expenseCents, 0)).toBe(doc.totals.expenseCents);
    // The lines of the block add up to the Saldo.
    expect(doc.block.reduce((s, b) => s + b.cents, 0)).toBe(doc.saldo.cents);
  });

  it('prints only the block lines that are not zero', async () => {
    const list = (await entries()).filter(e => e.source === 'bargeld_income');
    const doc = buildCashBookDocument({ ...base, entries: list });
    expect(doc.block.map(b => b.label)).toEqual(['Bareinnahmen']);
  });

  it('lists the rows ascending by date, then id, with the German Art names', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const keys = doc.rows.map(r => `${r.isoDate}`);
    expect(keys).toEqual([...keys].sort());
    expect(doc.rows.filter(r => r.isoDate === '2026-11-03').map(r => r.cells[2])).toEqual(['Max Muster', 'Ayşe Demir']);
    expect(new Set(doc.rows.map(r => r.cells[1]))).toEqual(new Set([
      'Bareinnahme', 'Beleg', 'Gehalt bar', 'Storno Gehalt', 'Einzahlung', 'Auszahlung',
    ]));
    expect(doc.rows[0].cells.slice(0, 2)).toEqual(['02.11.2026', 'Einzahlung']);
  });

  it('puts an amount on the side of its direction and leaves the other cell empty', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    for (const row of doc.rows) {
      expect(row.cells[4] === '').toBe(row.incomeCents === 0);
      expect(row.cells[5] === '').toBe(row.expenseCents === 0);
    }
  });

  it('claims no opening or closing balance', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const all = JSON.stringify(doc);
    expect(all).not.toMatch(/Anfangs|Endbestand|Schluss|Kassenstand/);
    expect(doc.saldo.label).toBe('Saldo des Zeitraums');
  });

  it('names the period the way the document prints it', async () => {
    const doc = buildCashBookDocument({ ...base, entries: [] });
    expect(doc.periodLine).toBe('Zeitraum: 01.11.2026 bis 30.11.2026');
    expect(doc.title).toBe('Kassenbuch');
  });
});
