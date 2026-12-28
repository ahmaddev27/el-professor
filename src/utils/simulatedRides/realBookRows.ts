import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import { classifyTimestampCell, formatWall, parseDate, parseTime } from '../fahrtenbuchImportParser';
import { bookRealTrips } from './realTrips';
import { FAHRTENBUCH_NO_VALUE, STATUS_WORD, dayOfRide } from './bookLeaf';
import type { Cell, Row } from './monthWorkbook';
import type { RealTrip } from './realTrips';
import { reideyRowInUberWords } from './reideyRowWords';
import { formatStamp } from './time';
import type { FullMonthResult } from './fullMonth';
import type { SimRide } from './types';

/**
 * The real rides of a month as rows of the downloaded Fahrtenbuch (brief 26.12.2026, D1 to D3).
 *
 * A real ride stands in the book as it was stored: the 18 cells of the imported file's own row, then the
 * label IMPORTIERT. Nothing is corrected here: no tariff, no calibration, no plate formatting, no other
 * driver name. One row is read before it is written: a trip from Reidey stored in the writer's old words
 * (before 20261227180000) is read into the words of Uber's own file (`reideyRowInUberWords`), so it looks
 * like every other row; its plate, driver, date, position and addresses are not touched. These rows are
 * added only when the book's rows are built, so `month.rides`, the totals, the verification and the run id
 * are what they were without them. The set of trips is `bookRealTrips`, the
 * same one the Monatsabschluss and the screen's count read; there is no second filter.
 *
 * The stored row is read by header NAME, never by position (raw_data_json lists its keys END first).
 */
export const REAL_BOOK_LABEL = 'IMPORTIERT';

const DATE_COLUMN = 'Datum der Fahrt';

/**
 * An Excel serial in a date or time column is what the importer kept of a cell Excel stored as a date. It
 * becomes the book's text stamp through the importer's own readers (`classifyTimestampCell`, `parseDate`,
 * `parseTime`); a number they cannot read stays the number it was.
 */
function serialToText(column: string, serial: number): Cell {
  if (column === DATE_COLUMN) return parseDate(serial) ?? serial;
  const read = classifyTimestampCell(serial);
  if (read.kind === 'datetime') return `${formatWall(read.wall)}.000`;
  if (read.kind === 'time') return parseTime(serial) ?? serial;
  return parseDate(serial) ?? serial;
}

const STAMP_COLUMNS: ReadonlySet<string> = new Set([
  'Datum/Uhrzeit Auftragseingang', 'Uhrzeit der Auftragsuebermittlung', 'Geplante Abholzeit',
  DATE_COLUMN, 'Uhrzeit des Fahrtbeginns', 'Uhrzeit des Fahrtendes',
]);

/** One stored cell as the book writes it: as stored; nothing, an empty cell or the null marker as the null marker. */
function storedCell(column: string, value: unknown): Cell {
  if (value === null || value === undefined) return FAHRTENBUCH_NO_VALUE;
  if (typeof value === 'number') return Number.isFinite(value) && STAMP_COLUMNS.has(column) ? serialToText(column, value) : value;
  const text = typeof value === 'string' ? value : String(value);
  return text.trim() === '' ? FAHRTENBUCH_NO_VALUE : text;
}

const msOrNothing = (ms: number | null, millis: boolean): Cell => (ms === null ? FAHRTENBUCH_NO_VALUE : formatStamp(ms, millis));
const centsOrNothing = (cents: number | null): Cell => (cents === null ? FAHRTENBUCH_NO_VALUE : cents / 100);
const textOrNothing = (text: string | null): Cell => (text === null || text.trim() === '' ? FAHRTENBUCH_NO_VALUE : text);

function typedStatus(t: RealTrip): Cell {
  if (t.canceled || t.status === 'cancelled') return STATUS_WORD.cancelled;
  return t.status === 'completed' ? STATUS_WORD.completed : FAHRTENBUCH_NO_VALUE;
}

/** What the typed columns know of each of the 18 cells; a cell they do not hold is the null marker, never a guess. */
function typedCells(t: RealTrip): Record<string, Cell> {
  return {
    'Uhrzeit der Auftragsuebermittlung': msOrNothing(t.orderTransmittedMs, true),
    [DATE_COLUMN]: textOrNothing(t.tripDate),
    Fahrtstatus: typedStatus(t),
    'Uhrzeit des Fahrtbeginns': t.startMs !== null ? msOrNothing(t.startMs, false) : textOrNothing(t.startTime),
    'Uhrzeit des Fahrtendes': t.endMs !== null ? msOrNothing(t.endMs, false) : textOrNothing(t.endTime),
    Kennzeichen: textOrNothing(t.plate),
    Fahrername: textOrNothing(t.driverName),
    Fahrpreis: centsOrNothing(t.fareStoredCents),
    Trinkgeld: centsOrNothing(t.tipStoredCents),
    Abholort: textOrNothing(t.pickup),
    Zielort: textOrNothing(t.destination),
  };
}

/** The 18 cells of the imported file's columns, then IMPORTIERT. A name the stored row lacks falls back to the typed column. */
export function realBookRow(t: RealTrip): Row {
  const typed = typedCells(t);
  const raw = t.raw ? reideyRowInUberWords(t.raw, t.carType ?? null) : null;
  const cells = FAHRTENBUCH_ORIGINAL_COLUMNS.map((column): Cell => {
    if (raw && Object.prototype.hasOwnProperty.call(raw, column)) return storedCell(column, raw[column]);
    return typed[column] ?? FAHRTENBUCH_NO_VALUE;
  });
  return [...cells, REAL_BOOK_LABEL];
}

interface Keyed { day: string; at: number }

/**
 * The generated rows in their own order with the real rows between them by operating day and start, the order
 * `closingRidesSheetRows` uses. A real row goes before the first generated row that starts after it, so the
 * generated rows never swap places; with no real trip the generated rows come back as they were.
 */
export function mergeBookRows(
  generated: ReadonlyArray<{ ride: SimRide; row: Row }>,
  result: FullMonthResult,
): Row[] {
  const s = result.provenance.settings;
  const real = bookRealTrips(result)
    .map(t => ({ day: t.operatingDay, at: t.startMs ?? Infinity, id: t.tripId, row: realBookRow(t) }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.at - b.at || a.id.localeCompare(b.id));
  const out: Row[] = [];
  let next = 0;
  const before = (a: Keyed, b: Keyed): boolean => a.day.localeCompare(b.day) < 0 || (a.day === b.day && a.at <= b.at);
  for (const g of generated) {
    const key: Keyed = { day: dayOfRide(g.ride, s), at: g.ride.startMs ?? g.ride.orderTransmittedMs };
    while (next < real.length && before(real[next], key)) out.push(real[next++].row);
    out.push(g.row);
  }
  while (next < real.length) out.push(real[next++].row);
  return out;
}

/** Whether the book carries real rows: the one condition for the second notice row. */
export const bookHasRealRows = (result: FullMonthResult): boolean => bookRealTrips(result).length > 0;
