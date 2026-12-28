import { describe, expect, it } from 'vitest';
import { loadCashLedger } from './loadCashLedger';
import { buildCashBookDocument } from './documentModel';
import { CASH_BOOK_LABELS } from './documentText';
import {
  sortCashEntriesByDateDesc, summarizeCashLedger, type CashLedgerEntry, type CashLedgerSource,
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

const entry = (id: string, date: string, source: CashLedgerSource, direction: 'in' | 'out', amountCents: number): CashLedgerEntry => ({
  id, date, source, direction, amountCents, description: `Beschreibung ${id}`, driverName: 'Max Muster',
});

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

describe('buildCashBookDocument: one row per week', () => {
  it('has one row per calendar week of the range, cut at both ends', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    // 01.11.2026 is a Sunday and 30.11.2026 a Monday: both ends are weeks of one day.
    expect(doc.rows.map(r => r.periodText)).toEqual([
      '01.11.2026 bis 01.11.2026', '02.11.2026 bis 08.11.2026', '09.11.2026 bis 15.11.2026',
      '16.11.2026 bis 22.11.2026', '23.11.2026 bis 29.11.2026', '30.11.2026 bis 30.11.2026',
    ]);
    expect(doc.headers).toEqual(['Datum (von ... bis ...)', 'Einnahmen (bar)', 'Ausgaben (bar)']);
  });

  it('is one row for one week', async () => {
    const list = (await entries()).filter(e => e.date >= '2026-11-02' && e.date <= '2026-11-08');
    const doc = buildCashBookDocument({ ...base, from: '2026-11-02', to: '2026-11-08', entries: list });
    expect(doc.rows).toHaveLength(1);
    expect(doc.rows[0].incomeCents).toBe(doc.totals.incomeCents);
    expect(doc.rows[0].expenseCents).toBe(doc.totals.expenseCents);
  });

  it('puts an entry of a first week the range cuts into that week', () => {
    const doc = buildCashBookDocument({
      ...base, from: '2026-11-04', to: '2026-11-10', entries: [entry('w', '2026-11-05', 'beleg', 'out', 1234)],
    });
    expect(doc.rows.map(r => [r.periodText, r.expenseCents])).toEqual([
      ['04.11.2026 bis 08.11.2026', 1234], ['09.11.2026 bis 10.11.2026', 0],
    ]);
  });

  it('keeps a week without a movement, with 0,00 € twice', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const empty = doc.rows.find(r => r.periodText === '16.11.2026 bis 22.11.2026')!;
    expect([empty.incomeText, empty.expenseText]).toEqual([formatEuroCents(0), formatEuroCents(0)]);
  });

  it('adds the rows up to the Summe row, the Summe row and the block to the Saldo', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    expect(sum(doc.rows.map(r => r.incomeCents))).toBe(doc.totals.incomeCents);
    expect(sum(doc.rows.map(r => r.expenseCents))).toBe(doc.totals.expenseCents);
    expect(doc.totals.incomeCents - doc.totals.expenseCents).toBe(doc.saldo.cents);
    expect(sum(doc.block.map(b => b.cents))).toBe(doc.saldo.cents);
    expect(doc.totals.incomeText).toBe(formatEuroCents(doc.totals.incomeCents));
  });

  it('explains the two columns with the block: Einnahmen and Ausgaben are its lines', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const byLabel = Object.fromEntries(doc.block.map(b => [b.label, b.cents]));
    expect(doc.totals.incomeCents).toBe(byLabel['Bareinnahmen'] + byLabel['Einzahlungen']);
    expect(doc.totals.expenseCents).toBe(-(byLabel['Belege'] + byLabel['Gehälter bar'] + byLabel['Auszahlungen']));
  });

  it('counts incoming Sonstige as Einnahmen and outgoing Sonstige as Ausgaben, each its own line of the block', () => {
    const doc = buildCashBookDocument({
      ...base, entries: [entry('o1', '2026-11-03', 'other', 'in', 700), entry('o2', '2026-11-04', 'other', 'out', 200)],
    });
    expect(doc.totals.incomeCents).toBe(700);
    expect(doc.totals.expenseCents).toBe(200);
    expect(doc.block).toEqual([
      { label: 'Sonstige Einnahmen', cents: 700, text: formatEuroCents(700) },
      { label: 'Sonstige Ausgaben', cents: -200, text: formatEuroCents(-200) },
    ]);
    // A direction that did not move has no line, as every other kind.
    const onlyIn = buildCashBookDocument({ ...base, entries: [entry('o3', '2026-11-03', 'other', 'in', 700)] });
    expect(onlyIn.block.map(b => b.label)).toEqual(['Sonstige Einnahmen']);
  });

  it('adds the positive lines of the block up to Einnahmen and the negative ones to Ausgaben, Sonstige both ways included', async () => {
    const list = [...(await entries()), entry('o1', '2026-11-03', 'other', 'in', 700), entry('o2', '2026-11-24', 'other', 'out', 200)];
    const doc = buildCashBookDocument({ ...base, entries: list });
    expect(doc.block.map(b => b.label)).toEqual([
      'Bareinnahmen', 'Belege', 'Gehälter bar', 'Einzahlungen', 'Auszahlungen', 'Sonstige Einnahmen', 'Sonstige Ausgaben',
    ]);
    expect(sum(doc.block.filter(b => b.cents > 0).map(b => b.cents))).toBe(doc.totals.incomeCents);
    expect(-sum(doc.block.filter(b => b.cents < 0).map(b => b.cents))).toBe(doc.totals.expenseCents);
    expect(sum(doc.block.map(b => b.cents))).toBe(doc.saldo.cents);
  });

  it('nets a Storno of the same week against its salary, never as income', () => {
    const doc = buildCashBookDocument({
      ...base, entries: [
        entry('q', '2026-11-03', 'gehaltsquittung', 'out', 30000),
        entry('s', '2026-11-05', 'gehaltsquittung_storno', 'in', 5000),
      ],
    });
    const week = doc.rows.find(r => r.periodText === '02.11.2026 bis 08.11.2026')!;
    expect([week.incomeCents, week.expenseCents]).toEqual([0, 25000]);
    expect(doc.saldo.cents).toBe(-25000);
  });

  it('lowers the later week of a Storno below zero and prints it with its minus', async () => {
    // The fixture pays a Gehaltsquittung on 06.11. and voids 50,00 € of it on 10.11.; 20,00 € and 7,50 € go out that week.
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const week = doc.rows.find(r => r.periodText === '09.11.2026 bis 15.11.2026')!;
    expect([week.incomeCents, week.expenseCents]).toEqual([0, -2250]);
    expect(week.expenseText).toBe(formatEuroCents(-2250));
    expect(week.expenseText).toMatch(/^[-−]22,50/);
  });

  it('throws for an entry that lies in no week of the range rather than lose it from the rows', () => {
    expect(() => buildCashBookDocument({ ...base, entries: [entry('late', '2026-12-01', 'beleg', 'out', 100)] }))
      .toThrow(/late/);
    expect(() => buildCashBookDocument({ ...base, entries: [entry('early', '2026-10-31', 'beleg', 'out', 100)] }))
      .toThrow(/early/);
  });
});

