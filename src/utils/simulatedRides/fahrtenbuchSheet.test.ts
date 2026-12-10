import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildFixtureMonth } from '../../../scripts/lib/reportFixture';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import type { PayloadCell, WorkbookPayload } from '../../lib/workbookContract';
import {
  FAHRTENBUCH_NO_VALUE, FAHRTENBUCH_REPORT_SHEET_NAME, assembleBookPayload, bookRows, buildMonthReport, contractProblem, payloadCost,
} from './monthWorkbook';
import { OPERATIONAL_SHEET_ORDER, buildOperationalReport } from './operationalReport';

/**
 * The Fahrtenbuch report is ONE sheet in Uber's 18 columns (owner, 01.12.2026)
 * and, since 07.12.2026, is named Sheet1 like Uber's; it says SIMULIERT two ways inside it. Every test here has a mutation
 * control: the change that would break it, and the message it then fails with,
 * is written in the PR that introduced the file.
 */
const month = (o: { settings?: { cancellationFeeEnabled: boolean } } = {}) =>
  buildFixtureMonth({ year: 2026, month: 10, seed: 4711, ...o });

const HEADER = [...FAHRTENBUCH_ORIGINAL_COLUMNS];
const sheetOf = (p: WorkbookPayload) => p.sheets[0];
describe('the Fahrtenbuch report is one sheet', () => {
  it('has exactly one sheet, named Sheet1 like Uber\'s export, with a bold header row', async () => {
    const { payload } = buildMonthReport(await month());
    expect(payload.sheets.map(s => s.name)).toEqual(['Sheet1']);
    expect(FAHRTENBUCH_REPORT_SHEET_NAME).toBe('Sheet1');
    expect(sheetOf(payload).header).toBe(true);
  });

  it("starts with Uber's 18 imported headers", async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    expect(rows[0]).toEqual(HEADER);
    expect(rows[0]).toHaveLength(18);
  });

  it('writes only the 18 imported columns for each data row', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    const data = rows.slice(1);
    expect(data.length).toBeGreaterThan(100);
    for (const [i, row] of data.entries()) {
      expect(row, `row ${i + 2}`).toHaveLength(18);
    }
  });

  it('does not append marker rows after the ride data', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    expect(rows[rows.length - 1]).toHaveLength(18);
    expect(rows.every(row => row.length === 18)).toBe(true);
  });

  it('keeps a plain report file name', async () => {
    expect(buildMonthReport(await month()).fileName).toMatch(/^Monatsbericht_2026-10_4711_/);
  });

  it('fits the export service and gives a German reason when it would not', async () => {
    const payload = buildMonthReport(await month()).payload;
    expect(contractProblem(payloadCost(payload))).toBeNull();
    expect(contractProblem({ sheets: 1, cells: 400_001, maxRows: 10, maxColumns: 19, bytes: 1000 })).toMatch(/Zellen/);
  });
});

describe('the rides in Uber\'s formats', () => {
  it('writes the importer\'s own words and shapes, and the null marker where there is no value', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    const done = rows.slice(1).filter(r => r[4] === 'abgeschlossen');
    const first = done[0];
    expect(String(first[0])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
    expect(String(first[6])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.000$/);
    expect(String(first[5])).toMatch(/^-?\d+\.\d{6} -?\d+\.\d{6}$/);
    expect(first[2]).toBe(FAHRTENBUCH_NO_VALUE);
    expect(first[3]).toBe(String(first[0]).slice(0, 10));
    expect(['App', 'Bar']).toContain(first[14]);
    expect(rows.slice(1).some(r => r[14] === 'Online')).toBe(false);
    expect(['Ja', 'Nein']).toContain(first[17]);
    for (const n of [11, 12, 13]) expect(typeof first[n]).toBe('number');
  });

  it("writes the car's own Fahrzeugtyp in its column, whatever the run's vehicle carries", async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    const at = HEADER.indexOf('Fahrzeugtyp');
    const types = new Set(rows.slice(1, -2).map(r => r[at]));
    expect([...types]).toEqual(['Limousine']);
  });

  it('writes a cancelled ride with no clock times, destination, tip or kilometres', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    const cancelled = rows.slice(1, -2).filter(r => r[4] === 'storniert');
    expect(cancelled.length).toBeGreaterThan(0);
    for (const r of cancelled) {
      expect([r[6], r[7], r[16]]).toEqual([FAHRTENBUCH_NO_VALUE, FAHRTENBUCH_NO_VALUE, FAHRTENBUCH_NO_VALUE]);
      expect([r[12], r[13]]).toEqual([0, 0]);
    }
  });

  it('puts the cancellation fee in Fahrpreis when the company charges one', async () => {
    const result = await month();
    const fee = result.provenance.settings.cancellationFeeCents / 100;
    const cancelled = bookRows(result).slice(1).filter(r => r[4] === 'storniert');
    expect(fee).toBeGreaterThan(0);
    expect(cancelled.length).toBe(result.revenue.counts.cancelled);
    expect(cancelled.map(r => r[11])).toEqual(cancelled.map(() => fee));
  });

  it('writes 0 in Fahrpreis for a cancellation when the company charges none', async () => {
    const result = await month({ settings: { cancellationFeeEnabled: false } });
    const cancelled = bookRows(result).slice(1).filter(r => r[4] === 'storniert');
    expect(cancelled.length).toBeGreaterThan(0);
    expect(cancelled.map(r => r[11])).toEqual(cancelled.map(() => 0));
  });

  it('adds up to the month\'s fares and fees to the cent', async () => {
    const result = await month();
    const cents = (v: PayloadCell) => Math.round(Number(v) * 100);
    const total = bookRows(result).slice(1).reduce((n, r) => n + cents(r[11]), 0);
    expect(total).toBe(result.revenue.fareCents + result.revenue.cancelledFeeCents);
  });
});

describe('the operational report contains its ordered sheets', () => {
  it('lists every contracted operational sheet and stays within the workbook contract', async () => {
    const payload = buildOperationalReport(await month()).payload;
    expect(payload.sheets.map(s => s.name)).toEqual(OPERATIONAL_SHEET_ORDER);
    expect(payload.sheets.every(s => s.rows.length > 1)).toBe(true);
    expect(contractProblem(payloadCost(payload))).toBeNull();
  });
});

describe('the contract check on the book', () => {
  it('refuses a month too large with a German reason', () => {
    const rows = [HEADER, ...Array.from({ length: 100_001 }, () => HEADER.map(() => 'x'))];
    expect(() => assembleBookPayload(rows)).toThrow(/Zeilen|Zellen/);
  });
});
