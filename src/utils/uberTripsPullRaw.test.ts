import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from './fahrtenbuchExport';
import { tripDay, KNOWN_TRIP_STATUSES, TRIP_STATUS_MAX_CODEPOINTS, isStorableTripStatus } from '../../supabase/functions/_shared/uber-trips-core';

// The pull writes the importer's own 18 columns plus eight uber_* keys into
// raw_data_json, in SQL. This reads the migration and holds that construction
// to the importer's list, so the two cannot part silently.
const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../supabase/migrations/20261209100000_uber_trips_pull.sql', import.meta.url)),
  'utf8',
);

// The raw record and the status rule are restated by later migrations, so they
// are read from the newest migration that defines them; the first file stays
// the one for everything it alone defines (the import, the dispatch-day rule).
const MIGRATIONS_DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
function newestDefining(needle: string): { file: string; text: string } {
  const hits = readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql'))
    .filter(f => readFileSync(join(MIGRATIONS_DIR, f), 'utf8').includes(needle)).sort();
  if (hits.length === 0) throw new Error(`no migration defines ${needle}`);
  const file = hits[hits.length - 1];
  return { file, text: readFileSync(join(MIGRATIONS_DIR, file), 'utf8') };
}
const RAW = newestDefining('FUNCTION app_private.uber_trip_raw');
const VALID = newestDefining('FUNCTION app_private.uber_trip_valid');
const SUSPECT = newestDefining('FUNCTION app_private.uber_trip_status_suspect');

const EXTRA_KEYS = [
  'uber_trip_uuid', 'uber_driver_uuid', 'uber_vehicle_uuid', 'uber_service_type',
  'uber_trip_status', 'uber_product_type', 'uber_rider_total', 'uber_payment_method',
];

function between(text: string, start: string, end: string): string {
  const a = text.indexOf(start);
  const b = text.indexOf(end, a);
  expect(a, `missing ${start}`).toBeGreaterThan(-1);
  expect(b, `missing ${end}`).toBeGreaterThan(a);
  return text.slice(a, b);
}

const rawBody = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_raw', 'REVOKE ALL ON FUNCTION app_private.uber_trip_valid');
const importBody = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_import_for', 'REVOKE ALL ON FUNCTION app_private.uber_trip_day');

const dayRule = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_day', 'FUNCTION app_private.uber_trip_valid');

function missingKeys(text: string): string[] {
  const body = rawBody(text);
  return [...FAHRTENBUCH_ORIGINAL_COLUMNS, ...EXTRA_KEYS].filter(k => !body.includes(`'${k}'`));
}

function headerList(text: string): string[] {
  const body = importBody(text);
  const list = between(body, "jsonb_build_array('Datum/Uhrzeit", "'uber_pull')");
  return [...list.matchAll(/'([^']+)'/g)].map(m => m[1]);
}

