import { describe, expect, it, vi } from 'vitest';

// The screen module reads nothing at import; the client is only named.
vi.mock('../lib/supabase', () => ({ supabase: {} }));

import { buildPdfRows, calcExpectedBrutto, storageRowsOf } from './MonatsplanungStundennachweisPreview';

/**
 * The Ausgleich on the Stundennachweis rows of a Monatsplanung run (brief of
 * 06.12.2026, Part 1, defaults 5, 6 and 8), through the row builder the PDF,
 * the save and the preview all call. Invented driver, vehicles and month;
 * times are Europe/Berlin (vitest.config.ts pins TZ).
 */

type Group = Parameters<typeof buildPdfRows>[0];
type Shift = Group['shifts'][number];

const MIN = 60_000;
const at = (date: string, time: string) => new Date(`${date}T${time}`).getTime();

function shift(id: string, date: string, start: string, end: string, vehicle = 'FZ-1', endDate = date): Shift {
  const startMs = at(date, start);
  const endMs = at(endDate, end);
  const minutes = Math.round((endMs - startMs) / MIN);
  return {
    block_id: id,
    driver_id: 'drv-test',
    driver_name: 'Testfahrer Eins',
    vehicle,
    service_date: date,
    block_start_ms: startMs,
    block_end_ms: endMs,
    duration_minutes: minutes,
    paid_end_ms: endMs,
    paid_duration_minutes: minutes,
    minimum_applied: false,
    minimum_added_minutes: 0,
    trip_count: 3,
    assignment_source: 'planner',
    night_23_00: 0,
    night_00_04: 0,
    night_04_06: 0,
    nachtarbeit_minutes: 0,
    nacht0bis4_minutes: 0,
    dienstzeit_exception: false,
    tageslimit_exception: false,
    monatslimit_exception: false,
    manual_exception: false,
    exception_reason: '',
  };
}

function group(shifts: Shift[], ausgleichHours?: number): Group {
  return {
    driver_id: 'drv-test',
    driver_name: 'Testfahrer Eins',
    personalnummer: null,
    shifts,
    trips: shifts.length * 3,
    total_minutes: shifts.reduce((s, x) => s + x.paid_duration_minutes, 0),
    work_days: new Set(shifts.map(s => s.service_date)).size,
    night_23_00: 0,
    night_00_04: 0,
    night_04_06: 0,
    night_total: 0,
    nachtarbeit_minutes: 0,
    nacht0bis4_minutes: 0,
    sunday_minutes: 0,
    holiday_minutes: 0,
    manual_exceptions: 0,
    dienstzeit_exceptions: 0,
    tageslimit_exceptions: 0,
    monatslimit_exceptions: 0,
    premium_buckets: { night25Sec: 0, night40Sec: 0, sundaySec: 0, holidaySec: 0, holiday150Sec: 0 },
    hourly_rate: 14,
    target_salary: null,
    min_salary: null,
    max_salary: null,
    expected_brutto: null,
    ...(ausgleichHours != null ? { ausgleich_hours: ausgleichHours, ausgleich_amount: Math.round(ausgleichHours * 14 * 100) / 100 } : {}),
  };
}

const minsOf = (hhmm: string) => {
  const m = /^(\d+):(\d{2})/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};

const PREMIUM_COLUMNS = ['nachtarbeit', 'nachtarbeit04', 'sonntag', 'feiertag', 'weihnachten'] as const;

// A November with a Sunday morning, a night shift, a vehicle switch and a day
// of four rides that the sheet compresses to three.
const NOVEMBER: Shift[] = [
  shift('b1', '2026-11-03', '08:00', '12:00'),
  shift('b2', '2026-11-05', '22:00', '03:30', 'FZ-2', '2026-11-06'),
  shift('b3', '2026-11-08', '06:00', '10:00'),
  shift('b4', '2026-11-10', '07:00', '08:00', 'FZ-1'),
  shift('b5', '2026-11-10', '08:20', '11:00', 'FZ-2'),
  shift('b6', '2026-11-12', '08:00', '09:00'),
  shift('b7', '2026-11-12', '09:40', '10:40'),
  shift('b8', '2026-11-12', '11:20', '12:00'),
  shift('b9', '2026-11-12', '13:00', '14:00'),
  shift('b10', '2026-11-17', '15:00', '23:00'),
];

