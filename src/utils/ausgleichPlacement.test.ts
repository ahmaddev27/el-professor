import { describe, expect, it } from 'vitest';
import {
  applyAusgleichToRows,
  ausgleichRuleFor,
  guardAusgleichPlacement,
  placeAusgleich,
  placeAusgleichChecked,
  verifyAusgleichPlacement,
  type AusgleichDayInput,
  type AusgleichPlacementOptions,
  type AusgleichPlacementResult,
  type AusgleichSide,
  type AusgleichShiftInput,
} from './ausgleichPlacement';

/**
 * Ausgleich placement (brief of 06.12.2026, Part 1). Goldens for each rule,
 * a property test over random months, and mutation controls: a result forged
 * to break one rule at a time must be refused by the read-back the screen
 * relies on. Vehicles and dates are invented; times are Europe/Berlin
 * (vitest.config.ts pins TZ).
 */

const MIN = 60_000;
const at = (s: string): number => new Date(s.replace(' ', 'T') + ':00').getTime();
const clock = (ms: number | null): string => {
  if (ms === null) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

type ShiftSpec = [start: string, end: string, vehicle?: string];

/** A day row; a bare `HH:MM` is on `date`, a full `YYYY-MM-DD HH:MM` anywhere. */
function dayOf(date: string, shifts: ShiftSpec[], paidMinutes?: number): AusgleichDayInput {
  const [y, m, d] = date.split('-').map(Number);
  const dayStartMs = new Date(y, m - 1, d).getTime();
  const dayEndMs = new Date(y, m - 1, d + 1).getTime();
  const full = (s: string) => (s.includes(' ') ? s : `${date} ${s}`);
  const list: AusgleichShiftInput[] = shifts.map(([a, b, v]) => ({ startMs: at(full(a)), endMs: at(full(b)), vehicle: v ?? 'FZ-1' }));
  const paid = paidMinutes ?? list.reduce((s, x) => s + (Math.min(x.endMs, dayEndMs) - Math.max(x.startMs, dayStartMs)) / MIN, 0);
  return { dateKey: date, dayStartMs, dayEndMs, shifts: list, paidMinutes: paid };
}

const BUFFER_30: AusgleichPlacementOptions = { switchBufferMinutes: 30 };

function placeAndCheck(days: AusgleichDayInput[], minutes: number, options: AusgleichPlacementOptions = BUFFER_30) {
  const result = placeAusgleich(days, minutes, options);
  expect(verifyAusgleichPlacement(days, minutes, options, result)).toEqual([]);
  return result;
}

describe('placeAusgleich: the owner\'s example and the distribution', () => {
  it('a first ride at 08:00 shows 07:30 for 30 minutes', () => {
    const r = placeAndCheck([dayOf('2026-03-02', [['08:00', '12:00']])], 30);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 30, side: 'before' });
    expect(clock(r.days[0].firstStartMs)).toBe('07:30');
    expect(clock(r.days[0].lastEndMs)).toBe('12:00');
    expect(r).toMatchObject({ requestedMin: 30, placedMin: 30, remainderMin: 0, daysUsed: 1, workedDays: 1 });
  });

  it('spreads quarters over the worked days only, the earlier date first, the rest below a quarter left over', () => {
    const days = [
      dayOf('2026-03-02', [['08:00', '12:00']]),
      dayOf('2026-03-03', [['08:00', '12:00']]),
      dayOf('2026-03-04', []),
      dayOf('2026-03-05', [['08:00', '12:00']]),
      dayOf('2026-03-06', [['08:00', '12:00']]),
    ];
    const r = placeAndCheck(days, 100);
    expect(r.days.map(d => d.ausgleichMin)).toEqual([30, 30, 0, 15, 15]);
    expect(r).toMatchObject({ requestedMin: 100, placedMin: 90, remainderMin: 10, daysUsed: 4, workedDays: 4 });
    expect(r.days[2]).toMatchObject({ side: null, firstStartMs: null, lastEndMs: null });
  });

  it('days differ by at most one quarter unless a day is full', () => {
    const days = [
      dayOf('2026-03-02', [['08:00', '13:30']]), // 330 minutes: room for two quarters
      dayOf('2026-03-03', [['08:00', '12:00']]),
      dayOf('2026-03-04', [['08:00', '12:00']]),
    ];
    const r = placeAndCheck(days, 200);
    expect(r.days.map(d => d.ausgleichMin)).toEqual([30, 90, 75]);
    expect(r.remainderMin).toBe(5);
  });

  it('places nothing below a quarter, nothing for zero, a negative or a broken figure, and nothing without a worked day', () => {
    const one = [dayOf('2026-03-02', [['08:00', '12:00']])];
    expect(placeAndCheck(one, 10)).toMatchObject({ placedMin: 0, remainderMin: 10, daysUsed: 0 });
    for (const bad of [0, -30, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(placeAndCheck(one, bad)).toMatchObject({ requestedMin: 0, placedMin: 0, remainderMin: 0 });
    }
    const idle = [dayOf('2026-03-02', []), dayOf('2026-03-03', [])];
    expect(placeAndCheck(idle, 120)).toMatchObject({ placedMin: 0, remainderMin: 120, workedDays: 0 });
  });
});

