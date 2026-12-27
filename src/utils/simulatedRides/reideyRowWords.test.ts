import { describe, expect, it } from 'vitest';
import { STATUS_WORD } from './bookLeaf';
import { isOldReideyRow, isReideyRow, reideyRowInUberWords } from './reideyRowWords';

/**
 * A Reidey trip stored in the writer's old words reads into Uber's own form (brief 27.12.2026, part 1.2).
 * Every plate, name and address here is invented.
 */

/** A completed cash trip as the writer before 20261227180000 stored it: 26 keys. */
function oldRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    'Datum/Uhrzeit Auftragseingang': '2026-11-28 09:58:00', 'Uhrzeit der Auftragsuebermittlung': '2026-11-28 09:59:00',
    'Geplante Abholzeit': null, 'Datum der Fahrt': '2026-11-28', Fahrtstatus: 'Abgeschlossen',
    'Standort des Fahrzeugs bei Auftragsuebermittlung': '50.12345 8.6543',
    'Uhrzeit des Fahrtbeginns': '2026-11-28 10:04:00', 'Uhrzeit des Fahrtendes': '2026-11-28 10:27:00',
    Kennzeichen: 'RT-WA 101', Fahrzeugtyp: 'UberX', Fahrername: 'Erika Beispiel', Fahrpreis: '23.90', Trinkgeld: null,
    Kilometer: '12.40', Zahlungsart: 'Bargeld', Abholort: 'Beispielweg 1, 12345 Beispielstadt',
    Zielort: 'Beispielweg 9, 12345 Beispielstadt', 'Vorreservierte Fahrt': null,
    uber_trip_uuid: '33333333-3333-4333-8333-333333333301', uber_driver_uuid: null, uber_vehicle_uuid: null,
    uber_service_type: 'UberX', uber_trip_status: 'completed', uber_product_type: 'UberX', uber_rider_total: '26.00',
    uber_payment_method: 'cash', ...over,
  };
}

/** The same trip as the writer stores it now. */
function newRow(over: Record<string, unknown> = {}): Record<string, unknown> {
  return oldRow({
    'Datum/Uhrzeit Auftragseingang': '2026-11-28 09:58:00.000', 'Uhrzeit der Auftragsuebermittlung': '2026-11-28 09:59:00.000',
    'Uhrzeit des Fahrtbeginns': '2026-11-28 10:04:00.000', 'Uhrzeit des Fahrtendes': '2026-11-28 10:27:00.000',
    Fahrtstatus: 'abgeschlossen', Fahrzeugtyp: 'Testmodell Kombi', Fahrpreis: 23.9, Kilometer: 12.4, Zahlungsart: 'Bar', ...over,
  });
}

const UNTOUCHED = [
  'Kennzeichen', 'Fahrername', 'Datum der Fahrt', 'Standort des Fahrzeugs bei Auftragsuebermittlung', 'Abholort', 'Zielort',
  'Trinkgeld', 'Vorreservierte Fahrt', 'Geplante Abholzeit', 'uber_trip_uuid', 'uber_product_type', 'uber_rider_total',
];

describe('a Reidey row in the old words', () => {
  it('reads into the words, numbers and stamps of Uber\'s file, with our car\'s type', () => {
    const read = reideyRowInUberWords(oldRow(), 'Testmodell Kombi');
    expect(read).toEqual(newRow());
    expect(typeof read.Fahrpreis).toBe('number');
    expect(typeof read.Kilometer).toBe('number');
  });

  it('keeps plate, driver, date, position, both addresses and every unknown value exactly as stored', () => {
    const stored = oldRow();
    const read = reideyRowInUberWords(stored, 'Testmodell Kombi');
    for (const column of UNTOUCHED) expect(read[column], column).toBe(stored[column]);
    expect(Object.keys(read)).toEqual(Object.keys(stored));
  });

  it('gives Fahrzeugtyp null, never the product, when our list holds no type for the plate', () => {
    expect(reideyRowInUberWords(oldRow(), null).Fahrzeugtyp).toBeNull();
  });

  it('writes a cancellation as storniert and App, and keeps its missing times and distance null', () => {
    const read = reideyRowInUberWords(oldRow({
      Fahrtstatus: 'Storniert', Zahlungsart: 'Uber App', 'Uhrzeit des Fahrtbeginns': null, 'Uhrzeit des Fahrtendes': null,
      Kilometer: null, Fahrpreis: '5.00',
    }), null);
    expect(read.Fahrtstatus).toBe(STATUS_WORD.cancelled);
    expect(read.Zahlungsart).toBe('App');
    expect(read['Uhrzeit des Fahrtbeginns']).toBeNull();
    expect(read['Uhrzeit des Fahrtendes']).toBeNull();
    expect(read.Kilometer).toBeNull();
    expect(read.Fahrpreis).toBe(5);
  });

  it('keeps a stamp that has a fraction, a status it has no word for, and a fare that is not a decimal', () => {
    const read = reideyRowInUberWords(oldRow({
      'Uhrzeit des Fahrtbeginns': '2026-11-28 10:04:00.250', Fahrtstatus: 'delivery_failed', Fahrpreis: 'unbekannt',
    }), null);
    expect(read['Uhrzeit des Fahrtbeginns']).toBe('2026-11-28 10:04:00.250');
    expect(read.Fahrtstatus).toBe('delivery_failed');
    expect(read.Fahrpreis).toBe('unbekannt');
  });

  it('does not change the stored object it was given', () => {
    const stored = oldRow();
    const copy = structuredClone(stored);
    reideyRowInUberWords(stored, 'Testmodell Kombi');
    expect(stored).toEqual(copy);
  });
});

describe('every other row comes back as the same object', () => {
  it('a Reidey row in the new form: nothing changes, not even with another car type', () => {
    const stored = newRow();
    expect(isOldReideyRow(stored)).toBe(false);
    expect(reideyRowInUberWords(stored, 'Ein anderer Typ')).toBe(stored);
    expect(reideyRowInUberWords(newRow({ Fahrzeugtyp: null }), 'Ein anderer Typ').Fahrzeugtyp).toBeNull();
  });

  it('a row of an imported file, even one with the old words in it', () => {
    const imported = oldRow();
    delete imported.uber_trip_uuid;
    expect(isReideyRow(imported)).toBe(false);
    expect(reideyRowInUberWords(imported, 'Testmodell Kombi')).toBe(imported);
  });

  it('control: the same row with its trip id is read', () => {
    expect(isOldReideyRow(oldRow())).toBe(true);
    expect(reideyRowInUberWords(oldRow(), null)).not.toEqual(oldRow());
  });
});
