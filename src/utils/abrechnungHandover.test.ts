import { describe, expect, it } from 'vitest';
import {
  allocateMonthlyHandover,
  hasWeeklyHandoverAmount,
  defaultHandoverCents,
  deriveHandover,
  indexWeeklyHandovers,
  monthlyGivenCents,
  sumGivenCents,
  weeklyGivenCents,
} from './abrechnungHandover';

describe('deriveHandover', () => {
  it('is given when exactly what is due was handed over', () => {
    const s = deriveHandover(5000, 5000);
    expect(s).toMatchObject({ status: 'given', remainingCents: 0, excessCents: 0, recorded: true });
  });

  it("is partial for the owner's example: 50 due, 30 handed over, 20 still with the driver", () => {
    const s = deriveHandover(5000, 3000);
    expect(s).toMatchObject({ status: 'partial', remainingCents: 2000, excessCents: 0, recorded: true });
  });

  it('is open with no record at all, and says nobody confirmed anything', () => {
    const s = deriveHandover(5000, null);
    expect(s).toMatchObject({ status: 'open', remainingCents: 5000, recorded: false, givenCents: 0 });
  });

  it('keeps a recorded 0 apart from no record: both open, only one recorded', () => {
    const zero = deriveHandover(5000, 0);
    const none = deriveHandover(5000, null);
    expect(zero.status).toBe('open');
    expect(none.status).toBe('open');
    expect(zero.recorded).toBe(true);
    expect(none.recorded).toBe(false);
  });

  it('is given with an excess when more than is due was handed over', () => {
    expect(deriveHandover(5000, 5250)).toMatchObject({ status: 'given', excessCents: 250, remainingCents: 0 });
  });

  it('counts a cent short as partial, not given (integer cents, no float tolerance)', () => {
    expect(deriveHandover(5000, 4999)).toMatchObject({ status: 'partial', remainingCents: 1 });
  });

  it('has nothing to hand over when the Difference is zero or negative', () => {
    expect(deriveHandover(0, null).status).toBe('none_due');
    expect(deriveHandover(-1250, null)).toMatchObject({ status: 'none_due', remainingCents: 0 });
    expect(deriveHandover(-1250, 0).status).toBe('none_due');
  });

  it('still reports what was handed over when nothing was due', () => {
    expect(deriveHandover(-1250, 400)).toMatchObject({ status: 'given', excessCents: 400, givenCents: 400 });
  });

  it('offers the whole Difference as the default and never a negative', () => {
    expect(defaultHandoverCents(4147)).toBe(4147);
    expect(defaultHandoverCents(-300)).toBe(0);
    expect(defaultHandoverCents(0)).toBe(0);
  });
});

describe('the weekly index and the monthly sum', () => {
  const records = [
    { year: 2026, month: 5, week_number: 18, driver_name: 'Anna', amount: '30.00' },
    { year: 2026, month: 5, week_number: 19, driver_name: 'Anna', amount: 20 },
    { year: 2026, month: 5, week_number: 19, driver_name: 'Ben', amount: 0 },
    { year: 2026, month: 6, week_number: 23, driver_name: 'Anna', amount: 99 },
  ];

  it('finds a weekly row by the Abrechnung identity, and null for an unrecorded one', () => {
    const index = indexWeeklyHandovers(records);
    expect(weeklyGivenCents(index, { year: 2026, month: 5, week_number: 18, driver_name: 'Anna' })).toBe(3000);
    expect(weeklyGivenCents(index, { year: 2026, month: 5, week_number: 19, driver_name: 'Ben' })).toBe(0);
    expect(weeklyGivenCents(index, { year: 2026, month: 5, week_number: 18, driver_name: 'Ben' })).toBeNull();
  });

  it('sums a driver over the month in cents and ignores other months and drivers', () => {
    expect(monthlyGivenCents(records, 2026, 5, 'Anna')).toBe(5000);
    expect(monthlyGivenCents(records, 2026, 6, 'Anna')).toBe(9900);
  });

  it('is null for a driver without any record, and 0 for one whose only record is 0', () => {
    expect(monthlyGivenCents(records, 2026, 5, 'Carla')).toBeNull();
    expect(monthlyGivenCents(records, 2026, 5, 'Ben')).toBe(0);
  });

  it('derives the monthly status against the monthly Difference exactly as the weekly one', () => {
    const given = monthlyGivenCents(records, 2026, 5, 'Anna');
    expect(deriveHandover(7000, given)).toMatchObject({ status: 'partial', remainingCents: 2000 });
    expect(deriveHandover(5000, given).status).toBe('given');
  });

  it('adds cents without float drift', () => {
    const states = [deriveHandover(1000, 10), deriveHandover(1000, 20)];
    expect(sumGivenCents(states)).toBe(30);
    expect(
      monthlyGivenCents(
        [
          { year: 2026, month: 1, week_number: 1, driver_name: 'X', amount: 0.1 },
          { year: 2026, month: 1, week_number: 2, driver_name: 'X', amount: 0.2 },
        ],
        2026, 1, 'X',
      ),
    ).toBe(30);
  });
});