describe('placeAusgleich: before, and the fall back to after (rule 3)', () => {
  it('crossing midnight into the previous day sends the day\'s share after the last ride', () => {
    const days = [dayOf('2026-03-02', [['00:15', '04:00']])];
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 15, 'before')).toBeNull();
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'before')).toBe('midnight');
    expect(clock(placeAndCheck(days, 15).days[0].firstStartMs)).toBe('00:00');
    const r = placeAndCheck(days, 30);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 30, side: 'after' });
    expect(clock(r.days[0].firstStartMs)).toBe('00:15');
    expect(clock(r.days[0].lastEndMs)).toBe('04:30');
  });

  it('an overlap with another ride of the driver sends it after', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:25'), vehicle: 'FZ-2' }] };
    expect(ausgleichRuleFor(days, options, 0, 15, 'before')).toBe('joins_stretch');
    expect(ausgleichRuleFor(days, options, 0, 45, 'before')).toBe('overlap');
    const r = placeAndCheck(days, 45, options);
    expect(r.days[0]).toMatchObject({ side: 'after', ausgleichMin: 45 });
    expect(clock(r.days[0].lastEndMs)).toBe('10:45');
  });

  it('the vehicle-switch buffer to a ride on another or an unknown vehicle sends it after; the same vehicle does not', () => {
    const days = [dayOf('2026-03-01', [['01:00', '04:00', 'FZ-1']])];
    const previous = (vehicle: string): AusgleichPlacementOptions => ({
      switchBufferMinutes: 45,
      otherShifts: [{ startMs: at('2026-02-28 19:00'), endMs: at('2026-02-28 23:30'), vehicle }],
    });
    expect(ausgleichRuleFor(days, previous('FZ-2'), 0, 45, 'before')).toBeNull();
    expect(ausgleichRuleFor(days, previous('FZ-2'), 0, 60, 'before')).toBe('buffer');
    const other = placeAndCheck(days, 60, previous('FZ-2'));
    expect(other.days[0].side).toBe('after');
    expect(clock(other.days[0].lastEndMs)).toBe('05:00');

    const unknown = placeAndCheck(days, 60, previous(''));
    expect(unknown.days[0].side).toBe('after');

    const same = placeAndCheck([dayOf('2026-03-01', [['01:00', '04:00', 'FZ-2']])], 60, previous('FZ-2'));
    expect(same.days[0].side).toBe('before');
    expect(clock(same.days[0].firstStartMs)).toBe('00:00');
  });

  it('padding never fills a gap inside a stretch', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:35'), vehicle: 'FZ-1' }] };
    expect(ausgleichRuleFor(days, options, 0, 15, 'before')).toBe('inside_stretch');
    expect(placeAndCheck(days, 15, options).days[0].side).toBe('after');
  });

  it('a vehicle switch later in the day does not stop padding before the first ride', () => {
    const days = [dayOf('2026-03-03', [['08:00', '08:10', 'FZ-1'], ['08:20', '12:00', 'FZ-2']])];
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'before')).toBeNull();
    expect(clock(placeAndCheck(days, 30).days[0].firstStartMs)).toBe('07:30');
  });

  it('padding never joins two stretches into one', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:20'), vehicle: 'FZ-1' }] };
    expect(ausgleichRuleFor(days, options, 0, 15, 'before')).toBe('joins_stretch');
    expect(placeAndCheck(days, 15, options).days[0].side).toBe('after');
  });

  it('padding after the last ride ends max(buffer, 30) minutes before midnight', () => {
    const days = [dayOf('2026-03-04', [['20:00', '23:00']])];
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'after')).toBeNull();
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 45, 'after')).toBe('day_end');
    expect(ausgleichRuleFor(days, { switchBufferMinutes: 60 }, 0, 30, 'after')).toBe('day_end');
    expect(ausgleichRuleFor(days, { switchBufferMinutes: 0 }, 0, 30, 'after')).toBeNull();
  });

  it('measures a DST day by its instants (29.03.2026, a 23-hour day)', () => {
    const r = placeAndCheck([dayOf('2026-03-29', [['08:00', '12:00']])], 30);
    expect(clock(r.days[0].firstStartMs)).toBe('07:30');
  });
});

