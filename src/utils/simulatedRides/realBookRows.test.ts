import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { buildFixtureMonth, FIXTURE_DRIVERS } from '../../../scripts/lib/reportFixture';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import type { FullMonthResult } from './fullMonth';
import { REAL_ROWS_NOTICE, SIMULATED_NOTICE, findSimulationMarker } from './marker';
import { FAHRTENBUCH_NO_VALUE, assembleBookPayload, bookRows, buildMonthReport, type Row } from './monthWorkbook';
import { monthTotals } from './monthTotals';
import { verifyMonth } from './monthVerification';
import { mergeBookRows, realBookRow } from './realBookRows';
import { readRealTrips, type RealTripRow } from './realTrips';
import { formatStamp } from './time';

/**
 * The downloaded Fahrtenbuch carries the month's real rides as IMPORTIERT rows (brief 26.12.2026, D1 to D3).
 * Every company, driver, plate and address here is invented.
 */
const YEAR = 2026;
const MONTH = 10;
const REAL_DRIVER = FIXTURE_DRIVERS[2];

const baseMonth = () => buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711 });

/** The stored cells of one imported ride. The keys are inserted END first, as the database lists them. */
function storedRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  const ordered: Array<[string, unknown]> = [
    ['Vorreservierte Fahrt', 'Nein'], ['Zielort', 'Testweg 9, 40210 Demostadt'], ['Abholort', 'Testweg 2, 40210 Demostadt'],
    ['Zahlungsart', 'Bar'], ['Kilometer', 7.31], ['Trinkgeld', '\\N'], ['Fahrpreis', 77.77], ['Fahrername', REAL_DRIVER.name],
    ['Fahrzeugtyp', 'Kombi'], ['Kennzeichen', 'xx test 9'], ['Uhrzeit des Fahrtendes', '2026-10-12 10:41:30.000'],
    ['Uhrzeit des Fahrtbeginns', '2026-10-12 10:12:00.000'], ['Standort des Fahrzeugs bei Auftragsuebermittlung', '51.101000 7.002000'],
    ['Fahrtstatus', 'abgeschlossen'], ['Datum der Fahrt', '2026-10-12'], ['Geplante Abholzeit', '\\N'],
    ['Uhrzeit der Auftragsuebermittlung', '2026-10-12 10:05:00.250'], ['Datum/Uhrzeit Auftragseingang', '2026-10-12 10:04:30.100'],
  ];
  return { ...Object.fromEntries(ordered), ...over };
}

function tripRow(id: string, over: Partial<RealTripRow> = {}): RealTripRow {
  return {
    id, import_id: 'import-invented', trip_date: '2026-10-12', start_at: '2026-10-12T08:12:00Z', end_at: '2026-10-12T08:41:30Z',
    start_time: '10:12', end_time: '10:41', original_driver_id: REAL_DRIVER.id, original_driver_name: REAL_DRIVER.name,
    car_identifier: 'XX-TEST-1', route_start: 'Teststrasse 1, 40210 Demostadt', route_end: 'Teststrasse 5, 40210 Demostadt',
    price_amount: '12.40', tip_amount: '1.00', cash_amount: '0.00', online_amount: '12.40', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: `invented:${id}`, is_simulated: false,
    raw_data_json: storedRow(), order_transmitted_at: '2026-10-12T08:05:00.250Z', ...over,
  };
}

const readOf = (rows: RealTripRow[]) => readRealTrips({
  year: YEAR, month: MONTH, rows, timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
  drivers: FIXTURE_DRIVERS.map(d => ({ id: d.id, name: d.name })),
});

const monthWith = (rows: RealTripRow[], extra = {}) =>
  buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711, extra: { realTrips: readOf(rows), ...extra } });

const imported = (rows: Row[]) => rows.filter(r => r[18] === 'IMPORTIERT');
const generated = (rows: Row[]) => rows.slice(1).filter(r => r[18] === 'SIMULIERT');

describe('test 11: one stored ride stands in the book as it was stored', () => {
  it('writes its 18 stored cells, labelled IMPORTIERT, in time order between generated rows, with the stored fare under the calibration', async () => {
    const plain = await monthWith([tripRow('real-a')]);
    const dayOfReal = generated(bookRows(plain)).filter(r => String(r[6]).startsWith('2026-10-12'));
    expect(dayOfReal.length).toBeGreaterThan(2);
    // A start between two generated rides of that day, found on the month itself.
    const anchor = dayOfReal[Math.floor(dayOfReal.length / 2)];
    const startText = String(anchor[6]);
    const startMs = Date.parse(`${startText.replace(' ', 'T').slice(0, 19)}+02:00`) + 1000;
    const stored = storedRow({ 'Uhrzeit des Fahrtbeginns': formatStamp(startMs, true) });
    const row = tripRow('real-a', { start_at: new Date(startMs).toISOString(), raw_data_json: stored });
    const calibrated = await monthWith([row], { studyMode: { enabled: true, targetUmsatzCents: 500_000 } });

    expect(calibrated.provenance.studyMode?.enabled).toBe(true);
    const rows = bookRows(calibrated);
    const real = imported(rows);
    expect(real).toHaveLength(1);
    expect(real[0].slice(0, 18)).toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS.map(c => (stored[c] === '' ? FAHRTENBUCH_NO_VALUE : stored[c])));
    expect(real[0][11]).toBe(77.77);
    expect(real[0][9]).toBe('Kombi');
    expect(real[0][8]).toBe('xx test 9');
    const at = rows.indexOf(real[0]);
    const before = rows[at - 1];
    const after = rows[at + 1];
    expect(before[18]).toBe('SIMULIERT');
    expect(after[18]).toBe('SIMULIERT');
    expect(String(before[6]) <= String(real[0][6])).toBe(true);
    expect(String(after[6]) >= String(real[0][6])).toBe(true);
  });
});