describe('buildPdfRows: the Ausgleich is Lohnart 1000 only (default 5)', () => {
  it('pads a Sunday 06:00 start back to 05:00 and moves no night or Sunday minute', () => {
    const sunday = [shift('s1', '2026-11-08', '06:00', '10:00')];
    const without = buildPdfRows(group(sunday), 11, 2026);
    const withIt = buildPdfRows(group(sunday, 1), 11, 2026);

    expect(without.ausgleich).toBeNull();
    expect(withIt.ausgleich).toMatchObject({ requestedMin: 60, placedMin: 60, remainderMin: 0, daysUsed: 1 });

    const before = without.rows[7];
    const after = withIt.rows[7];
    expect(before.von1).toBe('06:00');
    expect(after.von1).toBe('05:00');
    expect(after.bis1).toBe('10:00');
    expect(minsOf(after.grundlohn)).toBe(minsOf(before.grundlohn) + 60);
    for (const col of PREMIUM_COLUMNS) expect(after[col]).toBe(before[col]);
    // 1500 and 1501 are the night totals; 05:00-06:00 would have fallen in them.
    expect(withIt.totals.nachtarbeit).toBe(without.totals.nachtarbeit);
    expect(withIt.totals.nacht04).toBe(without.totals.nacht04);
    expect(withIt.totals.sonntag).toBe(without.totals.sonntag);
  });
});

describe('buildPdfRows: Brutto parity and totals (default 6)', () => {
  it('leaves the shifts and the Brutto alone; the total is rides plus placed', () => {
    const g = group(NOVEMBER, 2.5);
    const snapshot = structuredClone(g);
    const bruttoBefore = calcExpectedBrutto(g.shifts, g.hourly_rate, null);

    const withIt = buildPdfRows(g, 11, 2026);
    const without = buildPdfRows(group(NOVEMBER), 11, 2026);

    expect(g).toEqual(snapshot);
    expect(calcExpectedBrutto(g.shifts, g.hourly_rate, null)).toBe(bruttoBefore);

    const placement = withIt.ausgleich!;
    expect(placement.requestedMin).toBe(150);
    expect(placement.placedMin + placement.remainderMin).toBe(150);
    expect(placement.placedMin).toBeGreaterThan(0);
    expect(withIt.totals.grundlohn).toBe(without.totals.grundlohn + placement.placedMin);
    expect(withIt.totals.nachtarbeit).toBe(without.totals.nachtarbeit);
    expect(withIt.totals.nacht04).toBe(without.totals.nacht04);
    expect(withIt.totals.sonntag).toBe(without.totals.sonntag);
    expect(withIt.totals.feiertag).toBe(without.totals.feiertag);
    expect(withIt.totals.weihnachten).toBe(without.totals.weihnachten);

    // Day by day: each row grows by exactly its placed minutes, nothing else moves.
    withIt.rows.forEach((row, i) => {
      const placed = placement.days[i].ausgleichMin;
      expect(minsOf(row.grundlohn)).toBe(minsOf(without.rows[i].grundlohn) + placed);
      for (const col of PREMIUM_COLUMNS) expect(row[col]).toBe(without.rows[i][col]);
      if (placed === 0) expect(row).toEqual(without.rows[i]);
    });
  });

  it('places nothing when no shift can take it, and keeps the whole figure as the rest', () => {
    const long = [shift('l1', '2026-11-04', '06:00', '15:00')];
    const withIt = buildPdfRows(group(long, 2), 11, 2026);
    const without = buildPdfRows(group(long), 11, 2026);
    expect(withIt.ausgleich).toMatchObject({ requestedMin: 120, placedMin: 0, remainderMin: 120, daysUsed: 0 });
    expect(withIt.rows).toEqual(without.rows);
    expect(withIt.totals).toEqual(without.totals);
  });

  it('builds the same rows as before when the driver has no Ausgleich', () => {
    const none = buildPdfRows(group(NOVEMBER), 11, 2026);
    const zero = buildPdfRows(group(NOVEMBER, 0), 11, 2026);
    expect(none.ausgleich).toBeNull();
    expect(zero.ausgleich).toBeNull();
    expect(zero.rows).toEqual(none.rows);
  });
});