describe('placeAusgleich: the caps (rule 4)', () => {
  it('a day never exceeds 600 paid minutes', () => {
    const days = [dayOf('2026-03-02', [['06:00', '11:00'], ['11:30', '16:10']])];
    expect(days[0].paidMinutes).toBe(580);
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 15, 'before')).toBeNull();
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'before')).toBe('day_cap');
    expect(placeAndCheck(days, 60)).toMatchObject({ placedMin: 15, remainderMin: 45 });
  });

  it('a stretch never exceeds 360 minutes through padding', () => {
    const days = [dayOf('2026-03-02', [['08:00', '13:45']])];
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'before')).toBe('stretch_cap');
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'after')).toBe('stretch_cap');
    const r = placeAndCheck(days, 60);
    expect(r).toMatchObject({ placedMin: 15, remainderMin: 45 });
    expect(clock(r.days[0].firstStartMs)).toBe('07:45');
  });

  it('a night shift is one stretch across midnight, padded at its start only', () => {
    const days = [
      dayOf('2026-03-05', [['22:00', '2026-03-06 00:00']]),
      dayOf('2026-03-06', [['00:00', '03:45']]),
    ];
    expect(days.map(d => d.paidMinutes)).toEqual([120, 225]);
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 15, 'before')).toBeNull();
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 30, 'before')).toBe('stretch_cap');
    expect(ausgleichRuleFor(days, BUFFER_30, 0, 15, 'after')).toBe('day_end');
    expect(ausgleichRuleFor(days, BUFFER_30, 1, 15, 'before')).toBe('midnight');
    expect(ausgleichRuleFor(days, BUFFER_30, 1, 15, 'after')).toBe('stretch_from_previous_day');
    const r = placeAndCheck(days, 60);
    expect(r.days.map(d => d.ausgleichMin)).toEqual([15, 0]);
    expect(clock(r.days[0].firstStartMs)).toBe('21:45');
    expect(r.remainderMin).toBe(45);
  });

  it('a break of 30 minutes already there separates two stretches; 25 minutes does not, and none is invented', () => {
    const withBreak = [dayOf('2026-03-02', [['06:00', '11:00'], ['11:30', '15:00']])];
    expect(ausgleichRuleFor(withBreak, BUFFER_30, 0, 60, 'before')).toBeNull();
    expect(ausgleichRuleFor(withBreak, BUFFER_30, 0, 75, 'before')).toBe('stretch_cap');
    const r = placeAndCheck(withBreak, 90);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 90, side: 'after' });
    expect(clock(r.days[0].lastEndMs)).toBe('16:30');

    const noBreak = [dayOf('2026-03-02', [['06:00', '11:00'], ['11:25', '15:00']])];
    expect(placeAndCheck(noBreak, 90)).toMatchObject({ placedMin: 0, remainderMin: 90 });
  });
});

