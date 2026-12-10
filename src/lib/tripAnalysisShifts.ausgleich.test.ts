import { describe, expect, it, vi } from 'vitest';

// The screen module reads nothing at import; the client is only named.
vi.mock('./supabase', () => ({ supabase: {} }));

import { buildPdfRows, storageRowsOf } from '../components/MonatsplanungStundennachweisPreview';
import { shiftsFromSavedStundennachweise } from './tripAnalysisShifts';

/**
 * D1 of the owner's decisions on PR #456 (06.12.2026): the Fahrtenanalyse reads
 * a saved Monatsplanung sheet with the Ausgleich on its rows and sees exactly
 * the shifts it saw before the Ausgleich was shown there. Round trip through
 * the real writer: `buildPdfRows` → `storageRowsOf` → `rows_json` → the reader.
 * Invented driver and vehicles; times are Europe/Berlin (vitest.config.ts).
 */

type Group = Parameters<typeof buildPdfRows>[0];
type Shift = Group['shifts'][number];

const at = (date: string, time: string) => new Date(`${date}T${time}`).getTime();

function shift(id: string, date: string, start: string, end: string, vehicle = 'FZ-1', endDate = date): Shift {
  const startMs = at(date, start);
  const endMs = at(endDate, end);
  const minutes = Math.round((endMs - startMs) / 60_000);
  return {
    block_id: id, driver_id: 'drv-test', driver_name: 'Testfahrer Zwei', vehicle, service_date: date,
    block_start_ms: startMs, block_end_ms: endMs, duration_minutes: minutes, paid_end_ms: endMs,
    paid_duration_minutes: minutes, minimum_applied: false, minimum_added_minutes: 0, trip_count: 2,
    assignment_source: 'planner', night_23_00: 0, night_00_04: 0, night_04_06: 0, nachtarbeit_minutes: 0,
    nacht0bis4_minutes: 0, dienstzeit_exception: false, tageslimit_exception: false, monatslimit_exception: false,
    manual_exception: false, exception_reason: '',
  };
}

function group(shifts: Shift[], ausgleichHours?: number): Group {
  return {
    driver_id: 'drv-test', driver_name: 'Testfahrer Zwei', personalnummer: null, shifts, trips: shifts.length * 2,
    total_minutes: shifts.reduce((s, x) => s + x.paid_duration_minutes, 0),
    work_days: new Set(shifts.map(s => s.service_date)).size,
    night_23_00: 0, night_00_04: 0, night_04_06: 0, night_total: 0, nachtarbeit_minutes: 0, nacht0bis4_minutes: 0,
    sunday_minutes: 0, holiday_minutes: 0, manual_exceptions: 0, dienstzeit_exceptions: 0, tageslimit_exceptions: 0,
    monatslimit_exceptions: 0, hourly_rate: 14, target_salary: null, min_salary: null, max_salary: null, expected_brutto: null,
    premium_buckets: { night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 },
    ...(ausgleichHours != null ? { ausgleich_hours: ausgleichHours, ausgleich_amount: ausgleichHours * 14 } : {}),
  };
}

// Mornings, an evening, a Sunday, a night shift and a vehicle switch, so both sides are used.
const NOVEMBER: Shift[] = [
  shift('b1', '2026-11-03', '08:00', '12:00'),
  shift('b2', '2026-11-05', '22:00', '03:30', 'FZ-2', '2026-11-06'),
  shift('b3', '2026-11-08', '06:00', '10:00'),
  shift('b4', '2026-11-10', '07:00', '08:00', 'FZ-1'),
  shift('b5', '2026-11-10', '08:20', '11:00', 'FZ-2'),
  shift('b6', '2026-11-17', '15:00', '19:00'),
  shift('b7', '2026-11-19', '04:30', '09:00'),
  shift('b8', '2026-11-24', '00:30', '05:30'),
];

function savedShifts(ausgleichHours?: number) {
  const { rows, ausgleich } = buildPdfRows(group(NOVEMBER, ausgleichHours), 11, 2026, null, 30);
  const rowsJson = storageRowsOf(rows, ausgleich, 11, 2026);
  const record = { id: 'sn-test', driver_id: 'drv-test', month: 11, year: 2026, rows_json: rowsJson };
  return { conversion: shiftsFromSavedStundennachweise([record]), ausgleich, rowsJson };
}

describe('the Fahrtenanalyse reads a padded Monatsplanung sheet as the ride-based one', () => {
  it('yields exactly the shifts of the same sheet without the Ausgleich', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const plain = savedShifts();
    const padded = savedShifts(6);

    const sides = new Set(padded.ausgleich!.days.filter(d => d.ausgleichMin > 0).map(d => d.side));
    expect(padded.ausgleich!.placedMin).toBeGreaterThan(0);
    expect(sides.size).toBeGreaterThan(0);
    // The sheet itself did move: at least one stored row differs from the plain one.
    expect(padded.rowsJson).not.toEqual(plain.rowsJson);

    expect(padded.conversion).toEqual(plain.conversion);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
