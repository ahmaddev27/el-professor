import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildFixtureMonth } from '../../../scripts/lib/reportFixture';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import type { PayloadCell, WorkbookPayload } from '../../lib/workbookContract';
import {
  SIMULATED_LABEL_HEADER, SIMULATED_LABEL_VALUE, SIMULATED_NOTICE, SIMULATED_SHEET_NAME, FAHRTENBUCH_REPORT_SHEET_NAME, findSimulationMarker,
} from './marker';
import {
  FAHRTENBUCH_NO_VALUE, assembleBookPayload, bookRows, buildMonthReport, contractProblem, fareTariffLines, payloadCost,
} from './monthWorkbook';
import { notReadFareTariff } from './fareTariff';
import type { FullMonthResult } from './fullMonth';
import { OPERATIONAL_SHEET_ORDER, buildOperationalReport } from './operationalReport';

/**
 * The Fahrtenbuch report is ONE sheet in Uber's 18 columns (owner, 01.12.2026)
 * and, since 07.12.2026, is named Sheet1 like Uber's; it says SIMULIERT two ways inside it. Every test here has a mutation
 * control: the change that would break it, and the message it then fails with,
 * is written in the PR that introduced the file.
 */
const month = (o: { settings?: { cancellationFeeEnabled: boolean } } = {}) =>
  buildFixtureMonth({ year: 2026, month: 10, seed: 4711, ...o });

const HEADER = [...FAHRTENBUCH_ORIGINAL_COLUMNS, SIMULATED_LABEL_HEADER];
const sheetOf = (p: WorkbookPayload) => p.sheets[0];
const book = (rows: PayloadCell[][], name = 'Sheet1'): XLSX.WorkBook => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return wb;
};

describe('the Fahrtenbuch report is one sheet', () => {
  it('has exactly one sheet, named Sheet1 like Uber\'s export, with a bold header row', async () => {
    const { payload } = buildMonthReport(await month());
    expect(payload.sheets.map(s => s.name)).toEqual(['Sheet1']);
    expect(FAHRTENBUCH_REPORT_SHEET_NAME).toBe('Sheet1');
    expect(sheetOf(payload).header).toBe(true);
  });

  it("starts with Uber's 18 imported headers and the label in column S", async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    expect(rows[0]).toEqual(HEADER);
    expect(rows[0]).toHaveLength(19);
    expect(rows[0][18]).toBe('Kennzeichnung');
  });

  it('says SIMULIERT in column S of every data row, and every row has 19 cells', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    const data = rows.slice(1, -2);
    expect(data.length).toBeGreaterThan(100);
    for (const [i, row] of data.entries()) {
      expect(row, `row ${i + 2}`).toHaveLength(19);
      expect(row[18], `row ${i + 2}`).toBe(SIMULATED_LABEL_VALUE);
    }
  });

  it('ends with one empty row and then the notice in column A', async () => {
    const rows = sheetOf(buildMonthReport(await month()).payload).rows;
    expect(rows.slice(-2)).toEqual([[], [SIMULATED_NOTICE]]);
    expect(rows[rows.length - 3]).toHaveLength(19);
  });

  it('keeps the SIMULIERT_ prefix in the file name', async () => {
    expect(buildMonthReport(await month()).fileName).toMatch(/^SIMULIERT_Monatsbericht_2026-10_4711_/);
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
    const done = rows.slice(1, -2).filter(r => r[4] === 'abgeschlossen');
    const first = done[0];
    expect(String(first[0])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
    expect(String(first[6])).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.000$/);
    expect(String(first[5])).toMatch(/^-?\d+\.\d{6} -?\d+\.\d{6}$/);
    expect(first[2]).toBe(FAHRTENBUCH_NO_VALUE);
    expect(first[3]).toBe(String(first[0]).slice(0, 10));
    expect(['App', 'Bar']).toContain(first[14]);
    expect(rows.slice(1, -2).some(r => r[14] === 'Online')).toBe(false);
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

describe('findSimulationMarker finds each of the signs alone', () => {
  const rowsOf = async () => sheetOf(buildMonthReport(await month()).payload).rows;

  it('the sheet name', async () => {
    const wb = book([[...FAHRTENBUCH_ORIGINAL_COLUMNS], ['x']], SIMULATED_SHEET_NAME);
    expect(findSimulationMarker(wb, wb.SheetNames[0])).toBe('sheet');
  });

  it('the label column', async () => {
    const rows = (await rowsOf()).slice(0, -2);
    const wb = book(rows);
    expect(findSimulationMarker(wb, wb.SheetNames[0])).toBe('label_column');
  });

  it('the notice', async () => {
    const wb = book([[...FAHRTENBUCH_ORIGINAL_COLUMNS], [], [SIMULATED_NOTICE]]);
    expect(findSimulationMarker(wb, wb.SheetNames[0])).toBe('notice_text');
  });

  it('none of them in the real columns alone: a plain Uber-shaped sheet passes', () => {
    const wb = book([[...FAHRTENBUCH_ORIGINAL_COLUMNS], ['2026-10-01 10:00:00.000']]);
    expect(findSimulationMarker(wb, wb.SheetNames[0])).toBeNull();
  });
});

describe('the real Fahrtenbuch import refuses the file', () => {
  it('reads the written bytes back through SheetJS as the modal does and refuses them', async () => {
    const payload = buildMonthReport(await month()).payload;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheetOf(payload).rows), sheetOf(payload).name);
    const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const read = XLSX.read(bytes, { type: 'array' });
    expect(findSimulationMarker(read, read.SheetNames[0])).not.toBeNull();
    // The sheet is Sheet1 (07.12.2026): what refuses the bytes is the label column and the notice inside the data;
    // the independence of each sign is pinned in the tests above and in importGuard.test.ts.
    expect(read.SheetNames).toEqual(['Sheet1']);
    expect(read.SheetNames).not.toContain(SIMULATED_SHEET_NAME);
  });
});