describe('buildCashBookDocument: what it shows and what it keeps out', () => {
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
    expect(doc.saldo.text).toBe(formatEuroCents(page.balanceCents));
  });

  it('names no driver, no description and no single movement', async () => {
    const list = await entries();
    const all = JSON.stringify(buildCashBookDocument({ ...base, entries: list }));
    // The loader's fallback descriptions name a kind (`Beleg`), as the block does; every other text is the row's own.
    const fallbacks: string[] = Object.values(CASH_BOOK_LABELS);
    const people = [...list.map(e => e.driverName), ...list.map(e => e.description)]
      .filter(word => word && !fallbacks.includes(word));
    expect(people.length).toBeGreaterThan(0);
    for (const word of new Set(people)) expect(all).not.toContain(word);
    expect(all).not.toMatch(/"(id|description|driverName|source)"/);
  });

  it('prints only the block lines that are not zero', async () => {
    const list = (await entries()).filter(e => e.source === 'bargeld_income');
    const doc = buildCashBookDocument({ ...base, entries: list });
    expect(doc.block.map(b => b.label)).toEqual(['Bareinnahmen']);
  });

  it('claims no opening or closing balance', async () => {
    const doc = buildCashBookDocument({ ...base, entries: await entries() });
    const all = JSON.stringify(doc);
    expect(all).not.toMatch(/Anfangs|Endbestand|Schluss|Kassenstand/);
    expect(doc.saldo.label).toBe('Saldo des Zeitraums');
  });

  it('is called Kassenübersicht and names the period the way the document prints it', () => {
    const doc = buildCashBookDocument({ ...base, entries: [] });
    expect(doc.periodLine).toBe('Zeitraum: 01.11.2026 bis 30.11.2026');
    expect(doc.title).toBe('Kassenübersicht');
  });
});