describe('applyAusgleichToRows: Lohnart 1000 only (rule 5)', () => {
  const row = (over: Partial<Record<string, string>> = {}) => ({
    von1: '06:00', bis1: '10:00', von2: '', bis2: '', von3: '', bis3: '',
    grundlohn: '04:00', nachtarbeit: '', nachtarbeit04: '', sonntag: '04:00', feiertag: '', weihnachten: '',
    ...over,
  });

  it('a shift at 06:00 padded back to 05:00 leaves every premium column as it was', () => {
    const days = [dayOf('2026-03-01', [['06:00', '10:00']])]; // a Sunday
    const placement = placeAndCheck(days, 60);
    const input = [row()];
    const [out] = applyAusgleichToRows(input, placement);
    expect(out).toEqual({ ...row(), von1: '05:00', grundlohn: '05:00' });
    expect(input[0]).toEqual(row());
  });

  it('after the last ride, only the last filled bis moves', () => {
    const days = [dayOf('2026-03-02', [['00:15', '02:00'], ['03:00', '04:00']])];
    const placement = placeAndCheck(days, 30);
    expect(placement.days[0].side).toBe('after');
    const [out] = applyAusgleichToRows([row({ von1: '00:15', bis1: '02:00', von2: '03:00', bis2: '04:00', grundlohn: '02:45', nachtarbeit: '02:45', nachtarbeit04: '02:45', sonntag: '' })], placement);
    expect(out).toMatchObject({ von1: '00:15', bis1: '02:00', von2: '03:00', bis2: '04:30', grundlohn: '03:15', nachtarbeit: '02:45', nachtarbeit04: '02:45' });
  });

  it('changes nothing without a placement or with one of another length', () => {
    const input = [row(), row()];
    expect(applyAusgleichToRows(input, null)).toEqual(input);
    const one = placeAndCheck([dayOf('2026-03-02', [['08:00', '12:00']])], 30);
    expect(applyAusgleichToRows(input, one)).toEqual(input);
  });
});

// ── Property test ───────────────────────────────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random month of rides, split at local midnight into day rows like the screen. */
function randomMonth(rand: () => number): AusgleichDayInput[] {
  const vehicles = ['FZ-1', 'FZ-2', ''];
  const rides: AusgleichShiftInput[] = [];
  let cursor = new Date(2026, 9, 1, 0, 0).getTime(); // October: the autumn DST night inside
  const monthEnd = new Date(2026, 10, 1).getTime();
  while (cursor < monthEnd) {
    cursor += Math.floor(rand() * 20 * 60) * MIN; // a gap of up to 20 hours
    const length = (15 + Math.floor(rand() * 420)) * MIN;
    if (cursor + length > monthEnd) break;
    rides.push({ startMs: cursor, endMs: cursor + length, vehicle: vehicles[Math.floor(rand() * vehicles.length)] });
    cursor += length;
  }
  const days: AusgleichDayInput[] = [];
  for (let d = 1; d <= 31; d++) {
    const start = new Date(2026, 9, d).getTime();
    const end = new Date(2026, 9, d + 1).getTime();
    const shifts = rides
      .filter(r => r.startMs < end && r.endMs > start)
      .map(r => ({ startMs: Math.max(r.startMs, start), endMs: Math.min(r.endMs, end), vehicle: r.vehicle }));
    const paid = shifts.reduce((s, x) => s + (x.endMs - x.startMs) / MIN, 0);
    days.push({ dateKey: `2026-10-${String(d).padStart(2, '0')}`, dayStartMs: start, dayEndMs: end, shifts, paidMinutes: paid });
  }
  return days;
}