const PIN: Record<string, [number, string]> = {
  'A Fahrten': [391, 'e14f7ebbbea356a90920e5f358ecb5efdab3a4a9832d8091a9e639f2617d8385'],
  'B Monatsuebersicht': [33, '0f1148bb708789956fa70c21c6bfb4add334b01a68fdaffe86b6c28158b83fcf'],
  'C Summe je Fahrer': [5, '55af0f9fbbcf49922598434008f007ec07392352c792780eda1421809f0719f2'],
  'D Summe je Fahrzeug': [4, '0ae24545a5cf4630f8d231d4374adca5a42f18b62abad88bde01b8cb4b14f0db'],
  'E Stornierungen': [27, 'c74e30629e0560baf397bdd20731100f2ae001696ea92a991e67e2a1b83219f9'],
  'F Pruefung und Grenzen': [53, '953e6391abef2f61ada6bb0d0339dbda672d84c3c50bc9fbd14ec0b38a29d21d'],
  'G Routenpruefung': [724, 'a5ac54584bc84c1ed0b86d823d4df7c16393af53cf23a9e50735019e449736db'],
  'H Ereignisse': [5, 'ab10b76d82aa2dd82ee1ddf21a27848b77ddf7b3aebd96471751fb91057b5b38'],
  'H2 Schichtentscheidungen': [105, 'e464001945c39f0a71a2727467760f39890698353d4960b29137848fe282d8ed'],
  'I Quelle und Einstellungen': [83, 'c7cb774b393bff6e9314c56ba1956489f193eacdca684171066f46efeb68cf3c'],
};

/**
 * 03.12.2026 (full-month/4.5.0): the pins of sheets F and H moved, two cells
 * in F and two in H. The fixture holds one blocking note with no window of its
 * own; sheet H now prints it as `human_review` with the simulator's reason
 * (was `hard_block`, the planner's), so F's "davon harte Sperren" reads 1 (was
 * 2) and "davon manuelle Pruefung" reads 1 (was 0). Row counts are the same,
 * and the other eight pins are untouched. Both hashes are the new actual
 * values, taken after reading that diff.
 */
