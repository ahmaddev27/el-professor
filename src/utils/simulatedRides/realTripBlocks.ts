import { BLOCK_SEPARATOR_GAP_MINUTES } from '../shiftBlockEngine';
import type { StoredPlanBlock } from '../monthlyPlanStundennachweis';
import { isRealDeclined, type RealTrip } from './realTrips';
import { wholeMinute } from './time';

/**
 * The real rides of the chosen days as the blocks of a driver's simulated Stundennachweis (brief 27.12.2026, part 2).
 *
 * A driver with a real ride on an operating day gets no simulated ride that day, so without this the day had no
 * hours at all. The rides themselves are the record: a block runs from the minute the first ride of the block begins
 * to the minute its last ride ends, and a gap longer than the real Monatsplanung's (`BLOCK_SEPARATOR_GAP_MINUTES`,
 * compared as `gap > 90` like `shiftBlockEngine`) starts a new block. Nothing is added: no minute before the first
 * ride, no break, no approach, no buffer. The rides are grouped per driver over all of them, not per operating day
 * (review 3 of 27.12.2026): a night driver works through 04:00, so a gap at 04:00 counts like a gap at any other hour,
 * and a block names the operating days of all its rides. The cut at the chosen days and at the month stays by
 * operating day; the read makes it, before the blocks are built.
 *
 * Seconds are cut off at both ends (brief 27.12.2026): 04:41:45 to 04:52:08 is 04:41 to 04:52, 11 minutes, so the
 * clock times the sheet prints, the hours of its row and the Summe say the same. The gap is measured on the same cut
 * minutes.
 *
 * Left out, each with its reason, and named where the withheld drivers are named: a declined order, a cancelled
 * ride, a ride whose driver is not known for certain (`driverId` null), and a ride without usable times (no begin,
 * no end, an end before its begin, or a block of 0 minutes once the seconds are cut). Such a ride never reaches the
 * builder, so it can never make the builder withhold a whole sheet.
 *
 * Pure: it reads the trips it is given and nothing else, and changes none of them.
 */

const MS_PER_MINUTE = 60_000;

export type RealLeftOutReason = 'declined' | 'cancelled' | 'unknown_driver' | 'no_usable_times';

export interface RealBlock {
  driverId: string;
  /** The operating days of its rides, ascending, each once. */
  operatingDays: string[];
  /** The first ride's begin, seconds cut off. */
  startMs: number;
  /** The latest end of the block's rides, seconds cut off. */
  endMs: number;
  /** From the two cut instants; never 0. */
  minutes: number;
  /** The first ride's plate. */
  plate: string | null;
  tripIds: string[];
}

export interface RealLeftOut {
  tripId: string;
  driverId: string | null;
  /** The stored name, unchanged; the caller names a known driver as the driver list does. */
  storedName: string;
  operatingDay: string;
  reason: RealLeftOutReason;
}

export interface RealTripBlocks {
  /** Ordered by driver, then by begin. */
  blocks: RealBlock[];
  /** In the order of the trips given. */
  leftOut: RealLeftOut[];
}

export const isRealCancelled = (t: RealTrip): boolean => t.canceled || t.status === 'cancelled';

function leftOutReason(t: RealTrip): RealLeftOutReason | null {
  if (isRealDeclined(t)) return 'declined';
  if (isRealCancelled(t)) return 'cancelled';
  if (t.driverId === null) return 'unknown_driver';
  if (t.startMs === null || t.endMs === null || !(t.endMs >= t.startMs)) return 'no_usable_times';
  return null;
}

interface TimedTrip {
  trip: RealTrip;
  driverId: string;
  startMs: number;
  endMs: number;
}

const leftOutOf = (t: RealTrip, reason: RealLeftOutReason): RealLeftOut => ({
  tripId: t.tripId, driverId: t.driverId, storedName: t.driverName, operatingDay: t.operatingDay, reason,
});