describe('the Uber trips pull raw record', () => {
  it('names every importer column and the eight uber keys', () => {
    expect(missingKeys(RAW.text)).toEqual([]);
  });

  it('stores the importer\'s 18 headers, in order, as the import\'s source columns', () => {
    expect(headerList(MIGRATION)).toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });

  it('takes "today" from Berlin\'s operating day, starting at 04:00', () => {
    expect(MIGRATION).toContain("((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date");
  });

  it('dates a trip by one rule: the dispatch, else the order, and nothing else', () => {
    expect(dayRule(MIGRATION)).toContain('coalesce(p_dispatched_at, p_ordered_at)');
    expect(dayRule(MIGRATION)).toContain('app_private.uber_trip_wall_ok(v_text)');
    expect(dayRule(MIGRATION)).not.toMatch(/p_status|p_started_at/);
    const uses = MIGRATION.match(/app_private\.uber_trip_day\(/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(5);
  });

  it('the edge job partitions by the same rule as the writer', () => {
    // dispatched 23:55, started 00:05: the dispatch day, as Uber's own label
    expect(tripDay({ dispatched_at: '2026-03-28 23:55:00', ordered_at: '2026-03-28 23:54:00' })).toBe('2026-03-28');
    // ordered before midnight, dispatched after: the dispatch day
    expect(tripDay({ dispatched_at: '2026-03-29 00:01:00', ordered_at: '2026-03-28 23:58:00' })).toBe('2026-03-29');
    // cancelled before dispatch: the order day
    expect(tripDay({ dispatched_at: null, ordered_at: '2026-03-28 23:58:00' })).toBe('2026-03-28');
  });

  it('control: a copy dating by the start is caught', () => {
    const broken = MIGRATION.replace('coalesce(p_dispatched_at, p_ordered_at)', 'coalesce(p_started_at, p_ordered_at)');
    expect(broken).not.toBe(MIGRATION);
    expect(dayRule(broken)).not.toContain('coalesce(p_dispatched_at, p_ordered_at)');
    expect(dayRule(broken)).toMatch(/p_started_at/);
  });

  it('control: a copy without one key is caught', () => {
    const broken = RAW.text.replace("'Kilometer', CASE", "'Km', CASE");
    expect(broken).not.toBe(RAW.text);
    expect(missingKeys(broken)).toEqual(['Kilometer']);
  });

  it('control: a copy with a header dropped from the import is caught', () => {
    const broken = MIGRATION.replace("'Trinkgeld', 'Kilometer', 'Zahlungsart', 'Abholort'", "'Kilometer', 'Zahlungsart', 'Abholort'");
    expect(headerList(broken)).not.toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });

  it('Fahrtstatus is the two German words for the known ones and the source text verbatim otherwise', () => {
    const body = rawBody(RAW.text);
    expect(body).toContain("'Abgeschlossen'");
    expect(body).toContain("'Storniert'");
    expect(body).toMatch(/ELSE t ->> 'status'/);
    expect(body).not.toMatch(/ELSE 'Storniert'/);
    const keys = [...body.matchAll(/^\s+'([^']+)',/gm)].map(m => m[1]);
    expect(new Set([...FAHRTENBUCH_ORIGINAL_COLUMNS, ...EXTRA_KEYS].filter(k => !keys.includes(k)))).toEqual(new Set());
  });

  it('control: a copy that calls every unknown status Storniert is caught', () => {
    const broken = rawBody(RAW.text).replace(/ELSE t ->> 'status'/, "ELSE 'Storniert'");
    expect(broken).toMatch(/ELSE 'Storniert'/);
  });
});

describe('the status rule: the writer and the edge job agree', () => {
  const validBody = between(VALID.text, 'FUNCTION app_private.uber_trip_valid', 'REVOKE ALL ON FUNCTION app_private.uber_trip_valid');

  it('is read from the newest migration that defines each function', () => {
    expect(VALID.file).toBe('20261209110000_uber_trips_status_tolerant.sql');
    expect(RAW.file).toBe('20261209110000_uber_trips_status_tolerant.sql');
    expect(SUSPECT.file).toBe('20261209110000_uber_trips_status_tolerant.sql');
  });

  it('the writer takes a string that is not blank and has at most 64 code points', () => {
    expect(validBody).toContain("!~ '[^ \\t\\n\\r\\f\\v]'");
    expect(validBody).toContain(`char_length(t ->> 'status') > ${TRIP_STATUS_MAX_CODEPOINTS}`);
    expect(validBody).not.toMatch(/status'\) (NOT )?IN/);
    expect(isStorableTripStatus('x'.repeat(TRIP_STATUS_MAX_CODEPOINTS))).toBe(true);
    expect(isStorableTripStatus('x'.repeat(TRIP_STATUS_MAX_CODEPOINTS + 1))).toBe(false);
  });

  it('the known statuses are the ones the apply names', () => {
    const apply = VALID.text.slice(VALID.text.indexOf('FUNCTION public.fahrtenbuch_uber_trips_apply'));
    expect(apply).toContain("IN ('rider_cancelled', 'driver_cancelled')");
    expect(apply).toContain("= 'completed'");
    expect(KNOWN_TRIP_STATUSES).toEqual(['completed', 'rider_cancelled', 'driver_cancelled']);
  });

  it('the suspect rule is two traces: both times, or a fare and a distance, and nothing else', () => {
    const body = between(SUSPECT.text, 'FUNCTION app_private.uber_trip_status_suspect', 'REVOKE ALL ON FUNCTION app_private.uber_trip_status_suspect');
    expect(body).toContain("'started_at'");
    expect(body).toContain("'arrived_at'");
    expect(body).toContain("'fare_cents'");
    expect(body).toContain("'distance_km'");
    expect(body).not.toMatch(/rider_total_cents|payment_method|plate/);
  });

  it('control: a copy with the 64 raised is caught', () => {
    const broken = validBody.replace('> 64', '> 65');
    expect(broken).not.toContain(`> ${TRIP_STATUS_MAX_CODEPOINTS}`);
  });
});