describe('placeAusgleich: every random month passes the read-back', () => {
  it('120 seeded months', () => {
    for (let seed = 1; seed <= 120; seed++) {
      const rand = mulberry32(seed);
      const days = randomMonth(rand);
      const options = { switchBufferMinutes: [0, 15, 30, 45, 60][Math.floor(rand() * 5)] };
      const minutes = Math.floor(rand() * 4000);
      const r = placeAusgleich(days, minutes, options);
      const problems = verifyAusgleichPlacement(days, minutes, options, r);
      expect(problems, `seed ${seed}`).toEqual([]);
      r.days.forEach((d, i) => {
        if (d.ausgleichMin > 0) expect(days[i].paidMinutes + d.ausgleichMin, `seed ${seed} ${d.dateKey}`).toBeLessThanOrEqual(600);
      });
    }
  });
});

// ── Mutation controls ───────────────────────────────────────────────────────

/** The result with day `i` replaced, its shown times and the totals kept consistent. */
function forge(
  days: AusgleichDayInput[],
  base: AusgleichPlacementResult,
  i: number,
  minutes: number,
  side: AusgleichSide | null,
): AusgleichPlacementResult {
  const shifts = days[i].shifts;
  const first = shifts.length ? Math.min(...shifts.map(s => s.startMs)) : null;
  const last = shifts.length ? Math.max(...shifts.map(s => s.endMs)) : null;
  const next = base.days.map((d, j) => (j !== i ? d : {
    ...d,
    ausgleichMin: minutes,
    side,
    firstStartMs: first === null ? null : first - (side === 'before' ? minutes * MIN : 0),
    lastEndMs: last === null ? null : last + (side === 'after' ? minutes * MIN : 0),
  }));
  const placed = next.reduce((s, d) => s + d.ausgleichMin, 0);
  return { ...base, days: next, placedMin: placed, remainderMin: base.requestedMin - placed, daysUsed: next.filter(d => d.ausgleichMin > 0).length };
}

function refused(days: AusgleichDayInput[], minutes: number, options: AusgleichPlacementOptions, forged: AusgleichPlacementResult, fragment: string) {
  const problems = verifyAusgleichPlacement(days, minutes, options, forged);
  expect(problems.some(p => p.includes(fragment)), problems.join(' | ') || 'no problem found').toBe(true);
}

