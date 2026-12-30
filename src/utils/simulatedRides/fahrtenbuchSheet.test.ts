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
  'A Fahrten': [347, 'bb3c9270435d694803a84c2922f454f0349ae90b0509bfd8a57cb18d9c1c8fa1'],
  'B Monatsuebersicht': [33, 'c0029de312fa6c29a7d37520e7a54f6f35d5465b5bed49cf1c130119c39fc46a'],
  'C Summe je Fahrer': [5, 'f48c2d5126daf3cc3122500ba9ffe40e1857945895be2d3d93caf95fff40faf5'],
  'D Summe je Fahrzeug': [4, '03aaf858baad7e437dfabb5c19a93478c7271c4a1a93ccc928d18bf0cb65bd58'],
  'E Stornierungen': [34, 'cfe1074f129402ae7f8d27cfde77053495c543c67c5d936a8ead2d04bcfe4870'],
  'F Pruefung und Grenzen': [53, '499ea195db90d20b768d2b6b23d10880890c37b8c98bdb572e38db6e5e351366'],
  'G Routenpruefung': [622, '8576d9d107d93713080ee53def9596ffd15283b1f1801c59071110ca2b2a29fa'],
  'H Ereignisse': [5, 'ab10b76d82aa2dd82ee1ddf21a27848b77ddf7b3aebd96471751fb91057b5b38'],
  'H2 Schichtentscheidungen': [105, 'cd81278f492e54a93d55b3fe5132a597efc31f2207d4016810d25dc8bd4af7a7'],
  'I Quelle und Einstellungen': [84, 'f314645ca13bb0bcb5072df3b0857aa32a51bb4b8420ad257aa20c1748a84751'],
};

/**
 * 28.12.2026 (real trips built into a duty): one cell of sheet F moved and nothing else. The export check
 * `real_trips_kept` is labelled "Echte Fahrten unveraendert, eingebettete in ihrer Schicht, uebrige mit Ruhezeit
 * freigehalten" (was "..., ihre Fahrertage nicht simuliert", wrong since #613 cut a real trip's day instead of
 * blocking it). That is row 15 of F, read in a dump of every sheet on b96ec0c4 and on this branch; the fixture reads
 * no real trip, so its detail ("keine echten Fahrten im Monat"), every ride and every other sheet kept their rows
 * byte for byte. The hash is the new actual value, taken after that diff; the same dump reproduces the old pin on
 * b96ec0c4.
 */
/**
 * 20.12.2026 (full-month/4.16.0): per-ISO-week duty variance. A driver whose week caps summed
 * above MAX_WEEK_WORK_MINUTES had that week divided into equal days (~411 min), so varyDurations
 * saw caps == minutes, had no headroom, and every working day came out the same length (the owner's
 * "repeated hours" report). varyDurations now varies within each ISO week up to each day's real
 * 480-min cap, conserving every ISO-week sum (hence the 2880 cap) and the monthly total, so the
 * full-availability driver's daily durations differ. Every ride draw of that driver moves and with
 * it every sheet that holds a ride, a fare or a time: A 330 -> 347 rows, E 26 -> 34 and G 604 -> 622
 * (varied durations leave some days longer, so more rides fit and more routed gaps and cancellations
 * land), and B, C, D, F, H2 and I changed hash at the same row counts. Only H (the notes' events, no
 * ride in it) kept its pin, the signal that the change is ride-draw-only. Every conservation test
 * (plan == worked per driver, each ISO-week sum <= MAX_WEEK_WORK_MINUTES, day cap <= 480) passes, so
 * no worked minute moved. The hashes are the new actual values, taken after reading that diff.
 * PIN_GENERATOR_VERSION below stays 4.3.0: it is the normaliser for the 1bd45e8 comparison of sheet I.
 */
/**
 * 18.12.2026 (the tip rule): one cell of sheet F moved and nothing else. The export check's
 * label reads "Trinkgeld nur aus Uber-Zahlen, in ganzen Euro" (was "..., centgenau"), because
 * the rides now carry whole euros and the cents are a remainder. That is row 17 of F, read in a
 * dump of the sheet on f9ac1503 and on this branch; the fixture reads no Uber figures, so no
 * ride's tip and no other row moved. The hash is the new actual value, taken after that diff.
 * Sheet I gained one row, 83 -> 84: "Trinkgeld-Rest (EUR, angezeigt, nicht auf Fahrten)", the
 * cents the rides do not carry, beside the three tip lines it already had (0,00 here). Taken out
 * again, the 83 rows hash to bda5691d..., the pin they had before, so no other row of I moved.
 */
