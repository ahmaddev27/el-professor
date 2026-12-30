import { describe, expect, it } from 'vitest';
import { buildFixtureMonth, FIXTURE_DRIVERS } from '../../../scripts/lib/reportFixture';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import type { FullMonthResult } from './fullMonth';
import { FAHRTENBUCH_NO_VALUE, bookRows, type Row } from './monthWorkbook';
import { embeddedBookRow, simulatedRealBookRow } from './realBookRows';
import { readRealTrips, type RealTripRow } from './realTrips';
import { formatStamp } from './time';
import type { EmbeddedTrip } from './types';

/** A real trip a duty was built around, as its Fahrtenbuch row. Every value here is invented. */
const YEAR = 2026;
const MONTH = 10;
const DRIVER = FIXTURE_DRIVERS[2];
const START = Date.parse('2026-10-12T08:12:00Z');
const END = Date.parse('2026-10-12T08:41:30Z');

function storedRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    'Datum/Uhrzeit Auftragseingang': '2026-10-12 10:04:30.100', 'Uhrzeit der Auftragsuebermittlung': '2026-10-12 10:05:00.250',
    'Geplante Abholzeit': '\\N', 'Datum der Fahrt': '2026-10-12', Fahrtstatus: 'abgeschlossen',
    'Standort des Fahrzeugs bei Auftragsuebermittlung': '51.101000 7.002000',
    'Uhrzeit des Fahrtbeginns': '2026-10-12 10:12:00.000', 'Uhrzeit des Fahrtendes': '2026-10-12 10:41:30.000',
    Kennzeichen: 'xx test 9', Fahrzeugtyp: 'Kombi', Fahrername: 'Stored Spelling', Fahrpreis: 77.77, Trinkgeld: 2.5,
    Kilometer: 7.31, Zahlungsart: 'Bar', Abholort: 'Testweg 2, 40210 Demostadt', Zielort: 'Testweg 9, 40210 Demostadt',
    'Vorreservierte Fahrt': 'Ja', ...over,
  };
}

function tripRow(over: Partial<RealTripRow> = {}, raw: Record<string, unknown> = storedRow()): RealTripRow {
  return {
    id: 'emb-1', import_id: 'import-invented', trip_date: '2026-10-12', start_at: '2026-10-12T08:12:00Z', end_at: '2026-10-12T08:41:30Z',
    start_time: '10:12', end_time: '10:41', original_driver_id: DRIVER.id, original_driver_name: DRIVER.name,
    car_identifier: 'XX-TEST-1', route_start: 'Testweg 2, 40210 Demostadt', route_end: 'Testweg 9, 40210 Demostadt',
    price_amount: '77.77', tip_amount: '2.50', cash_amount: '0.00', online_amount: '77.77', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: 'invented:emb-1', is_simulated: false,
    raw_data_json: raw, order_transmitted_at: '2026-10-12T08:05:00.250Z', ...over,
  };
}

const readOf = (rows: RealTripRow[]) => readRealTrips({
  year: YEAR, month: MONTH, rows, timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
  drivers: FIXTURE_DRIVERS.map(d => ({ id: d.id, name: d.name })),
});

const place = (label: string) => ({ lat: 51.1, lon: 7.0, label });
const embeddedOf = (over: Partial<EmbeddedTrip> = {}): EmbeddedTrip => ({
  tripId: 'emb-1', pickup: place('Testweg 2, 40210 Demostadt'), dropoff: place('Testweg 9, 40210 Demostadt'),
  startMs: START, endMs: END, routeKm: 6.4, ...over,
});

/** The month with the trip real, and the first shift carrying it (its plate, type and driver are the shift's own). */
async function monthEmbedding(row: RealTripRow, trip: EmbeddedTrip | null): Promise<FullMonthResult> {
  const base = await buildFixtureMonth({ year: YEAR, month: MONTH, seed: 4711, extra: { realTrips: readOf([row]) } });
  if (!trip) return base;
  const [first, ...rest] = base.month.shifts;
  return { ...base, month: { ...base.month, shifts: [{ ...first, embedded: [trip] }, ...rest] } };
}

const col = (row: Row, name: string) => row[FAHRTENBUCH_ORIGINAL_COLUMNS.indexOf(name)];
const sourceRows = (rows: Row[]) => rows.filter(r => r[15] === 'Testweg 2, 40210 Demostadt');
const embeddedRows = (rows: Row[]) => rows.filter(r => r[6] === formatStamp(START, true));