describe('buildPdfRows: the 3-shift compression leaves the placed minutes alone (default 8)', () => {
  it('a day of four rides keeps three shown shifts and exactly its placed minutes', () => {
    const fourRides = NOVEMBER.filter(s => s.service_date === '2026-11-12');
    const withIt = buildPdfRows(group(fourRides, 0.5), 11, 2026);
    const without = buildPdfRows(group(fourRides), 11, 2026);
    const i = 11;
    const placed = withIt.ausgleich!.days[i].ausgleichMin;
    expect(placed).toBe(30);

    const before = without.rows[i];
    const after = withIt.rows[i];
    expect([after.von1, after.von2, after.von3].filter(Boolean)).toHaveLength(3);
    expect(after.von1).toBe('07:30');
    expect([after.bis1, after.von2, after.bis2, after.von3, after.bis3]).toEqual(
      [before.bis1, before.von2, before.bis2, before.von3, before.bis3],
    );
    expect(minsOf(after.grundlohn)).toBe(minsOf(before.grundlohn) + placed);
    for (const col of PREMIUM_COLUMNS) expect(after[col]).toBe(before[col]);
  });
});

describe('buildPdfRows: the run\'s vehicle-switch buffer, across the month boundary', () => {
  it('a ride of another vehicle on the last evening of the previous month bounds the padding', () => {
    // FZ-2 ends 23:30 on 31 October; FZ-1 starts 01:00 on 1 November: 90 min apart.
    const shifts = [
      shift('p1', '2026-10-31', '20:00', '23:30', 'FZ-2'),
      shift('p2', '2026-11-01', '01:00', '05:00', 'FZ-1'),
    ];
    const narrow = buildPdfRows(group(shifts, 1), 11, 2026, null, 30);
    expect(narrow.ausgleich!.days[0]).toMatchObject({ ausgleichMin: 60, side: 'before' });
    expect(narrow.rows[0].von1).toBe('00:00');

    // With a 60-minute buffer only 30 minutes fit before, so the hour goes after.
    const wide = buildPdfRows(group(shifts, 1), 11, 2026, null, 60);
    expect(wide.ausgleich!.days[0]).toMatchObject({ ausgleichMin: 60, side: 'after' });
    expect(wide.rows[0].von1).toBe('01:00');
    expect(wide.rows[0].bis1).toBe('06:00');
  });
});

describe('storageRowsOf: what rows_json keeps beside the minutes', () => {
  it('a padded day carries its minutes and side, an unpadded day 0 and null', () => {
    const g = group([shift('b1', '2026-03-02', '08:00', '12:00'), shift('b2', '2026-03-03', '08:00', '12:00')], 0.25);
    const { rows, ausgleich } = buildPdfRows(g, 3, 2026, null, 30);
    const stored = storageRowsOf(rows, ausgleich, 3, 2026);
    const padded = stored.filter(r => r.ausgleich_min > 0);
    expect(padded).toHaveLength(1);
    expect(padded[0]).toMatchObject({ ausgleich_min: 15, ausgleich_side: 'before' });
    const plain = stored.filter(r => r.ausgleich_min === 0);
    expect(plain.length).toBe(stored.length - 1);
    expect(plain.every(r => r.ausgleich_side === null)).toBe(true);
    expect(stored[1].date_key).toBe('2026-03-02');
    expect('date' in stored[0]).toBe(false);
  });

  it('without an Ausgleich every row is 0 and null', () => {
    const { rows, ausgleich } = buildPdfRows(group([shift('b1', '2026-03-02', '08:00', '12:00')]), 3, 2026, null, 30);
    const stored = storageRowsOf(rows, ausgleich, 3, 2026);
    expect(stored.every(r => r.ausgleich_min === 0 && r.ausgleich_side === null)).toBe(true);
  });
});

describe('the night window the placer avoids is the one the sheet pays (D2)', () => {
  // The two constants that bound 1500/1501 are read by the buckets and handed to
  // the placer; these figures are worked out by hand from 23:00 to 06:00 (the table's window; owner moved it 20:00->23:00 on 13.12.2026), so
  // moving either bound fails here rather than only in the placer's own tests.
  it('22:00 to 03:30 pays 1500 from 23:00 and 1501 to 03:30; 04:30 to 07:00 pays 1500 to 06:00', () => {
    const { rows } = buildPdfRows(group([
      shift('n1', '2026-11-05', '22:00', '03:30', 'FZ-1', '2026-11-06'),
      shift('n2', '2026-11-10', '04:30', '07:00'),
    ]), 11, 2026);
    expect([rows[4].nachtarbeit, rows[4].nachtarbeit04]).toEqual(['01:00', '']);
    expect([rows[5].nachtarbeit, rows[5].nachtarbeit04]).toEqual(['', '03:30']);
    expect([rows[9].nachtarbeit, rows[9].nachtarbeit04]).toEqual(['01:30', '']);
  });
});