describe('test 12: what the book leaves out and how it writes odd cells', () => {
  it('leaves a declined order out and writes a cancelled ride as stored', async () => {
    const rows = bookRows(await monthWith([
      tripRow('cancelled', { is_canceled: true, trip_status: 'cancelled', raw_data_json: storedRow({ Fahrtstatus: 'storniert', Fahrpreis: 5 }) }),
      tripRow('declined', { trip_status: 'declined', raw_data_json: storedRow({ Fahrtstatus: 'abgelehnt', Fahrpreis: 0 }) }),
    ]));
    const real = imported(rows);
    expect(real).toHaveLength(1);
    expect(real[0][4]).toBe('storniert');
    expect(real[0][11]).toBe(5);
    expect(rows.some(r => r[4] === 'abgelehnt')).toBe(false);
  });

  it('writes a numeric date cell as text, and an unknown tip as the null marker, never 0', async () => {
    // 46307 is 2026-10-12 as an Excel serial; 46307.45 is 10:48 that day.
    const row = tripRow('serial', { raw_data_json: storedRow({ 'Datum der Fahrt': 46307, 'Uhrzeit des Fahrtbeginns': 46307.45, 'Uhrzeit des Fahrtendes': 0.5, Trinkgeld: null }) });
    const [real] = imported(bookRows(await monthWith([row])));
    expect(real[3]).toBe('2026-10-12');
    expect(real[6]).toBe('2026-10-12 10:48:00.000');
    expect(real[7]).toBe('12:00');
    expect(real[12]).toBe(FAHRTENBUCH_NO_VALUE);
    expect(real.every(c => c !== undefined && c !== null && c !== '')).toBe(true);
  });

  it('builds a row with no stored row from the typed columns, cell by cell', async () => {
    const [real] = imported(bookRows(await monthWith([tripRow('typed', { raw_data_json: null })])));
    expect(real).toHaveLength(19);
    expect(real[3]).toBe('2026-10-12');
    expect(real[4]).toBe('abgeschlossen');
    expect(real[6]).toBe('2026-10-12 10:12:00.000');
    expect(real[7]).toBe('2026-10-12 10:41:30.000');
    expect(real[1]).toBe('2026-10-12 10:05:00.250');
    expect(real[8]).toBe('XX-TEST-1');
    expect(real[10]).toBe(REAL_DRIVER.name);
    expect(real[11]).toBe(12.4);
    expect(real[12]).toBe(1);
    expect(real[15]).toBe('Teststrasse 1, 40210 Demostadt');
    // No typed column holds these: the null marker, not a guess.
    for (const i of [0, 2, 5, 9, 13, 14, 17]) expect(real[i], FAHRTENBUCH_ORIGINAL_COLUMNS[i]).toBe(FAHRTENBUCH_NO_VALUE);
  });

  it('writes an unknown tip and fare as the null marker while the totals keep their 0', async () => {
    const result = await monthWith([tripRow('unknown', { raw_data_json: null, tip_amount: null, price_amount: null })]);
    const [trip] = result.realTrips!.trips;
    expect([trip.tipCents, trip.fareCents]).toEqual([0, 0]);
    expect([trip.tipStoredCents, trip.fareStoredCents]).toEqual([null, null]);
    const [real] = imported(bookRows(result));
    expect(real[11]).toBe(FAHRTENBUCH_NO_VALUE);
    expect(real[12]).toBe(FAHRTENBUCH_NO_VALUE);
  });

  it('takes a name the stored row lacks from the typed column and the rest from the stored row', async () => {
    const partial = storedRow();
    delete partial.Kennzeichen;
    const row = realBookRow((await monthWith([tripRow('mixed', { raw_data_json: partial })])).realTrips!.trips[0]);
    expect(row[8]).toBe('XX-TEST-1');
    expect(row[9]).toBe('Kombi');
  });
});