describe('allocateMonthlyHandover', () => {
  const weeks = [
    { week_number: 3, dueCents: 3000 },
    { week_number: 1, dueCents: 5000 },
    { week_number: 2, dueCents: 2000 },
  ];
  const sum = (rows: { amountCents: number }[]) => rows.reduce((s, r) => s + r.amountCents, 0);

  it('fills the oldest week first, each up to what it owes', () => {
    expect(allocateMonthlyHandover(weeks, 6000)).toEqual([
      { week_number: 1, amountCents: 5000 },
      { week_number: 2, amountCents: 1000 },
      { week_number: 3, amountCents: 0 },
    ]);
  });

  it('puts the excess on the last week', () => {
    expect(allocateMonthlyHandover(weeks, 11000)).toEqual([
      { week_number: 1, amountCents: 5000 },
      { week_number: 2, amountCents: 2000 },
      { week_number: 3, amountCents: 4000 },
    ]);
  });

  it('puts the excess on the last week that owes, not on a later week owing nothing', () => {
    const rows = allocateMonthlyHandover(
      [{ week_number: 1, dueCents: 5000 }, { week_number: 2, dueCents: 3000 }, { week_number: 3, dueCents: -2000 }],
      10000,
    );
    expect(rows).toEqual([
      { week_number: 1, amountCents: 5000 },
      { week_number: 2, amountCents: 5000 },
      { week_number: 3, amountCents: 0 },
    ]);
  });

  it('puts the excess on the last week when no week owes anything', () => {
    const rows = allocateMonthlyHandover(
      [{ week_number: 1, dueCents: -500 }, { week_number: 2, dueCents: 0 }, { week_number: 3, dueCents: -100 }],
      700,
    );
    expect(rows.map(r => r.amountCents)).toEqual([0, 0, 700]);
  });

  it('writes a row for every week, all 0 for a total of 0', () => {
    expect(allocateMonthlyHandover(weeks, 0).map(r => r.amountCents)).toEqual([0, 0, 0]);
  });

  it('gives a week the company owes the driver nothing, and passes it over', () => {
    const rows = allocateMonthlyHandover(
      [{ week_number: 1, dueCents: -4000 }, { week_number: 2, dueCents: 3000 }, { week_number: 3, dueCents: -100 }],
      2500,
    );
    expect(rows).toEqual([
      { week_number: 1, amountCents: 0 },
      { week_number: 2, amountCents: 2500 },
      { week_number: 3, amountCents: 0 },
    ]);
  });

  it('returns nothing for no weeks', () => {
    expect(allocateMonthlyHandover([], 500)).toEqual([]);
  });

  it('always sums to exactly the total, for random inputs', () => {
    let seed = 12345;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let i = 0; i < 300; i++) {
      const w = Array.from({ length: 1 + rnd(5) }, (_, k) => ({ week_number: k + 1, dueCents: rnd(20000) - 6000 }));
      const total = rnd(40000);
      const rows = allocateMonthlyHandover(w, total);
      expect(sum(rows)).toBe(total);
      expect(rows.every(r => r.amountCents >= 0)).toBe(true);
    }
  });
});

describe('hasWeeklyHandoverAmount', () => {
  it('is true only when a week already carries an amount above 0', () => {
    expect(hasWeeklyHandoverAmount([{ givenCents: null }, { givenCents: 1 }])).toBe(true);
    expect(hasWeeklyHandoverAmount([{ givenCents: null }, { givenCents: 0 }])).toBe(false);
    expect(hasWeeklyHandoverAmount([])).toBe(false);
  });
});
