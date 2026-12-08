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
    expect(missingKeys(MIGRATION)).toEqual([]);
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
    const broken = MIGRATION.replace("'Kilometer', CASE", "'Km', CASE");
    expect(missingKeys(broken)).toEqual(['Kilometer']);
  });

  it('control: a copy with a header dropped from the import is caught', () => {
    const broken = MIGRATION.replace("'Trinkgeld', 'Kilometer', 'Zahlungsart', 'Abholort'", "'Kilometer', 'Zahlungsart', 'Abholort'");
    expect(headerList(broken)).not.toEqual(FAHRTENBUCH_ORIGINAL_COLUMNS);
  });
});
