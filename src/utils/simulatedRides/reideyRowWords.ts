import { STATUS_WORD } from './bookLeaf';

/**
 * A trip from Reidey stored before 20261227180000, read into the words of Uber's own file for the book.
 *
 * Until that migration `app_private.uber_trip_raw` wrote a Reidey trip's row in words of its own: `Abgeschlossen`
 * and `Storniert`, `Bargeld` and `Uber App`, the fare and the distance as text, the four clock times without
 * milliseconds, and the product (`UberX`) as the Fahrzeugtyp. The writer now stores Uber's form, but a stored row
 * is never changed, so a row written before keeps the old words. The simulated book reads such a row through this
 * helper, so that it looks like every other row:
 *
 * - `Fahrtstatus` `Abgeschlossen` and `Storniert` become the book's own words (`STATUS_WORD`); any other status
 *   text stays as it was stored.
 * - `Zahlungsart` `Bargeld` and `Uber App` become `Bar` and `App`.
 * - `Fahrpreis` and `Kilometer` written as a decimal text become that number; any other text stays.
 * - A clock time without a fraction gets `.000`, as Uber's file writes it.
 * - `Fahrzeugtyp` (the product in the old form) becomes the type our car list holds for the plate, else null,
 *   which the book writes as the null marker.
 *
 * Plate, driver, date, position and both addresses are never read here. A row in the new form, and a row of an
 * imported file (no `uber_trip_uuid`), come back as the same object. The old form is marked by the trip's own id
 * (`uber_trip_uuid`) together with the old payment word: each of the three earlier versions of the writer wrote one
 * on every row, the new one never does, and a row of an imported file that says `Bargeld` is left alone.
 */

const OLD_STATUS: Readonly<Record<string, string>> = { Abgeschlossen: STATUS_WORD.completed, Storniert: STATUS_WORD.cancelled };
const OLD_PAYMENT: Readonly<Record<string, string>> = { Bargeld: 'Bar', 'Uber App': 'App' };
const WALL_COLUMNS = [
  'Datum/Uhrzeit Auftragseingang', 'Uhrzeit der Auftragsuebermittlung', 'Uhrzeit des Fahrtbeginns', 'Uhrzeit des Fahrtendes',
] as const;
const NUMBER_COLUMNS = ['Fahrpreis', 'Kilometer'] as const;
const WALL_WITHOUT_FRACTION = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const DECIMAL_TEXT = /^-?\d+(\.\d+)?$/;

/** A row the Reidey intake wrote: it carries the trip's own id. A row of an imported file has none. */
export const isReideyRow = (raw: Readonly<Record<string, unknown>>): boolean => typeof raw.uber_trip_uuid === 'string';

/** Whether a Reidey row still carries the words of the writer before 20261227180000. */
export const isOldReideyRow = (raw: Readonly<Record<string, unknown>>): boolean =>
  isReideyRow(raw) && typeof raw.Zahlungsart === 'string' && Object.prototype.hasOwnProperty.call(OLD_PAYMENT, raw.Zahlungsart);

function mapped(value: unknown, words: Readonly<Record<string, string>>): unknown {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(words, value) ? words[value] : value;
}

const asNumber = (value: unknown): unknown => (typeof value === 'string' && DECIMAL_TEXT.test(value) ? Number(value) : value);
const withMillis = (value: unknown): unknown => (typeof value === 'string' && WALL_WITHOUT_FRACTION.test(value) ? `${value}.000` : value);

/**
 * The stored row in Uber's words. `carType` is the type our car list holds for the trip's plate, or null; it is
 * read only for a row in the old form.
 */
export function reideyRowInUberWords(
  raw: Readonly<Record<string, unknown>>,
  carType: string | null,
): Readonly<Record<string, unknown>> {
  if (!isOldReideyRow(raw)) return raw;
  const out: Record<string, unknown> = { ...raw };
  out.Fahrtstatus = mapped(raw.Fahrtstatus, OLD_STATUS);
  out.Zahlungsart = mapped(raw.Zahlungsart, OLD_PAYMENT);
  for (const column of NUMBER_COLUMNS) if (column in raw) out[column] = asNumber(raw[column]);
  for (const column of WALL_COLUMNS) if (column in raw) out[column] = withMillis(raw[column]);
  out.Fahrzeugtyp = carType;
  return out;
}
