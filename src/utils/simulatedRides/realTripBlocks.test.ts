import { describe, expect, it } from 'vitest';
import { BLOCK_SEPARATOR_GAP_MINUTES } from '../shiftBlockEngine';
import { readRealTrips, type RealTripRow } from './realTrips';
import { importedDaysLine, realLeftOutLabels, realLeftOutLines, realStoredBlock, realTripBlocks } from './realTripBlocks';
import { wholeMinute } from './time';

/**
 * Real rides as the blocks of a simulated Stundennachweis (brief 27.12.2026, part 2). September 2026 is summer
 * time: a Berlin wall clock is UTC + 2. Every driver, plate and address here is invented.
 */
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha' }, { id: ID_B, name: 'Fahrer Beta' }];

/** `2026-09-05 04:41:45` Berlin as an ISO instant. */
const berlin = (wall: string): string => new Date(`${wall.replace(' ', 'T')}+02:00`).toISOString();

function row(id: string, from: string | null, to: string | null, over: Partial<RealTripRow> = {}): RealTripRow {
  return {
    id, import_id: 'import-invented', trip_date: (from ?? to ?? '2026-09-05').slice(0, 10),
    start_at: from === null ? null : berlin(from), end_at: to === null ? null : berlin(to),
    start_time: from?.slice(11, 16) ?? null, end_time: to?.slice(11, 16) ?? null,
    original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-RB 1',
    route_start: 'Testweg 1, 12345 Demostadt', route_end: 'Testweg 9, 12345 Demostadt',
    price_amount: '12.40', tip_amount: '0.00', cash_amount: '12.40', online_amount: '0.00', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: `invented:${id}`, is_simulated: false,
    ...over,
  };
}

const tripsOf = (rows: RealTripRow[]) => readRealTrips({
  year: 2026, month: 9, rows, drivers: DRIVERS, timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
}).trips;

const blocksOf = (rows: RealTripRow[]) => realTripBlocks(tripsOf(rows));
const clock = (ms: number): string => new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(ms));