/**
 * 14.12.2026 (full-month/4.14.0): zero address repeat. No address is used twice in the month, so every
 * ride after the first duty draws its pickup and dropoff from addresses no earlier ride used; the legs
 * are longer than the nearest-address draw made them, fewer rides fit a duty: A 375 -> 330 rows, E 39 -> 26
 * and G 668 -> 604, and B, C, D, F, H2 and I changed hash at the same row counts. Only H (the notes' events,
 * no ride in it) kept its pin, the signal that the change is ride-draw-only. Every conservation test
 * (plan == worked, fares, legs) passes unedited, so no worked minute moved. The hashes are the new actual
 * values, taken after reading that diff. PIN_GENERATOR_VERSION below stays 4.3.0: it is the normaliser for
 * the 1bd45e8 comparison of sheet I.
 */
/**
 * 12.12.2026 (full-month/4.10.0): address spread. A pickup is now drawn from a wider ring of real
 * addresses and the least-used candidate is chosen, so the same Abholort stops repeating; every
 * ride draw moves and with it every sheet that holds a ride, a fare or a time: A 369 -> 375 rows
 * and E 38 -> 39 and G 658 -> 668 (a different preferred candidate per pickup gives a slightly
 * different leg, so a few more rides fit and a few more routed gaps and cancellations land), and
 * B, C, D, F, H2 and I changed hash at the same row counts. Only H (the notes' events, no ride in
 * it) kept its pin, which is the signal the change is ride-draw-only. The 2-5 min repositioning
 * preference still bounds every leg and the per-driver monthly minutes are conserved
 * (fareFirstOrder and driverMonthPlan still pin plan == worked), so no worked minute moved. The
 * hashes are the new actual values, taken after reading that diff. PIN_GENERATOR_VERSION below
 * stays 4.3.0: it is the normaliser for the 1bd45e8 comparison of sheet I.
 */

/**
 * 11.12.2026 (full-month/4.8.0): worked days no longer share one duration.
 * varyDurations redistributes each driver's planned minutes across the month (the
 * owner's fix for identical daily durations), so every ride draw moves and with it
 * every sheet that holds a ride, a fare or a time: A 387 -> 369 rows and E 45 -> 38
 * and G 680 -> 658 (varied, mostly shorter duties leave fewer rides, routed gaps and
 * cancellations), and B, C, D, F, H2 and I changed hash at the same row counts. Only
 * H (the notes' events, no ride in it) kept its pin. The per-driver monthly total is
 * conserved to the minute, so no worked minute is created or lost (measured seed 4711:
 * plan == worked == 4154 for both drivers, 0 refusals, 0 violations; fareFirstOrder
 * pins worked == plan and driverMonthPlan.test.ts pins the monthly conservation). The
 * hashes are the new actual values, taken after reading that diff. PIN_GENERATOR_VERSION
 * below stays 4.3.0: it is the normaliser for the 1bd45e8 comparison of sheet I.
 */

/**
 * 08.12.2026 (full-month/4.7.0): fare noise after the floor, and a duty's first
 * order after an idle lead-in. Every ride draw after the first duty moved, so
 * every sheet with a ride, a fare or a time moved: A 391 -> 387 rows (the lead-in
 * leaves less of a duty for rides), E 27 -> 45 and G 724 -> 680 (the same draw
 * lands more cancellations and fewer routed gaps), and C, D, B, F, H2 and I
 * changed hash at the same row counts. Only H (the notes' events, no ride in
 * it) kept its pin. The planned duty of every driver and day is what it was
 * (fareFirstOrder.test.ts pins that), so no worked minute moved. The hashes
 * are the new actual values, taken after reading that diff. PIN_GENERATOR_VERSION
 * below stays 4.3.0: it is the normaliser for the 1bd45e8 comparison of sheet I.
 */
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