describe('test 14: nothing generated is labelled IMPORTIERT, and the simulation does not read the stored row', () => {
  it('labels no generated ride IMPORTIERT and keeps the generated rows in their order', async () => {
    const withReal = await monthWith([tripRow('real-a')]);
    const rows = bookRows(withReal);
    const stripped = bookRows({ ...withReal, realTrips: null } as FullMonthResult);
    expect(withReal.month.rides.some(r => (r as unknown as { label?: string }).label === 'IMPORTIERT')).toBe(false);
    expect(generated(rows)).toEqual(generated(stripped));
    expect(rows.filter(r => r[18] !== 'IMPORTIERT' && r !== rows[0])).toEqual(stripped.slice(1));
    expect(rows).toHaveLength(stripped.length + 1);
  });

  it('gives the same rides, totals, verification and run id whether the stored row is read or not', async () => {
    const withRaw = await monthWith([tripRow('real-a')]);
    const without = await monthWith([tripRow('real-a', { raw_data_json: null, order_transmitted_at: null })]);
    expect(withRaw.provenance.runId).toBe(without.provenance.runId);
    expect(withRaw.provenance.realTrips?.digest).toBe(without.provenance.realTrips?.digest);
    expect(JSON.stringify(withRaw.month.rides)).toBe(JSON.stringify(without.month.rides));
    expect(monthTotals(withRaw)).toEqual(monthTotals(without));
    expect(verifyMonth(withRaw)).toEqual(verifyMonth(without));
  });
});

describe('the notice rows and the size guard', () => {
  it('adds the second notice row only when real rows exist', async () => {
    const plain = buildMonthReport(await baseMonth()).payload.sheets[0].rows;
    expect(plain.slice(-2)).toEqual([[], [SIMULATED_NOTICE]]);
    const withReal = buildMonthReport(await monthWith([tripRow('real-a')])).payload.sheets[0].rows;
    expect(withReal.slice(-3)).toEqual([[], [SIMULATED_NOTICE], [REAL_ROWS_NOTICE]]);
  });

  it('is byte for byte the old book when the month has no real ride', async () => {
    const result = await baseMonth();
    expect(bookRows(result)).toEqual(bookRows({ ...result, realTrips: null } as FullMonthResult));
    expect(imported(bookRows(result))).toHaveLength(0);
  });

  it('counts the real rows in the payload the size guard measures', async () => {
    const result = await monthWith([tripRow('real-a')]);
    const rows = bookRows(result);
    const payload = assembleBookPayload(rows, false, true);
    expect(payload.sheets[0].rows).toHaveLength(rows.length + 3);
    const stripped = assembleBookPayload(rows.filter(r => r[18] !== 'IMPORTIERT'), false, false);
    expect(payload.sheets[0].rows.length).toBeGreaterThan(stripped.sheets[0].rows.length + 1);
  });
});

describe('test 13: the real import refuses the file', () => {
  const book = (rows: unknown[][]): XLSX.WorkBook => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
    return wb;
  };
  const rowsOf = async () => buildMonthReport(await monthWith([tripRow('real-a')])).payload.sheets[0].rows as unknown[][];
  const refused = (rows: unknown[][]) => findSimulationMarker(book(rows), 'Sheet1');

  it('refuses the whole book', async () => {
    expect(refused(await rowsOf())).not.toBeNull();
  });

  it('refuses a file that holds only the IMPORTIERT rows', async () => {
    const rows = await rowsOf();
    const only = [rows[0], ...rows.slice(1).filter(r => r[18] === 'IMPORTIERT')];
    expect(only).toHaveLength(2);
    expect(refused(only)).toBe('label_column');
  });

  it('refuses the file after both notice rows are deleted', async () => {
    const rows = (await rowsOf()).filter(r => r.length > 1);
    expect(rows.some(r => r[0] === SIMULATED_NOTICE || r[0] === REAL_ROWS_NOTICE)).toBe(false);
    expect(refused(rows)).toBe('label_column');
  });

  it('refuses the file after the label column is deleted, each notice row alone being enough', async () => {
    const noLabel = (await rowsOf()).map(r => r.slice(0, 18)).filter(r => r.length > 0);
    expect(refused(noLabel)).toBe('notice_text');
    expect(refused(noLabel.filter(r => r[0] !== SIMULATED_NOTICE))).toBe('notice_text');
    expect(refused(noLabel.filter(r => r[0] !== REAL_ROWS_NOTICE))).toBe('notice_text');
  });
});

describe('review 13: the generated rows keep their own order', () => {
  it('never re-sorts generated rows given out of start order, and places the real row once among them', async () => {
    const result = await monthWith([tripRow('real-a')]);
    const picked = result.month.rides.slice(0, 6).map((ride, i) => ({ ride, row: [`gen-${i}`] as Row }));
    const swapped = [picked[1], picked[0], picked[3], picked[2], picked[5], picked[4]];
    const merged = mergeBookRows(swapped, result);
    expect(merged.filter(r => r[0] !== undefined && String(r[0]).startsWith('gen-'))).toEqual(swapped.map(g => g.row));
    expect(merged.filter(r => r[18] === 'IMPORTIERT')).toHaveLength(1);
    expect(merged).toHaveLength(swapped.length + 1);
  });
});