describe('mutation controls: the read-back refuses each broken rule', () => {
  it('the day cap', () => {
    const days = [dayOf('2026-03-02', [['06:00', '11:00'], ['11:30', '16:10']])];
    refused(days, 30, BUFFER_30, forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 30, 'before'), 'breaks day_cap');
  });

  it('crossing midnight', () => {
    const days = [dayOf('2026-03-02', [['00:15', '04:00']])];
    refused(days, 30, BUFFER_30, forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 30, 'before'), 'breaks midnight');
  });

  it('padding after into the last half hour before midnight', () => {
    const days = [dayOf('2026-03-04', [['20:00', '23:00']])];
    refused(days, 45, BUFFER_30, forge(days, placeAusgleich(days, 45, BUFFER_30), 0, 45, 'after'), 'breaks day_end');
  });

  it('an overlap', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:25'), vehicle: 'FZ-2' }] };
    refused(days, 45, options, forge(days, placeAusgleich(days, 45, options), 0, 45, 'before'), 'breaks overlap');
  });

  it('the switch buffer', () => {
    const days = [dayOf('2026-03-01', [['01:00', '04:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 45, otherShifts: [{ startMs: at('2026-02-28 19:00'), endMs: at('2026-02-28 23:30'), vehicle: 'FZ-2' }] };
    refused(days, 60, options, forge(days, placeAusgleich(days, 60, options), 0, 60, 'before'), 'breaks buffer');
  });

  it('the 360-minute stretch', () => {
    const days = [dayOf('2026-03-02', [['08:00', '13:45']])];
    refused(days, 30, BUFFER_30, forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 30, 'before'), 'breaks stretch_cap');
  });

  it('padding the end of a night shift on its second day', () => {
    const days = [dayOf('2026-03-05', [['22:00', '2026-03-06 00:00']]), dayOf('2026-03-06', [['00:00', '03:45']])];
    const base = forge(days, placeAusgleich(days, 15, BUFFER_30), 0, 0, null);
    refused(days, 15, BUFFER_30, forge(days, base, 1, 15, 'after'), 'breaks stretch_from_previous_day');
  });

  it('filling a gap inside a stretch', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:35'), vehicle: 'FZ-1' }] };
    refused(days, 15, options, forge(days, placeAusgleich(days, 15, options), 0, 15, 'before'), 'breaks inside_stretch');
  });

  it('joining two stretches', () => {
    const days = [dayOf('2026-03-03', [['08:00', '10:00', 'FZ-1']])];
    const options = { switchBufferMinutes: 0, otherShifts: [{ startMs: at('2026-03-03 07:00'), endMs: at('2026-03-03 07:20'), vehicle: 'FZ-1' }] };
    refused(days, 15, options, forge(days, placeAusgleich(days, 15, options), 0, 15, 'before'), 'breaks joins_stretch');
  });

  it('a day without a ride', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']]), dayOf('2026-03-03', [])];
    const base = forge(days, placeAusgleich(days, 15, BUFFER_30), 0, 0, null);
    refused(days, 15, BUFFER_30, forge(days, base, 1, 15, 'before'), 'placed on a day without a shift');
  });

  it('after although before fits', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    refused(days, 30, BUFFER_30, forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 30, 'after'), 'placed after although before fits');
  });

  it('a shown start that does not match', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    const r = placeAusgleich(days, 30, BUFFER_30);
    const forged = { ...r, days: [{ ...r.days[0], firstStartMs: (r.days[0].firstStartMs ?? 0) + MIN }] };
    refused(days, 30, BUFFER_30, forged, 'the shown start does not match');
  });

  it('minutes that are not whole quarters', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    refused(days, 30, BUFFER_30, forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 20, 'before'), 'not a whole number of quarters');
  });

  it('an uneven spread', () => {
    const days = ['02', '03', '05', '06'].map(d => dayOf(`2026-03-${d}`, [['08:00', '12:00']]));
    let forged = placeAusgleich(days, 90, BUFFER_30);
    forged = forge(days, forged, 0, 60, 'before');
    forged = forge(days, forged, 1, 0, null);
    refused(days, 90, BUFFER_30, forged, 'could take more');
  });

  it('a remainder while a day has room', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    refused(days, 60, BUFFER_30, forge(days, placeAusgleich(days, 60, BUFFER_30), 0, 30, 'before'), 'left over while');
  });

  it('totals that do not add up', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    const r = placeAusgleich(days, 30, BUFFER_30);
    refused(days, 30, BUFFER_30, { ...r, placedMin: 45 }, 'placedMin 45');
    refused(days, 30, BUFFER_30, { ...r, remainderMin: 15 }, 'placed + remainder');
    refused(days, 30, BUFFER_30, { ...r, requestedMin: 45, remainderMin: 15 }, 'requested 45');
  });

  it('two paddings in one stretch, which no single day can see (a duplicated row)', () => {
    const row = dayOf('2026-03-02', [['08:00', '10:00']]);
    const days = [row, { ...row, shifts: row.shifts.map(s => ({ ...s })) }];
    const placed = placeAusgleich(days, 30, BUFFER_30);
    expect(placed.days.map(d => d.ausgleichMin)).toEqual([15, 15]);
    const problems = verifyAusgleichPlacement(days, 30, BUFFER_30, placed);
    expect(problems.some(p => p.includes('the paddings overlap'))).toBe(true);
    expect(problems.some(p => p.includes('one stretch holds 2 paddings'))).toBe(true);
  });
});