describe('a real block runs from the first begin to the last end, seconds cut off', () => {
  it('one ride: 04:41:45 to 04:52:08 is 04:41 to 04:52 and 11 minutes', () => {
    const { blocks, leftOut } = blocksOf([row('r1', '2026-09-05 04:41:45', '2026-09-05 04:52:08')]);
    expect(leftOut).toEqual([]);
    expect(blocks).toHaveLength(1);
    expect([clock(blocks[0].startMs), clock(blocks[0].endMs), blocks[0].minutes]).toEqual(['04:41', '04:52', 11]);
    expect(blocks[0]).toMatchObject({ driverId: ID_A, operatingDays: ['2026-09-05'], plate: 'XX-RB 1', tripIds: ['r1'] });
  });

  it('the stored block has its span from the two cut instants, so the builder\'s cross-check agrees', () => {
    const [block] = blocksOf([row('r1', '2026-09-05 04:41:45', '2026-09-05 04:52:08')]).blocks;
    const stored = realStoredBlock(block, 'Fahrer Alpha');
    expect(stored.spanMinutes).toBe(Math.round((Date.parse(stored.endsAt) - Date.parse(stored.startsAt)) / 60_000));
    expect(stored).toMatchObject({ blockKey: 'real:r1', driverId: ID_A, driverName: 'Fahrer Alpha', carId: null, rideMinutes: 0 });
    expect(stored.startsAt).toBe(berlin('2026-09-05 04:41:00'));
  });

  it('a short gap stays in one block, exactly the Monatsplanung\'s 90 minutes included; nothing is added', () => {
    expect(BLOCK_SEPARATOR_GAP_MINUTES).toBe(90);
    const { blocks } = blocksOf([
      row('r1', '2026-09-05 08:00:10', '2026-09-05 08:20:50'),
      row('r2', '2026-09-05 08:40:00', '2026-09-05 09:00:00'),
      row('r3', '2026-09-05 10:30:59', '2026-09-05 10:45:30'),
    ]);
    expect(blocks).toHaveLength(1);
    expect([clock(blocks[0].startMs), clock(blocks[0].endMs), blocks[0].minutes]).toEqual(['08:00', '10:45', 165]);
    expect(blocks[0].tripIds).toEqual(['r1', 'r2', 'r3']);
  });

  it('a gap of 91 minutes starts a new block', () => {
    const { blocks } = blocksOf([
      row('r1', '2026-09-05 08:00:00', '2026-09-05 09:00:00'),
      row('r2', '2026-09-05 10:31:00', '2026-09-05 10:50:00'),
    ]);
    expect(blocks.map(b => [clock(b.startMs), clock(b.endMs), b.minutes])).toEqual([['08:00', '09:00', 60], ['10:31', '10:50', 19]]);
  });

  it('a ride inside a longer one ends nothing: the block ends at the latest end', () => {
    const { blocks } = blocksOf([
      row('r1', '2026-09-05 08:00:00', '2026-09-05 09:30:00'),
      row('r2', '2026-09-05 08:10:00', '2026-09-05 08:20:00'),
    ]);
    expect([clock(blocks[0].startMs), clock(blocks[0].endMs)]).toEqual(['08:00', '09:30']);
  });

  it('a ride after midnight before 04:00 belongs to the evening before and joins its block', () => {
    const { blocks } = blocksOf([
      row('r1', '2026-09-05 23:30:00', '2026-09-05 23:50:00'),
      row('r2', '2026-09-06 01:10:30', '2026-09-06 01:30:59', { trip_date: '2026-09-06' }),
    ]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ operatingDays: ['2026-09-05'], minutes: 120, tripIds: ['r1', 'r2'] });
  });

  it('a duty over 04:00 keeps its gap: 30 minutes are one block that names both operating days (review 3)', () => {
    const { blocks } = blocksOf([
      row('n1', '2026-09-05 22:00:00', '2026-09-06 03:55:00'),
      row('n2', '2026-09-06 04:25:00', '2026-09-06 05:00:00', { trip_date: '2026-09-06' }),
    ]);
    expect(blocks).toHaveLength(1);
    expect([clock(blocks[0].startMs), clock(blocks[0].endMs), blocks[0].minutes]).toEqual(['22:00', '05:00', 420]);
    expect(blocks[0]).toMatchObject({ operatingDays: ['2026-09-05', '2026-09-06'], tripIds: ['n1', 'n2'] });
  });

  it('100 minutes over 04:00 are two blocks, each on its own operating day', () => {
    const { blocks } = blocksOf([
      row('n1', '2026-09-05 22:00:00', '2026-09-06 03:55:00'),
      row('n2', '2026-09-06 05:35:00', '2026-09-06 06:00:00', { trip_date: '2026-09-06' }),
    ]);
    expect(blocks.map(b => [clock(b.startMs), clock(b.endMs), b.operatingDays])).toEqual([
      ['22:00', '03:55', ['2026-09-05']], ['05:35', '06:00', ['2026-09-06']],
    ]);
  });

  it('two drivers and two days are four blocks, ordered by driver and begin', () => {
    const { blocks } = blocksOf([
      row('b2', '2026-09-06 09:00:00', '2026-09-06 09:20:00', { original_driver_id: ID_B, original_driver_name: 'Fahrer Beta' }),
      row('a2', '2026-09-06 09:00:00', '2026-09-06 09:20:00'),
      row('b1', '2026-09-05 09:00:00', '2026-09-05 09:20:00', { original_driver_id: ID_B, original_driver_name: 'Fahrer Beta' }),
      row('a1', '2026-09-05 09:00:00', '2026-09-05 09:20:00'),
    ]);
    expect(blocks.map(b => b.tripIds[0])).toEqual(['a1', 'a2', 'b1', 'b2']);
  });
});

describe('left out, each with its reason, and never a block', () => {
  it('a cancelled ride and a declined order', () => {
    const { blocks, leftOut } = blocksOf([
      row('c1', '2026-09-05 08:00:00', '2026-09-05 08:20:00', { is_canceled: true, trip_status: 'cancelled' }),
      row('c2', '2026-09-05 08:30:00', '2026-09-05 08:40:00', { trip_status: 'cancelled' }),
      row('d1', '2026-09-05 09:00:00', '2026-09-05 09:00:00', { trip_status: 'declined', declined_fee_cents: 0 }),
    ]);
    expect(blocks).toEqual([]);
    expect(leftOut.map(l => [l.tripId, l.reason]).sort()).toEqual([['c1', 'cancelled'], ['c2', 'cancelled'], ['d1', 'declined']]);
  });

  it('a ride whose driver is not known for certain', () => {
    const { blocks, leftOut } = blocksOf([
      row('u1', '2026-09-05 08:00:00', '2026-09-05 08:20:00', { original_driver_id: null, original_driver_name: 'Unbekannt Muster' }),
    ]);
    expect(blocks).toEqual([]);
    expect(leftOut).toEqual([{ tripId: 'u1', driverId: null, storedName: 'Unbekannt Muster', operatingDay: '2026-09-05', reason: 'unknown_driver' }]);
  });

  it('no begin, no end, an end before its begin, and a block of 0 minutes once the seconds are cut', () => {
    const { blocks, leftOut } = blocksOf([
      row('t1', null, '2026-09-05 08:20:00'),
      row('t2', '2026-09-05 09:00:00', null),
      row('t3', '2026-09-05 12:30:00', '2026-09-05 12:10:00'),
      row('t4', '2026-09-05 15:04:10', '2026-09-05 15:04:50'),
    ]);
    expect(blocks).toEqual([]);
    expect(leftOut.map(l => [l.tripId, l.reason]).sort()).toEqual([
      ['t1', 'no_usable_times'], ['t2', 'no_usable_times'], ['t3', 'no_usable_times'], ['t4', 'no_usable_times'],
    ]);
  });

  it('control: a ride under a minute inside a longer block is part of it', () => {
    const { blocks, leftOut } = blocksOf([
      row('t4', '2026-09-05 15:04:10', '2026-09-05 15:04:50'),
      row('t5', '2026-09-05 15:10:00', '2026-09-05 15:30:00'),
    ]);
    expect(leftOut).toEqual([]);
    expect(blocks.map(b => [clock(b.startMs), clock(b.endMs), b.tripIds])).toEqual([['15:04', '15:30', ['t4', 't5']]]);
  });

  it('cuts to the minute and not to a rounder value', () => {
    const ms = Date.parse(berlin('2026-09-05 04:41:59'));
    expect(wholeMinute(ms)).toBe(Date.parse(berlin('2026-09-05 04:41:00')));
  });
});