describe('an embedded real trip in the book', () => {
  it('takes plate, type and driver from the embedding shift, the instants formatted as a generated row, the rest as stored', async () => {
    const result = await monthEmbedding(tripRow(), embeddedOf());
    const shift = result.month.shifts[0];
    const [row] = embeddedRows(bookRows(result));
    expect(col(row, 'Kennzeichen')).toBe(shift.vehicle.plate);
    expect(col(row, 'Fahrzeugtyp')).toBe(shift.vehicle.type);
    expect(col(row, 'Fahrername')).toBe(shift.driver.name);
    expect(col(row, 'Fahrername')).not.toBe('Stored Spelling');
    expect(row[18]).toBe('SIMULIERT');
    expect(col(row, 'Uhrzeit des Fahrtbeginns')).toBe(formatStamp(START, true));
    expect(col(row, 'Uhrzeit des Fahrtendes')).toBe(formatStamp(END, true));
    expect(col(row, 'Fahrtstatus')).toBe('abgeschlossen');
    expect(col(row, 'Fahrpreis')).toBe(77.77);
    expect(col(row, 'Trinkgeld')).toBe(3);
    expect(col(row, 'Zahlungsart')).toBe('App');
    expect(col(row, 'Abholort')).toBe('Testweg 2, 40210 Demostadt');
    expect(col(row, 'Zielort')).toBe('Testweg 9, 40210 Demostadt');
    expect(col(row, 'Vorreservierte Fahrt')).toBe('Nein');
    expect(col(row, 'Standort des Fahrzeugs bei Auftragsuebermittlung')).toBe('51.100000 7.000000');
    expect(col(row, 'Uhrzeit der Auftragsuebermittlung')).toBe('2026-10-12 10:05:00.250');
    expect(col(row, 'Datum/Uhrzeit Auftragseingang')).toBe('2026-10-12 10:04:00.250');
  });

  it('writes the routed kilometres into an empty Kilometer cell only; a stored value, 0 included, stays', async () => {
    for (const empty of [null, '', '  ']) {
      const r = await monthEmbedding(tripRow({}, storedRow({ Kilometer: empty })), embeddedOf());
      expect(col(embeddedRows(bookRows(r))[0], 'Kilometer'), String(empty)).toBe(6.4);
    }
    const stored = await monthEmbedding(tripRow(), embeddedOf());
    expect(col(embeddedRows(bookRows(stored))[0], 'Kilometer')).toBe(7.31);
    const zero = await monthEmbedding(tripRow({}, storedRow({ Kilometer: 0 })), embeddedOf());
    expect(col(embeddedRows(bookRows(zero))[0], 'Kilometer')).toBe(0);
  });

  it('writes the null marker for an empty Kilometer cell when no route is known', async () => {
    const r = await monthEmbedding(tripRow({}, storedRow({ Kilometer: null })), embeddedOf({ routeKm: null }));
    expect(col(embeddedRows(bookRows(r))[0], 'Kilometer')).toBe(FAHRTENBUCH_NO_VALUE);
  });

  it('keeps a non-embedded real trip in the normalized simulated row shape, and a month without embedded trips to today', async () => {
    const plain = await monthEmbedding(tripRow(), null);
    const trip = plain.realTrips!.trips[0];
    expect(sourceRows(bookRows(plain))).toEqual([simulatedRealBookRow(trip)]);
    expect(bookRows({ ...plain, month: { ...plain.month, shifts: plain.month.shifts.map(s => ({ ...s, embedded: undefined })) } })).toEqual(bookRows(plain));
    expect(embeddedBookRow(trip, { shift: plain.month.shifts[0], trip: embeddedOf() })).not.toEqual(simulatedRealBookRow(trip));
  });

  it('leaves the generated rows SIMULIERT and the rides, totals and notice as they were', async () => {
    const plain = await monthEmbedding(tripRow(), null);
    const emb = await monthEmbedding(tripRow(), embeddedOf());
    expect(emb.month.rides).toEqual(plain.month.rides);
    const rows = bookRows(emb).slice(1);
    const generated = (items: Row[]) => items.filter(r => r[18] === 'SIMULIERT' && r[15] !== 'Testweg 2, 40210 Demostadt');
    expect(generated(rows).length).toBe(generated(bookRows(plain).slice(1)).length);
    expect(rows.filter(r => r[18] !== 'SIMULIERT' && r[18] !== 'IMPORTIERT')).toEqual([]);
  });
});