describe('guardAusgleichPlacement: a refused placement places nothing', () => {
  it('passes a correct placement through unchanged', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']]), dayOf('2026-03-03', [['08:00', '12:00']])];
    const placement = placeAusgleich(days, 60, BUFFER_30);
    const { result, problems } = guardAusgleichPlacement(days, 60, BUFFER_30, placement);
    expect(problems).toEqual([]);
    expect(result).toBe(placement);
    expect(placeAusgleichChecked(days, 60, BUFFER_30).result).toEqual(placement);
  });

  it('turns a placement that breaks a rule into nothing placed, the whole figure left over', () => {
    const days = [
      dayOf('2026-03-02', [['06:00', '11:00'], ['11:30', '16:10']]),
      dayOf('2026-03-03', [['08:00', '12:00']]),
    ];
    const forged = forge(days, placeAusgleich(days, 30, BUFFER_30), 0, 30, 'before');
    const { result, problems } = guardAusgleichPlacement(days, 30, BUFFER_30, forged);
    expect(problems.length).toBeGreaterThan(0);
    expect(result.placedMin).toBe(0);
    expect(result.remainderMin).toBe(30);
    expect(result.requestedMin).toBe(30);
    expect(result.daysUsed).toBe(0);
    expect(result.days.every(d => d.ausgleichMin === 0 && d.side === null)).toBe(true);
    // The shown times stay the rides' own.
    expect(clock(result.days[0].firstStartMs!)).toBe('06:00');
    expect(clock(result.days[1].lastEndMs!)).toBe('12:00');
    expect(applyAusgleichToRows([ROW_A, ROW_B], result)).toEqual([ROW_A, ROW_B]);
  });
});

const ROW_A = { von1: '06:00', bis1: '11:00', von2: '11:30', bis2: '16:10', von3: '', bis3: '', grundlohn: '09:40' };
const ROW_B = { von1: '08:00', bis1: '12:00', von2: '', bis2: '', von3: '', bis3: '', grundlohn: '04:00' };

describe('placeAusgleich: the rounding rest and the refused quarters', () => {
  it('100 minutes with room: a rest of 10, nothing refused', () => {
    const r = placeAndCheck([dayOf('2026-03-02', [['08:00', '12:00']])], 100);
    expect(r).toMatchObject({ placedMin: 90, remainderMin: 10, roundingRestMin: 10, refusedMin: 0 });
  });

  it('whole quarters the rules refuse are refused, not a rest', () => {
    const r = placeAndCheck([dayOf('2026-03-02', [['08:00', '12:00']])], 1200);
    expect(r.roundingRestMin).toBe(0);
    expect(r.refusedMin).toBeGreaterThan(0);
    expect(r.refusedMin).toBe(r.remainderMin);
    expect(r.refusedMin % 15).toBe(0);
  });

  it('both at once', () => {
    const r = placeAndCheck([dayOf('2026-03-02', [['08:00', '12:00']])], 1210);
    expect(r.roundingRestMin).toBe(10);
    expect(r.refusedMin).toBeGreaterThan(0);
    expect(r.roundingRestMin + r.refusedMin).toBe(r.remainderMin);
  });

  it('the read-back refuses a result whose two parts do not add up', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    const r = placeAusgleich(days, 100, BUFFER_30);
    expect(verifyAusgleichPlacement(days, 100, BUFFER_30, { ...r, refusedMin: 15 }).length).toBeGreaterThan(0);
    expect(verifyAusgleichPlacement(days, 100, BUFFER_30, { ...r, roundingRestMin: 15, refusedMin: -5 }).length).toBeGreaterThan(0);
  });

  it('the fallback of the guard splits the whole request the same way', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00']])];
    const r = placeAusgleich(days, 100, BUFFER_30);
    const g = guardAusgleichPlacement(days, 100, BUFFER_30, { ...r, placedMin: 999 });
    expect(g.problems.length).toBeGreaterThan(0);
    expect(g.result).toMatchObject({ remainderMin: 100, roundingRestMin: 10, refusedMin: 90 });
  });
});