/** All rides of one driver, cut into blocks at every gap longer than the Monatsplanung's, 04:00 or not. */
function groupsOf(rides: readonly TimedTrip[]): TimedTrip[][] {
  const sorted = [...rides].sort((a, b) => a.startMs - b.startMs || a.trip.tripId.localeCompare(b.trip.tripId));
  const groups: TimedTrip[][] = [];
  let current: TimedTrip[] = [];
  let currentEnd = 0;
  for (const timed of sorted) {
    if (current.length > 0 && (timed.startMs - currentEnd) / MS_PER_MINUTE > BLOCK_SEPARATOR_GAP_MINUTES) {
      groups.push(current);
      current = [];
    }
    currentEnd = current.length === 0 ? timed.endMs : Math.max(currentEnd, timed.endMs);
    current.push(timed);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function blockOf(group: readonly TimedTrip[]): RealBlock {
  const startMs = group[0].startMs;
  const endMs = Math.max(...group.map(g => g.endMs));
  return {
    driverId: group[0].driverId,
    operatingDays: [...new Set(group.map(g => g.trip.operatingDay))].sort(),
    startMs,
    endMs,
    minutes: Math.round((endMs - startMs) / MS_PER_MINUTE),
    plate: group[0].trip.plate,
    tripIds: group.map(g => g.trip.tripId),
  };
}

export function realTripBlocks(trips: readonly RealTrip[]): RealTripBlocks {
  const leftOut: RealLeftOut[] = [];
  const byDriver = new Map<string, TimedTrip[]>();
  for (const trip of trips) {
    const reason = leftOutReason(trip);
    if (reason !== null) {
      leftOut.push(leftOutOf(trip, reason));
      continue;
    }
    const driverId = trip.driverId as string;
    const rides = byDriver.get(driverId) ?? [];
    rides.push({ trip, driverId, startMs: wholeMinute(trip.startMs as number), endMs: wholeMinute(trip.endMs as number) });
    byDriver.set(driverId, rides);
  }
  const blocks: RealBlock[] = [];
  for (const rides of byDriver.values()) {
    for (const group of groupsOf(rides)) {
      const block = blockOf(group);
      if (block.minutes > 0) blocks.push(block);
      else leftOut.push(...group.map(g => leftOutOf(g.trip, 'no_usable_times')));
    }
  }
  blocks.sort((a, b) => a.driverId.localeCompare(b.driverId) || a.startMs - b.startMs);
  return { blocks, leftOut };
}

/** The block as the monthly plan's builder reads one: the span from the two cut instants, so its cross-check agrees. */
export function realStoredBlock(block: RealBlock, driverName: string): StoredPlanBlock {
  return {
    blockKey: `real:${block.tripIds[0]}`,
    carId: null,
    carIdentifier: block.plate,
    startsAt: new Date(block.startMs).toISOString(),
    endsAt: new Date(block.endMs).toISOString(),
    spanMinutes: block.minutes,
    rideMinutes: 0,
    driverId: block.driverId,
    driverName,
  };
}

/** `DD.MM.YYYY` of a `YYYY-MM-DD` day. */
export const germanDay = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** The calendar day after `day`, by the calendar: 25.10. has 25 hours and 29.03. 23, and each is one day. */
function nextCalendarDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * The days in German, ascending, each once, and three or more calendar days in a row as one range (review 2 of
 * 27.12.2026, so a month of real days stays one line): `01.09.2026 bis 03.09.2026`, `05.09.2026`.
 */
function germanDaySegments(days: readonly string[]): string[] {
  const sorted = [...new Set(days)].sort();
  const segments: string[] = [];
  for (let first = 0; first < sorted.length;) {
    let last = first;
    while (last + 1 < sorted.length && sorted[last + 1] === nextCalendarDay(sorted[last])) last += 1;
    if (last - first >= 2) segments.push(`${germanDay(sorted[first])} bis ${germanDay(sorted[last])}`);
    else segments.push(...sorted.slice(first, last + 1).map(germanDay));
    first = last + 1;
  }
  return segments;
}

function germanList(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} und ${items[items.length - 1]}`;
}

/** The sheet's line: `Zeiten vom 28.11.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft`. */
export function importedDaysLine(days: readonly string[]): string {
  const named = germanList(germanDaySegments(days));
  return `Zeiten vom ${named} aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft`;
}

const REASON_WORD: Readonly<Record<RealLeftOutReason, string>> = {
  declined: 'abgelehnt',
  cancelled: 'storniert',
  unknown_driver: 'ohne sicher bekannten Fahrer',
  no_usable_times: 'ohne verwendbare Zeiten',
};
const REASON_ORDER: readonly RealLeftOutReason[] = ['cancelled', 'declined', 'no_usable_times', 'unknown_driver'];

type NameOf = (driverId: string) => string | null;

/** The words that stand for a driver whose stored name is empty, so an id is never printed as a name. */
export const WITHOUT_NAME = 'ohne Namen';

/** A known driver by the name the caller holds; one not known for certain by the stored name, in quotes. */
function labelOf(item: RealLeftOut, nameOf: NameOf): string {
  const known = item.driverId !== null ? nameOf(item.driverId) : null;
  return known ?? `„${item.storedName.trim() || WITHOUT_NAME}“`;
}

/** The drivers the left-out rides belong to, each once, in German order: the screen names them. */
export function realLeftOutLabels(leftOut: readonly RealLeftOut[], nameOf: NameOf): string[] {
  return [...new Set(leftOut.map(item => labelOf(item, nameOf)))].sort((a, b) => a.localeCompare(b, 'de'));
}

/**
 * One line per driver for the hours summary's `Nicht enthalten` list:
 * `Nicht enthalten: echte Fahrten von Erika Beispiel – 1 storniert (28.11.2026), 1 ohne verwendbare Zeiten (29.11.2026).`
 * A ride without a driver id is named by the stored name in quotes. One with an id is named by `nameOf`, and the
 * caller's `nameOf` gives a driver outside the run's list the stored name, without quotes.
 */
export function realLeftOutLines(leftOut: readonly RealLeftOut[], nameOf: NameOf): string[] {
  const byLabel = new Map<string, RealLeftOut[]>();
  for (const item of leftOut) {
    const label = labelOf(item, nameOf);
    const items = byLabel.get(label) ?? [];
    items.push(item);
    byLabel.set(label, items);
  }
  return [...byLabel.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'de'))
    .map(([label, items]) => {
      const parts = REASON_ORDER.flatMap(reason => {
        const of = items.filter(i => i.reason === reason);
        if (of.length === 0) return [];
        const days = germanDaySegments(of.map(i => i.operatingDay)).join(', ');
        return [`${of.length} ${REASON_WORD[reason]} (${days})`];
      });
      return `Nicht enthalten: echte Fahrten von ${label} – ${parts.join(', ')}.`;
    });
}
