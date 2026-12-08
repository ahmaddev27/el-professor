import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from './fahrtenbuchExport';
import { tripDay } from '../../supabase/functions/_shared/uber-trips-core';

// The pull writes the importer's own 18 columns plus eight uber_* keys into
// raw_data_json, in SQL. This reads the migration and holds that construction
// to the importer's list, so the two cannot part silently.
const MIGRATION = readFileSync(
  fileURLToPath(new URL('../../supabase/migrations/20261209100000_uber_trips_pull.sql', import.meta.url)),
  'utf8',
);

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
  between(text, 'FUNCTION app_private.uber_trip_raw', 'FUNCTION app_private.uber_trip_import_for');
const importBody = (text: string) =>
  between(text, 'FUNCTION app_private.uber_trip_import_for', 'REVOKE ALL ON FUNCTION app_private.uber_trip_day');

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
    expect(missingKeys(MIGRATION)).toEqual([]);
  });

  it('stores the importer\'s 18 headers, in order, as the import\'s source columns', () => {
    expect(headerList(MIGRATION)).toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });

  it('takes "today" from Berlin\'s operating day, starting at 04:00', () => {
    expect(MIGRATION).toContain("((now() AT TIME ZONE 'Europe/Berlin') - interval '4 hours')::date");
  });

  it('dates a trip by one rule: the start for a completed trip with one, else the order', () => {
    const day = between(MIGRATION, 'FUNCTION app_private.uber_trip_day', 'REVOKE ALL ON FUNCTION app_private.uber_trip_day');
    expect(day).toContain("p_status = 'completed' AND p_started_at IS NOT NULL");
    expect(day).toContain('THEN p_started_at ELSE p_ordered_at');
    const uses = MIGRATION.match(/app_private\.uber_trip_day\(/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(5);
  });

  it('the edge job partitions by the same rule as the writer', () => {
    const ordered = '2026-03-28 23:50:00';
    const started = '2026-03-29 00:10:00';
    expect(tripDay({ status: 'completed', ordered_at: ordered, started_at: started })).toBe('2026-03-29');
    expect(tripDay({ status: 'driver_cancelled', ordered_at: ordered, started_at: started })).toBe('2026-03-28');
    expect(tripDay({ status: 'completed', ordered_at: ordered, started_at: null })).toBe('2026-03-28');
  });

  it('control: a copy without one key is caught', () => {
    const broken = MIGRATION.replace("'Kilometer', CASE", "'Km', CASE");
    expect(missingKeys(broken)).toEqual(['Kilometer']);
  });

  it('control: a copy with a header dropped from the import is caught', () => {
    const broken = MIGRATION.replace("'Trinkgeld', 'Kilometer', 'Zahlungsart', 'Abholort'", "'Kilometer', 'Zahlungsart', 'Abholort'");
    expect(headerList(broken)).not.toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });
});