/**
 * 01.12.2026 (full-month/4.4.0): sheet I gained the fare tariff's lines, and
 * its run id and generator version moved with them, because both name what
 * built the month. Nothing else on any sheet moved: the pin above is still
 * 1bd45e8's, checked after the tariff's rows are taken out of sheet I and the
 * two identifiers are put back as that commit wrote them for this fixture.
 */
const PIN_SOURCE_SHEET = 'I Quelle und Einstellungen';
const PIN_RUN_ID = 'SIM-2026-10-4711-0c07d3c2';
const PIN_GENERATOR_VERSION = 'full-month/4.3.0';
// Column A is the SIMULIERT label of every row; the Angabe is column B.
const isTariffRow = (row: readonly PayloadCell[]) => typeof row[1] === 'string' && row[1].startsWith('Tarif');

function as1bd45e8Wrote(name: string, rows: PayloadCell[][], result: FullMonthResult): PayloadCell[][] {
  if (name !== PIN_SOURCE_SHEET) return rows;
  const { runId, generatorVersion } = result.provenance;
  return rows.filter(row => !isTariffRow(row))
    .map(row => row.map(c => (c === runId ? PIN_RUN_ID : c === generatorVersion ? PIN_GENERATOR_VERSION : c)));
}

const pinOf = (rows: unknown) => createHash('sha256').update(JSON.stringify(rows)).digest('hex');

describe('the sheets that moved to the operational report are unchanged', () => {
  it('has the same rows as in the Fahrtenbuch report of 1bd45e8 (count and hash per sheet)', async () => {
    const result = await month();
    const payload = buildOperationalReport(result).payload;
    for (const [name, [count, hash]] of Object.entries(PIN)) {
      const rows = as1bd45e8Wrote(name, payload.sheets.find(s => s.name === name)!.rows, result);
      expect(rows.length, name).toBe(count);
      expect(pinOf(rows), name).toBe(hash);
    }
  });

  it('sheet I carries the tariff the month used, here the standard one because no real trip was read', async () => {
    const result = await month();
    const rows = buildOperationalReport(result).payload.sheets.find(s => s.name === PIN_SOURCE_SHEET)!.rows;
    expect(rows.filter(isTariffRow).map(row => row.slice(1))).toEqual(fareTariffLines(notReadFareTariff()));
    expect(rows.map(row => row.slice(1))).toContainEqual(['Tarif', 'Standard (echte Fahrten nicht gelesen)']);
  });

  it('control: sheet I as written today is not 1bd45e8\'s, so the pin above bites only through the declared normalisation', async () => {
    const result = await month();
    const rows = buildOperationalReport(result).payload.sheets.find(s => s.name === PIN_SOURCE_SHEET)!.rows;
    expect(pinOf(rows)).not.toBe(PIN[PIN_SOURCE_SHEET][1]);
    // Leaving one tariff row in, or one identifier as it is now, also misses the pin.
    const oneRowLeft = [...as1bd45e8Wrote(PIN_SOURCE_SHEET, rows, result), rows.find(isTariffRow)!];
    expect(pinOf(oneRowLeft)).not.toBe(PIN[PIN_SOURCE_SHEET][1]);
    const idsKept = rows.filter(row => !isTariffRow(row));
    expect(pinOf(idsKept)).not.toBe(PIN[PIN_SOURCE_SHEET][1]);
  });

  it('lists A to H2 first, then its own sheets, the source sheet and the notice', async () => {
    const payload = buildOperationalReport(await month()).payload;
    expect(payload.sheets.map(s => s.name)).toEqual([...OPERATIONAL_SHEET_ORDER, SIMULATED_SHEET_NAME]);
    expect(contractProblem(payloadCost(payload))).toBeNull();
  });
});

describe('the contract check on the book', () => {
  it('refuses a month too large with a German reason', () => {
    const rows = [HEADER, ...Array.from({ length: 100_001 }, () => HEADER.map(() => 'x'))];
    expect(() => assembleBookPayload(rows)).toThrow(/Zeilen|Zellen/);
  });
});