describe('the lines that name them', () => {
  it('one day, and three days in order', () => {
    expect(importedDaysLine(['2026-11-28'])).toBe('Zeiten vom 28.11.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft');
    expect(importedDaysLine(['2026-11-30', '2026-11-27', '2026-11-28', '2026-11-28']))
      .toBe('Zeiten vom 27.11.2026, 28.11.2026 und 30.11.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft');
  });

  it('three or more calendar days in a row are one range (review 2 of 27.12.2026)', () => {
    const tail = ' aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft';
    const month = Array.from({ length: 28 }, (_, i) => `2026-09-${String(i + 1).padStart(2, '0')}`);
    expect(importedDaysLine(['2026-09-16'])).toBe(`Zeiten vom 16.09.2026${tail}`);
    expect(importedDaysLine(['2026-09-17', '2026-09-16'])).toBe(`Zeiten vom 16.09.2026 und 17.09.2026${tail}`);
    expect(importedDaysLine(month)).toBe(`Zeiten vom 01.09.2026 bis 28.09.2026${tail}`);
    expect(importedDaysLine(['2026-09-08', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-05', '2026-09-07']))
      .toBe(`Zeiten vom 01.09.2026 bis 03.09.2026, 05.09.2026, 07.09.2026 und 08.09.2026${tail}`);
  });

  it('the next day is the next calendar day: over 25.10. (25 hours), 29.03. (23 hours) and a month\'s end', () => {
    const tail = ' aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft';
    expect(importedDaysLine(['2026-10-24', '2026-10-25', '2026-10-26'])).toBe(`Zeiten vom 24.10.2026 bis 26.10.2026${tail}`);
    expect(importedDaysLine(['2026-03-28', '2026-03-29', '2026-03-30'])).toBe(`Zeiten vom 28.03.2026 bis 30.03.2026${tail}`);
    expect(importedDaysLine(['2026-09-30', '2026-10-01', '2026-10-02'])).toBe(`Zeiten vom 30.09.2026 bis 02.10.2026${tail}`);
  });

  it('the left-out lines name their days the same way', () => {
    const { leftOut } = blocksOf(['01', '02', '03', '05'].map(d => row(`c${d}`, `2026-09-${d} 08:00:00`, `2026-09-${d} 08:20:00`, { trip_status: 'cancelled' })));
    expect(realLeftOutLines(leftOut, () => 'Fahrer Alpha')).toEqual([
      'Nicht enthalten: echte Fahrten von Fahrer Alpha – 4 storniert (01.09.2026 bis 03.09.2026, 05.09.2026).',
    ]);
  });

  it('one line per driver, every reason with its count and days; a driver not known for certain by the stored name', () => {
    const { leftOut } = blocksOf([
      row('c1', '2026-09-05 08:00:00', '2026-09-05 08:20:00', { is_canceled: true, trip_status: 'cancelled' }),
      row('t1', null, '2026-09-06 08:20:00'),
      row('c2', '2026-09-07 08:00:00', '2026-09-07 08:20:00', { trip_status: 'cancelled' }),
      row('u1', '2026-09-05 08:00:00', '2026-09-05 08:20:00', { original_driver_id: null, original_driver_name: 'Unbekannt Muster' }),
    ]);
    const nameOf = (id: string) => DRIVERS.find(d => d.id === id)?.name ?? null;
    expect(realLeftOutLines(leftOut, nameOf)).toEqual([
      'Nicht enthalten: echte Fahrten von „Unbekannt Muster“ – 1 ohne sicher bekannten Fahrer (05.09.2026).',
      'Nicht enthalten: echte Fahrten von Fahrer Alpha – 2 storniert (05.09.2026, 07.09.2026), 1 ohne verwendbare Zeiten (06.09.2026).',
    ]);
    expect(realLeftOutLabels(leftOut, nameOf)).toEqual(['„Unbekannt Muster“', 'Fahrer Alpha']);
  });
});