describe('placeAusgleich: the switch buffer on the outer side after the last ride', () => {
  it('a ride of another vehicle 40 minutes after the last ride (buffer 45) refuses the padding after it', () => {
    const days = [dayOf('2026-03-02', [['08:00', '12:00', 'FZ-1']])];
    const options: AusgleichPlacementOptions = {
      switchBufferMinutes: 45,
      otherShifts: [
        { startMs: at('2026-03-02 06:00'), endMs: at('2026-03-02 07:20'), vehicle: 'FZ-2' },
        { startMs: at('2026-03-02 12:40'), endMs: at('2026-03-02 13:00'), vehicle: 'FZ-2' },
      ],
    };
    expect(ausgleichRuleFor(days, options, 0, 15, 'after')).toBe('buffer');
    expect(ausgleichRuleFor(days, options, 0, 15, 'before')).not.toBeNull();
    const r = placeAndCheck(days, 15, options);
    expect(r.placedMin).toBe(0);
    expect(r.refusedMin).toBe(15);
  });
});

describe('placeAusgleich: the premium-window preference (rule d)', () => {
  const NIGHT: AusgleichPlacementOptions = { switchBufferMinutes: 30, nightWindow: { startHour: 23, endHour: 6 } };
  const SHIFTS: ShiftSpec[] = [['05:00', '08:00'], ['13:00', '16:00']];

  it('a weekday with a 05:00 before-edge and a 16:00 after-edge places after', () => {
    const r = placeAndCheck([dayOf('2026-03-02', SHIFTS)], 30, NIGHT);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 30, side: 'after' });
    expect(clock(r.days[0].firstStartMs)).toBe('05:00');
    expect(clock(r.days[0].lastEndMs)).toBe('16:30');
  });

  it('a Sunday places before, as today, and loses no minute', () => {
    const r = placeAndCheck([{ ...dayOf('2026-03-01', SHIFTS), premiumAllDay: true }], 30, NIGHT);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 30, side: 'before' });
    expect(r.remainderMin).toBe(0);
  });

  it('without a window or a premium day nothing changes: before first', () => {
    const r = placeAndCheck([dayOf('2026-03-02', SHIFTS)], 30);
    expect(r.days[0].side).toBe('before');
  });

  it('the hard rules win: an after-edge that breaks the buffer places before, inside the night', () => {
    const days = [dayOf('2026-03-02', SHIFTS)];
    const options: AusgleichPlacementOptions = {
      ...NIGHT,
      switchBufferMinutes: 45,
      otherShifts: [{ startMs: at('2026-03-02 16:40'), endMs: at('2026-03-02 17:30'), vehicle: 'FZ-2' }],
    };
    expect(ausgleichRuleFor(days, options, 0, 15, 'after')).toBe('buffer');
    const r = placeAndCheck(days, 15, options);
    expect(r.days[0]).toMatchObject({ ausgleichMin: 15, side: 'before' });
    expect(clock(r.days[0].firstStartMs)).toBe('04:45');
  });

  it('the read-back refuses a side that touches a premium window when the other does not', () => {
    const days = [dayOf('2026-03-02', SHIFTS)];
    const r = placeAusgleich(days, 30, NIGHT);
    const forged = forge(days, r, 0, 30, 'before');
    refused(days, 30, NIGHT, forged, 'keeps the pad out of a premium window');
  });

  it('a premium day with both sides in a window takes the same minutes as without the preference', () => {
    const days = [dayOf('2026-03-02', SHIFTS), { ...dayOf('2026-03-01', SHIFTS), premiumAllDay: true }];
    const withPref = placeAndCheck(days, 120, NIGHT);
    const without = placeAndCheck(days, 120);
    expect(withPref.placedMin).toBe(without.placedMin);
  });
});
