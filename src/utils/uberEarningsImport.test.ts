import { describe, expect, it } from 'vitest';
import {
  addDaysIso,
  centsToDecimal,
  figureBecomesRow,
  isWeekSegment,
  mondayOf,
  parseCents,
  parseEarningsBody,
  splitIntoBusinessWeeks,
  bookedEarnerName,
  isUnmatchedKey,
  uberKeyOfUuid,
  unmatchedIncomeKey,
  type UnmatchedEarner,
} from '../../supabase/functions/_shared/uber-earnings-core';
import {
  blockingEarners,
  buildImportRows,
  canConfirmImport,
  earnerDriverDays,
  findExistingIncome,
  findUnlinked,
  groupByBusinessMonth,
  importDescription,
  importRpcArgs,
  readImportAnswer,
  uberWindowLabel,
  readPullAnswer,
  skippedFigureLabel,
  skippedFigures,
  splitEarners,
  summarizeByDriver,
  weekNumberOf,
  type WeekEarnings,
} from './uberEarningsImport';

const driverWire = (over: Record<string, unknown> = {}) => ({
  driver_id: 139, uber_driver_uuid: 'u-1', name: 'Nora Vogt',
  fare: '664.19', promotion: '0.00', tips: '28.00', cash: '226.26',
  net_outstanding: '465.93', trips: 67, difference: '0.00', ...over,
});
const body = (drivers: unknown[], over: Record<string, unknown> = {}) => ({
  data: { from: '2026-10-06', to: '2026-10-12', currency: 'EUR', drivers, ...over },
  meta: { driver_count: drivers.length },
});

describe('parseCents: money is a strict decimal string', () => {
  it('reads dot decimals into integer cents without a float', () => {
    expect(parseCents('664.19')).toBe(66419);
    expect(parseCents('28')).toBe(2800);
    expect(parseCents('0.5')).toBe(50);
    expect(parseCents('1234.50')).toBe(123450);
  });
  it('refuses a JSON number, a comma, a thousands dot, three places and a sign', () => {
    for (const bad of [664.19, '664,19', '1.234', '1.234,50', '0.001', '-1.00', '', ' 1.00', '1.', '.5', '007.50', null, undefined]) {
      expect(parseCents(bad), String(bad)).toBeNull();
    }
  });
  it('allows a sign only where the field is signed', () => {
    expect(parseCents('-12.5', true)).toBe(-1250);
    expect(parseCents('+12.5', true)).toBeNull();
  });
  it('writes cents back as the same plain decimal', () => {
    expect(centsToDecimal(66419)).toBe('664.19');
    expect(centsToDecimal(5)).toBe('0.05');
    expect(centsToDecimal(-1250)).toBe('-12.50');
  });
});

describe('splitIntoBusinessWeeks', () => {
  const cut = (a: string, b: string) => {
    const r = splitIntoBusinessWeeks(a, b);
    if (!r.ok) throw new Error(r.problem);
    return r.value.map(s => [s.from, s.to, s.monday]);
  };
  it('a Monday to Sunday range is one week', () => {
    expect(cut('2026-10-05', '2026-10-11')).toEqual([['2026-10-05', '2026-10-11', '2026-10-05']]);
  });
  it('cuts at every Sunday and keeps the partial ends', () => {
    expect(cut('2026-09-30', '2026-10-13')).toEqual([
      ['2026-09-30', '2026-10-04', '2026-09-28'],
      ['2026-10-05', '2026-10-11', '2026-10-05'],
      ['2026-10-12', '2026-10-13', '2026-10-12'],
    ]);
  });
  it('a single day is a segment', () => {
    expect(cut('2026-10-04', '2026-10-04')).toEqual([['2026-10-04', '2026-10-04', '2026-09-28']]);
  });
  it('is not shifted by a daylight-saving night', () => {
    expect(cut('2026-10-24', '2026-10-27')).toEqual([
      ['2026-10-24', '2026-10-25', '2026-10-19'],
      ['2026-10-26', '2026-10-27', '2026-10-26'],
    ]);
    expect(mondayOf('2026-03-29')).toBe('2026-03-23');
  });
  it('refuses a reversed range, an impossible date and an over-long range', () => {
    expect(splitIntoBusinessWeeks('2026-10-12', '2026-10-05')).toEqual({ ok: false, problem: 'invalid_range' });
    expect(splitIntoBusinessWeeks('2026-02-30', '2026-03-05')).toEqual({ ok: false, problem: 'invalid_range' });
    expect(splitIntoBusinessWeeks('2026-01-01', '2026-06-30')).toEqual({ ok: false, problem: 'range_too_long' });
  });
  it('a segment must lie inside one week', () => {
    expect(isWeekSegment({ from: '2026-10-05', to: '2026-10-11' })).toBe(true);
    expect(isWeekSegment({ from: '2026-10-11', to: '2026-10-12' })).toBe(false);
  });
});

describe('parseEarningsBody', () => {
  it('reads a valid answer into cents', () => {
    const r = parseEarningsBody(body([driverWire()]), '2026-10-06', '2026-10-12');
    expect(r).toMatchObject({ ok: true });
    if (r.ok) {
      expect(r.value.drivers[0]).toMatchObject({
        externalDriverId: '139', fareCents: 66419, tipsCents: 2800, cashCents: 22626,
        netOutstandingCents: 46593, trips: 67, differenceCents: 0,
      });
    }
  });
  it('accepts a null trip count and a signed difference', () => {
    const r = parseEarningsBody(body([driverWire({ trips: null, difference: '-3.40' })]), '2026-10-06', '2026-10-12');
    expect(r.ok && r.value.drivers[0]).toMatchObject({ trips: null, differenceCents: -340 });
  });
  it.each([
    ['a float fare', { fare: 664.19 }, 'amount_invalid'],
    ['a comma fare', { fare: '664,19' }, 'amount_invalid'],
    ['a plus sign', { fare: '+1.00' }, 'amount_invalid'],
    ['a string driver id', { driver_id: '139' }, 'driver_id_invalid'],
    ['a fractional trip count', { trips: 6.5 }, 'trips_invalid'],
    ['a missing difference', { difference: undefined }, 'amount_invalid'],
  ])('refuses the whole answer for %s', (_n, over, problem) => {
    expect(parseEarningsBody(body([driverWire(), driverWire({ driver_id: 2, ...over })]), '2026-10-06', '2026-10-12'))
      .toEqual({ ok: false, problem });
  });
  it('refuses another range, another currency and a repeated driver', () => {
    expect(parseEarningsBody(body([], { to: '2026-10-13' }), '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'range_mismatch' });
    expect(parseEarningsBody(body([], { currency: 'USD' }), '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'currency_unsupported' });
    expect(parseEarningsBody(body([driverWire(), driverWire()]), '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'driver_duplicated' });
    expect(parseEarningsBody({ data: null }, '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'malformed' });
  });
});

function week(from: string, to: string, monday: string, wire: Record<string, unknown>[]): WeekEarnings {
  const parsed = parseEarningsBody(body(wire, { from, to }), from, to);
  if (!parsed.ok) throw new Error(parsed.problem);
  return { segment: { from, to, monday }, drivers: parsed.value.drivers };
}

describe('unmatched earners and the 31-day cap', () => {
  it('reads meta.unmatched by name, with no money', () => {
    const b = { ...body([driverWire()]), meta: { driver_count: 1, unmatched: [{ name: 'Nora Vogt', uber_driver_uuid: 'u-9', trips: 12 }] } };
    const r = parseEarningsBody(b, '2026-10-06', '2026-10-12');
    expect(r.ok && r.value.unmatched).toEqual([{
      name: 'Nora Vogt', uberDriverUuid: 'u-9', trips: 12,
      fareCents: null, promotionCents: null, tipsCents: null, cashCents: null,
    }]);
  });
  it('reads Reidey\'s newer answer, with the four figures in the drivers\' format (02.12.2026)', () => {
    const earner = { name: 'Former Driver', uber_driver_uuid: 'U-9', trips: 67, fare: '50.00', promotion: '0.00', tips: '1.50', cash: '12.00' };
    const r = parseEarningsBody({ ...body([]), meta: { unmatched: [earner] } }, '2026-10-06', '2026-10-12');
    expect(r.ok && r.value.unmatched).toEqual([{
      name: 'Former Driver', uberDriverUuid: 'U-9', trips: 67,
      fareCents: 5000, promotionCents: 0, tipsCents: 150, cashCents: 1200,
    }]);
    const signed = { ...earner, fare: '-3.10' };
    const s = parseEarningsBody({ ...body([]), meta: { unmatched: [signed] } }, '2026-10-06', '2026-10-12');
    expect(s.ok && s.value.unmatched[0].fareCents).toBe(-310);
  });
  it('four figures or none: a missing one, a null, a number or a comma refuses the whole answer', () => {
    const full = { name: 'Former Driver', uber_driver_uuid: 'u-9', trips: 1, fare: '5.00', promotion: '0.00', tips: '0.00', cash: '0.00' };
    const three = Object.fromEntries(Object.entries(full).filter(([k]) => k !== 'cash'));
    for (const bad of [three, { ...full, tips: null }, { ...full, fare: 5 }, { ...full, fare: '5,00' }, { name: 'Former Driver', fare: '5.00' }]) {
      const b = { ...body([]), meta: { unmatched: [bad] } };
      expect(parseEarningsBody(b, '2026-10-06', '2026-10-12'), JSON.stringify(bad)).toEqual({ ok: false, problem: 'unmatched_invalid' });
    }
  });
  it('an earner is booked without a driver only with figures, a name and a usable uuid', () => {
    const money = { fareCents: 100, promotionCents: 0, tipsCents: 0, cashCents: 0 };
    const none = { fareCents: null, promotionCents: null, tipsCents: null, cashCents: null };
    const e = (over: Record<string, unknown>) => ({ name: 'Former Driver', uberDriverUuid: 'ABC-1', trips: 1, ...money, ...over });
    expect(unmatchedIncomeKey(e({}))).toBe('uber:abc-1');
    expect(unmatchedIncomeKey(e(none))).toBeNull();
    expect(unmatchedIncomeKey(e({ uberDriverUuid: null }))).toBeNull();
    expect(unmatchedIncomeKey(e({ uberDriverUuid: 'abc/1' }))).toBeNull();
    expect(unmatchedIncomeKey(e({ uberDriverUuid: 'a'.repeat(65) }))).toBeNull();
    expect(unmatchedIncomeKey(e({ name: '   ' }))).toBeNull();
    expect(unmatchedIncomeKey(e({ name: 'x'.repeat(101) }))).toBeNull();
    expect(bookedEarnerName('  Former Driver  ')).toBe('Former Driver');
    expect(isUnmatchedKey('uber:abc-1')).toBe(true);
    expect(isUnmatchedKey('139')).toBe(false);
  });
  it('an absent list is none; a malformed one refuses the whole answer', () => {
    expect(parseEarningsBody(body([]), '2026-10-06', '2026-10-12')).toMatchObject({ ok: true, value: { unmatched: [] } });
    const bad = { ...body([]), meta: { unmatched: [{ name: '', trips: 1 }] } };
    expect(parseEarningsBody(bad, '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'unmatched_invalid' });
    const bad2 = { ...body([]), meta: { unmatched: 'x' } };
    expect(parseEarningsBody(bad2, '2026-10-06', '2026-10-12')).toEqual({ ok: false, problem: 'unmatched_invalid' });
  });
  it('every cause is named, unmatched first, and any one blocks', () => {
    const list = blockingEarners(
      [{ externalDriverId: '7', name: 'Linked Nowhere' }],
      [
        { name: 'Not At Reidey', uberDriverUuid: null, trips: null, reason: 'unmatched' },
        { name: 'Twice Listed', uberDriverUuid: 'u-2', trips: 1, reason: 'contradictory' },
        { name: 'Two Names', uberDriverUuid: 'u-3', trips: 2, reason: 'split_across_days' },
      ],
      [{ name: 'Driver Day', day: '2026-10-07' }],
    );
    expect(list).toEqual([
      { name: 'Not At Reidey', kind: 'unmatched_at_reidey', externalDriverId: null },
      { name: 'Twice Listed', kind: 'unmatched_contradictory', externalDriverId: null },
      { name: 'Two Names', kind: 'unmatched_split', externalDriverId: null },
      { name: 'Driver Day', kind: 'unmatched_driver_day', externalDriverId: null, day: '2026-10-07' },
      { name: 'Linked Nowhere', kind: 'unlinked_here', externalDriverId: '7' },
    ]);
    expect(blockingEarners([], [])).toEqual([]);
  });
  it('the pull answer carries unmatched through, and refuses a malformed one', () => {
    const w = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire()]);
    const answer = { ok: true, weeks: [{ ...w.segment, drivers: w.drivers }], links: {}, unmatched: [{ name: 'X', uberDriverUuid: null, trips: null }] };
    expect(readPullAnswer(answer)?.unmatched).toHaveLength(1);
    expect(readPullAnswer({ ...answer, unmatched: [{ trips: 1 }] })).toBeNull();
  });
  it('38 days are accepted and 39 are refused', () => {
    expect(splitIntoBusinessWeeks('2026-10-01', '2026-11-07').ok).toBe(true);
    expect(splitIntoBusinessWeeks('2026-10-01', '2026-11-08')).toEqual({ ok: false, problem: 'range_too_long' });
  });
});

describe('the week number is the screen\'s Woche N', () => {
  it('counts Mondays of the business month', () => {
    expect(weekNumberOf({ from: '2026-10-06', to: '2026-10-11', monday: '2026-10-05' })).toBe(1);
    expect(weekNumberOf({ from: '2026-10-12', to: '2026-10-18', monday: '2026-10-12' })).toBe(2);
  });
  it('a week whose Monday is in September belongs to September', () => {
    // 28.09.2026 is the fourth Monday of September; 1.-4.10. are in that week.
    expect(weekNumberOf({ from: '2026-10-01', to: '2026-10-04', monday: '2026-09-28' })).toBe(4);
  });
  it('keeps the German word first so the screen\'s regex still finds it', () => {
    expect(importDescription(3)).toMatch(/^Woche 3\b/);
    expect(/Woche \d+/i.test(importDescription(3))).toBe(true);
  });
});

describe('buildImportRows', () => {
  const w1 = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire()]);
  it('maps fare, promotion, tips and cash one to one and drops zero amounts', () => {
    const rows = buildImportRows([w1]);
    expect(rows.map(r => [r.type, r.amount])).toEqual([
      ['umsatz', '664.19'], ['trinkgeld', '28.00'], ['bargeld', '226.26'],
    ]);
  });
  it('puts the trip count on the net-fare row only', () => {
    const rows = buildImportRows([w1]);
    expect(rows.map(r => r.trip_count)).toEqual([67, null, null]);
  });
  it('is dated and keyed by its own stretch of days, one set per week', () => {
    const w2 = week('2026-10-12', '2026-10-13', '2026-10-12', [driverWire({ fare: '10.00', tips: '0.00', cash: '0.00' })]);
    const rows = buildImportRows([w1, w2]);
    expect(rows).toHaveLength(4);
    expect(rows[3]).toMatchObject({
      type: 'umsatz', date: '2026-10-12', period_start: '2026-10-12', period_end: '2026-10-13',
      week: 2, description: 'Woche 2 - Uber', external_driver_id: '139',
    });
  });
  it('never carries Reidey\'s name to the database', () => {
    expect(JSON.stringify(buildImportRows([w1]))).not.toContain('Vogt');
  });
  it('a driver with nothing to write produces no row', () => {
    const idle = week('2026-10-06', '2026-10-11', '2026-10-05',
      [driverWire({ fare: '0.00', tips: '0.00', cash: '0.00', trips: 0 })]);
    expect(buildImportRows([idle])).toEqual([]);
  });
});

describe('the link decides who may be imported', () => {
  const w = week('2026-10-06', '2026-10-11', '2026-10-05', [
    driverWire(),
    driverWire({ driver_id: 7, name: 'Nobody Linked' }),
    driverWire({ driver_id: 8, name: 'Idle', fare: '0.00', tips: '0.00', cash: '0.00', trips: null }),
  ]);
  const links = { '139': { driverId: 'd-1', driverName: 'Nora Vogt GmbH-Name' } };
  it('names each unlinked driver that would produce a row, once', () => {
    expect(findUnlinked([w, w], links)).toEqual([{ externalDriverId: '7', name: 'Nobody Linked' }]);
  });
  it('nothing is unlinked when every driver with rows has a link', () => {
    expect(findUnlinked([w], { ...links, '7': { driverId: 'd-2', driverName: 'X' } })).toEqual([]);
  });
  it('the preview shows our name beside theirs and flags a non-zero difference', () => {
    const wd = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire({ difference: '-2.50' })]);
    const [line] = summarizeByDriver([wd], links);
    expect(line).toMatchObject({
      uberName: 'Nora Vogt', ourName: 'Nora Vogt GmbH-Name',
      differenceCents: -250, hasDifference: true, rowCount: 3,
    });
  });
  it('two weeks of opposite differences still flag the driver', () => {
    const a = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire({ difference: '1.00' })]);
    const b = week('2026-10-12', '2026-10-13', '2026-10-12', [driverWire({ difference: '-1.00' })]);
    const [line] = summarizeByDriver([a, b], links);
    expect(line.differenceCents).toBe(0);
    expect(line.hasDifference).toBe(true);
  });
});

describe('readPullAnswer: the screen trusts the function\'s reply only in full shape', () => {
  const good = () => {
    const w = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire()]);
    return { ok: true, weeks: [{ ...w.segment, drivers: w.drivers }], links: { '139': { driverId: 'd-1', driverName: 'Ahmed' } } };
  };
  it('reads a well-formed answer', () => {
    const read = readPullAnswer(good());
    expect(read?.weeks[0].segment).toEqual({ from: '2026-10-06', to: '2026-10-11', monday: '2026-10-05' });
    expect(read?.links['139'].driverName).toBe('Ahmed');
  });
  it('refuses a refusal, a NaN figure and a segment across two weeks', () => {
    expect(readPullAnswer({ ok: false, reason: 'not_connected' })).toBeNull();
    expect(readPullAnswer(null)).toBeNull();
    const nan = good(); (nan.weeks[0].drivers[0] as { fareCents: number }).fareCents = NaN;
    expect(readPullAnswer(nan)).toBeNull();
    const frac = good(); (frac.weeks[0].drivers[0] as { fareCents: number }).fareCents = 1.5;
    expect(readPullAnswer(frac)).toBeNull();
    const across = good(); (across.weeks[0] as { to: string }).to = '2026-10-12';
    expect(readPullAnswer(across)).toBeNull();
  });
});

describe('figures below zero: read, reported, never a row', () => {
  const NEG = { fare: '-3.00', promotion: '-12.00', tips: '-1.50', cash: '-20.00' };

  it.each([['fare', 'fareCents', -300], ['promotion', 'promotionCents', -1200],
           ['tips', 'tipsCents', -150], ['cash', 'cashCents', -2000]])(
    'a negative %s parses (Reidey signs all four)', (field, key, cents) => {
      const r = parseEarningsBody(body([driverWire({ [field]: NEG[field as keyof typeof NEG] })]), '2026-10-06', '2026-10-12');
      expect(r.ok && (r.value.drivers[0] as unknown as Record<string, number>)[key as string]).toBe(cents);
    });

  it('a signed zero is a plain zero', () => {
    expect(parseCents('-0.00', true)).toBe(0);
    expect(Object.is(parseCents('-0.00', true), 0)).toBe(true);
  });

  it('still refuses an amount that is not a decimal string', () => {
    expect(parseEarningsBody(body([driverWire({ promotion: '--1.00' })]), '2026-10-06', '2026-10-12'))
      .toEqual({ ok: false, problem: 'amount_invalid' });
  });

  it('writes a negative fare, promotion and tip as rows with their sign, and no row for negative cash', () => {
    const w = week('2026-10-12', '2026-10-13', '2026-10-12', [driverWire({ fare: '-3.00', tips: '-1.50', cash: '-20.00', promotion: '-12.00' })]);
    expect(buildImportRows([w]).map(r => [r.type, r.amount])).toEqual([
      ['umsatz', '-3.00'], ['aktionen', '-12.00'], ['trinkgeld', '-1.50']]);
  });

  it('keeps the other rows beside a negative one', () => {
    const w = week('2026-10-12', '2026-10-13', '2026-10-12', [driverWire({ fare: '10.00', tips: '0.00', cash: '0.00', promotion: '-12.00' })]);
    expect(buildImportRows([w]).map(r => [r.type, r.amount])).toEqual([['umsatz', '10.00'], ['aktionen', '-12.00']]);
  });

  it('lists only the figure that is not stored (cash), and the preview totals equal the rows', () => {
    const w = week('2026-10-12', '2026-10-13', '2026-10-12', [driverWire({ promotion: '-12.00', cash: '-20.00' })]);
    const listed = skippedFigures([w]);
    expect(listed.map(f => [f.type, f.cents, f.day])).toEqual([['bargeld', -2000, '2026-10-12']]);
    const total = summarizeByDriver([w], {})[0];
    // The promotion is a row and lowers the total; the cash figure is not and does not.
    expect([total.promotionCents, total.cashCents]).toEqual([-1200, 0]);
  });

  it('figureBecomesRow: the one rule behind every builder', () => {
    expect(figureBecomesRow('aktionen', -1, null)).toBe(true);
    expect(figureBecomesRow('bargeld', -1, null)).toBe(false);
    expect(figureBecomesRow('bargeld', 1, null)).toBe(true);
    expect(figureBecomesRow('umsatz', 0, 3)).toBe(true);
    expect(figureBecomesRow('aktionen', 0, 3)).toBe(false);
  });

  it('labels a skipped figure in German money and date', () => {
    const f = { externalDriverId: '1', name: 'Anna', type: 'aktionen' as const, cents: -1200, day: '2026-08-14' };
    expect(skippedFigureLabel(f, c => `${c / 100} EUR`)).toBe('Anna: Aktionen -12 EUR (14.08.2026)');
  });
});

describe('findExistingIncome: typed rows warn, imported rows refuse', () => {
  const links = { '139': { driverId: 'd-1', driverName: 'Nora Vogt' } };
  const w = week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire()]);
  const row = (over: Partial<import('./uberEarningsImport').ExistingIncome> = {}) => ({
    driver_name: 'Nora Vogt', date: '2026-10-07', type: 'umsatz', amount: 100,
    source: null, source_period_start: null, source_period_end: null, ...over,
  });
  it('a hand-entered row in the week is reported as manual, naming driver and week', () => {
    expect(findExistingIncome([w], links, [row(), row({ type: 'bargeld' })])).toEqual([
      { driverName: 'Nora Vogt', segment: w.segment, manualCount: 2, importedCount: 0 },
    ]);
  });
  it('nothing is reported for another driver, another week or another spelling', () => {
    expect(findExistingIncome([w], links, [
      row({ driver_name: 'Someone Else' }), row({ date: '2026-10-12' }), row({ driver_name: 'nora vogt' }),
    ])).toEqual([]);
  });
  it('an earlier import that overlaps by its period is imported, not manual, even dated before the range', () => {
    const imported = row({ source: 'uber', date: '2026-10-04', source_period_start: '2026-10-04', source_period_end: '2026-10-08' });
    expect(findExistingIncome([w], links, [imported])).toEqual([
      { driverName: 'Nora Vogt', segment: w.segment, manualCount: 0, importedCount: 1 },
    ]);
  });
  it('both at once are counted apart', () => {
    const imported = row({ source: 'uber', source_period_start: '2026-10-06', source_period_end: '2026-10-11' });
    expect(findExistingIncome([w], links, [row(), imported])[0]).toMatchObject({ manualCount: 1, importedCount: 1 });
  });
  it('a driver the import would write nothing for is not warned about', () => {
    const idle = week('2026-10-06', '2026-10-11', '2026-10-05',
      [driverWire({ fare: '0.00', tips: '0.00', cash: '0.00', trips: null })]);
    expect(findExistingIncome([idle], links, [row()])).toEqual([]);
  });
});

describe('uberWindowLabel: the window runs 04:00 to 04:00', () => {
  const week = (monday: string) => ({ from: monday, to: addDaysIso(monday, 6), monday });
  it('ends on the FOLLOWING Monday, not the Sunday', () => {
    expect(uberWindowLabel(week('2026-10-05'))).toBe('[05.10.2026 04:00 – 12.10.2026 04:00]');
  });
  it('crosses a month end', () => {
    expect(uberWindowLabel(week('2026-09-28'))).toBe('[28.09.2026 04:00 – 05.10.2026 04:00]');
  });
  it('crosses a year end', () => {
    expect(uberWindowLabel(week('2026-12-28'))).toBe('[28.12.2026 04:00 – 04.01.2027 04:00]');
  });
  it('a piece cut by the chosen range ends the day after its own last day', () => {
    expect(uberWindowLabel({ from: '2026-10-07', to: '2026-10-11', monday: '2026-10-05' }))
      .toBe('[07.10.2026 04:00 – 12.10.2026 04:00]');
  });
});

describe('groupByBusinessMonth', () => {
  const links = { '1': { driverId: 'd1', driverName: 'Ahmed' } };
  const driver = (id: string, fare: number, trips: number | null = 1, difference = 0) => ({
    externalDriverId: id, uberDriverUuid: null, name: `Fahrer ${id}`,
    fareCents: fare, promotionCents: 10, tipsCents: 5, cashCents: 100,
    netOutstandingCents: 0, differenceCents: difference, trips,
  });
  const weekOf = (monday: string, drivers = [driver('1', 1000), driver('2', 500)]): WeekEarnings => ({
    segment: { from: monday, to: addDaysIso(monday, 6), monday }, drivers,
  });
  const total = (lines: ReadonlyArray<{ fareCents: number; promotionCents: number; tipsCents: number; cashCents: number; differenceCents: number }>) =>
    lines.reduce((a, l) => a + l.fareCents + l.promotionCents + l.tipsCents + l.cashCents + l.differenceCents, 0);

  it('puts a week in the month of its MONDAY: 4 weeks in October 2026, 5 in November', () => {
    const mondays = ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26',
      '2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'];
    const groups = groupByBusinessMonth(mondays.map(m => weekOf(m)), links);
    expect(groups.map(g => [g.year, g.month, g.weeks.length])).toEqual([[2026, 10, 4], [2026, 11, 5]]);
    expect(groups[0].weeks.map(w => w.weekNumber)).toEqual([1, 2, 3, 4]);
    expect(groups[1].weeks.map(w => w.weekNumber)).toEqual([1, 2, 3, 4, 5]);
  });
  it('a week crossing the month end stays with the month of its Monday', () => {
    const groups = groupByBusinessMonth([weekOf('2026-09-28'), weekOf('2026-10-05')], links);
    expect(groups.map(g => [g.month, g.weeks.length])).toEqual([[9, 1], [10, 1]]);
    expect(groups[0].weeks[0].weekNumber).toBe(weekNumberOf(weekOf('2026-09-28').segment));
  });
  it('a range starting mid-month yields a first month with fewer weeks and keeps the real numbering', () => {
    const groups = groupByBusinessMonth([weekOf('2026-10-19'), weekOf('2026-10-26'), weekOf('2026-11-02')], links);
    expect(groups[0].weeks.map(w => w.weekNumber)).toEqual([3, 4]);
    expect(groups[1].weeks.map(w => w.weekNumber)).toEqual([1]);
  });
  it('the monthly figures are the sum of exactly the weekly ones, and both views total alike', () => {
    const weeks = ['2026-10-05', '2026-10-12', '2026-11-02'].map((m, i) =>
      weekOf(m, [driver('1', 1000 + i, 3, i === 1 ? 7 : 0), driver('2', 500 * (i + 1), null)]));
    const groups = groupByBusinessMonth(weeks, links);
    const weekly = weeks.flatMap(w => summarizeByDriver([w], links));
    const monthly = groups.flatMap(g => g.drivers);
    expect(total(monthly)).toBe(total(weekly));
    expect(total(monthly)).toBe(total(summarizeByDriver(weeks, links)));
    for (const g of groups) {
      expect(g.drivers).toEqual(summarizeByDriver(g.weeks.map(w => weeks.find(x => x.segment.monday === w.segment.monday)!), links));
    }
    const october = groups[0].drivers.find(d => d.externalDriverId === '1')!;
    expect(october.trips).toBe(6);
    expect(october.hasDifference).toBe(true);
    expect(groups[0].drivers.find(d => d.externalDriverId === '2')!.trips).toBeNull();
  });
  it('does not mutate the per-week lines when it sums them', () => {
    const groups = groupByBusinessMonth([weekOf('2026-10-05'), weekOf('2026-10-12')], links);
    expect(groups[0].weeks[0].drivers[0].fareCents).toBe(1000);
    expect(groups[0].drivers[0].fareCents).toBe(2000);
  });
});

describe('replacing an earlier Uber import', () => {
  const ok = { rowCount: 3, blockingCount: 0, importedWeekCount: 0, replaceChosen: false };

  it('confirms an ordinary import with nothing already imported', () => {
    expect(canConfirmImport(ok)).toBe(true);
  });

  it('holds an earlier import until the operator has chosen to replace it', () => {
    expect(canConfirmImport({ ...ok, importedWeekCount: 2 })).toBe(false);
    expect(canConfirmImport({ ...ok, importedWeekCount: 2, replaceChosen: true })).toBe(true);
  });

  it('never lets the choice override a driver that cannot be placed or an empty import', () => {
    expect(canConfirmImport({ ...ok, importedWeekCount: 2, replaceChosen: true, blockingCount: 1 })).toBe(false);
    expect(canConfirmImport({ ...ok, importedWeekCount: 2, replaceChosen: true, rowCount: 0 })).toBe(false);
  });

  it('sends the replace flag only when chosen AND there is something to replace', () => {
    const rows = buildImportRows([]);
    expect(importRpcArgs(rows, 2, true).p_replace).toBe(true);
    expect(importRpcArgs(rows, 2, false).p_replace).toBe(false);
    expect(importRpcArgs(rows, 0, true).p_replace).toBe(false);
  });

  it('reads the replaced count, and treats its absence as none', () => {
    expect(readImportAnswer({ ok: true, inserted: 3, drivers: 1, deleted: 3 }, 9))
      .toEqual({ inserted: 3, drivers: 1, deleted: 3 });
    expect(readImportAnswer({ ok: true, inserted: 3, drivers: 1 }, 9).deleted).toBe(0);
    expect(readImportAnswer(null, 9)).toEqual({ inserted: 9, drivers: 0, deleted: 0 });
  });
});

describe('a day as an import piece', () => {
  const day: WeekEarnings = {
    segment: { from: '2026-10-07', to: '2026-10-07', monday: '2026-10-05' },
    drivers: [{
      externalDriverId: '139', uberDriverUuid: 'u-1', name: 'Nora Vogt', fareCents: 10000, promotionCents: 0,
      tipsCents: 0, cashCents: 0, netOutstandingCents: 0, differenceCents: 0, trips: 4,
    }],
  };
  it('carries its own date and period, and the week number of the Monday\'s week', () => {
    const [row] = buildImportRows([day]);
    expect(row).toMatchObject({
      date: '2026-10-07', period_start: '2026-10-07', period_end: '2026-10-07',
      week: 1, description: 'Woche 1 - Uber', type: 'umsatz',
    });
  });
  it('is the same row a week would write, only with a one-day period', () => {
    const week: WeekEarnings = { ...day, segment: { from: '2026-10-05', to: '2026-10-11', monday: '2026-10-05' } };
    const [dayRow] = buildImportRows([day]);
    const [weekRow] = buildImportRows([week]);
    expect(dayRow!.week).toBe(weekRow!.week);
    expect(dayRow!.description).toBe(weekRow!.description);
    expect(weekRow!.period_end).toBe('2026-10-11');
  });
});

describe('an earner Reidey cannot place is booked without a driver (02.12.2026)', () => {
  const D = '2026-10-07';
  const earner = (over: Partial<UnmatchedEarner> = {}): UnmatchedEarner => ({
    name: ' Former Driver ', uberDriverUuid: 'ABC-1', trips: 4,
    fareCents: 5000, promotionCents: 0, tipsCents: 150, cashCents: 1200, ...over,
  });
  const NONE = { fareCents: null, promotionCents: null, tipsCents: null, cashCents: null };
  const dayOf = (day: string, drivers: Record<string, unknown>[], unmatched?: UnmatchedEarner[]): WeekEarnings => {
    const w = week(day, day, mondayOf(day), drivers);
    return unmatched === undefined ? w : { ...w, unmatched };
  };

  it('a uuid key is read only from a string that is a uuid', () => {
    expect(uberKeyOfUuid('ABC-1')).toBe('uber:abc-1');
    expect(uberKeyOfUuid(undefined)).toBeNull();
    expect(uberKeyOfUuid(null)).toBeNull();
    expect(uberKeyOfUuid('')).toBeNull();
  });

  it('readPullAnswer: Reidey\'s newer answer carries each day\'s earners with their figures', () => {
    const w = dayOf(D, [driverWire()]);
    const priced = { name: 'Former Driver', uberDriverUuid: 'abc-1', trips: 4, fareCents: 5000, promotionCents: 0, tipsCents: 150, cashCents: 1200 };
    const answer = {
      ok: true, links: {}, unmatched: [priced],
      weeks: [{ ...w.segment, drivers: w.drivers, unmatched: [priced] }],
    };
    const read = readPullAnswer(answer)!;
    expect(read.weeks[0].unmatched).toEqual([priced]);
    expect(read.unmatched).toEqual([priced]);
    // A driver's uuid is kept, so its rows can take an earlier booking along.
    expect(read.weeks[0].drivers[0].uberDriverUuid).toBe('u-1');
  });

  it('readPullAnswer: the older answer has no day list and earners without figures', () => {
    const w = dayOf(D, [driverWire()]);
    const answer = { ok: true, links: {}, weeks: [{ ...w.segment, drivers: w.drivers }], unmatched: [{ name: 'X', uberDriverUuid: 'u-2', trips: 2 }] };
    const read = readPullAnswer(answer)!;
    expect('unmatched' in read.weeks[0]).toBe(false);
    expect(read.unmatched).toEqual([{ name: 'X', uberDriverUuid: 'u-2', trips: 2, ...NONE }]);
  });

  it('readPullAnswer: three figures of four, or a decimal, refuse the whole answer', () => {
    const w = dayOf(D, [driverWire()]);
    const base = { ok: true, links: {}, weeks: [{ ...w.segment, drivers: w.drivers }] };
    for (const bad of [
      { name: 'X', fareCents: 1, promotionCents: 0, tipsCents: 0 },
      { name: 'X', fareCents: 1.5, promotionCents: 0, tipsCents: 0, cashCents: 0 },
      { name: ' ', fareCents: 1, promotionCents: 0, tipsCents: 0, cashCents: 0 },
    ]) {
      expect(readPullAnswer({ ...base, unmatched: [bad] }), JSON.stringify(bad)).toBeNull();
      expect(readPullAnswer({ ...base, weeks: [{ ...base.weeks[0], unmatched: [bad] }] }), JSON.stringify(bad)).toBeNull();
    }
  });

  it('splitEarners: a priced, named earner with a uuid on one day is booked', () => {
    const { booked, unbooked } = splitEarners([dayOf(D, [driverWire()], [earner()])]);
    expect(unbooked).toEqual([]);
    expect(booked).toHaveLength(1);
    expect(booked[0].earner).toMatchObject({ key: 'uber:abc-1', name: 'Former Driver' });
  });

  it('splitEarners: no figures, no uuid or a longer stretch is the old gap', () => {
    const week7 = { ...week('2026-10-06', '2026-10-11', '2026-10-05', [driverWire()]), unmatched: [earner()] };
    const { booked, unbooked } = splitEarners([
      dayOf(D, [], [earner({ ...NONE, name: 'No Figures', uberDriverUuid: 'u-5' })]),
      dayOf('2026-10-08', [], [earner({ name: 'No Uuid', uberDriverUuid: null })]),
    ]);
    expect(booked).toEqual([]);
    expect(unbooked.map(u => [u.name, u.reason])).toEqual([['No Figures', 'unmatched'], ['No Uuid', 'unmatched']]);
    expect(splitEarners([week7]).unbooked.map(u => u.reason)).toEqual(['unmatched']);
  });

  it('splitEarners: a uuid listed twice, or on one of the day\'s drivers, contradicts', () => {
    const twice = splitEarners([dayOf(D, [], [earner(), earner({ name: 'Other' })])]);
    expect(twice.booked).toEqual([]);
    expect(new Set(twice.unbooked.map(u => u.reason))).toEqual(new Set(['contradictory']));
    const placed = splitEarners([dayOf(D, [driverWire({ uber_driver_uuid: 'abc-1' })], [earner()])]);
    expect(placed.booked).toEqual([]);
    expect(placed.unbooked.map(u => u.reason)).toEqual(['contradictory']);
  });

  it('splitEarners: a uuid a driver carries on another day, or two names, is split across days', () => {
    const onDriver = splitEarners([
      dayOf(D, [], [earner()]),
      dayOf('2026-10-08', [driverWire({ uber_driver_uuid: 'abc-1' })]),
    ]);
    expect(onDriver.booked).toEqual([]);
    expect(onDriver.unbooked.map(u => u.reason)).toEqual(['split_across_days']);
    const twoNames = splitEarners([
      dayOf(D, [], [earner()]),
      dayOf('2026-10-08', [], [earner({ name: 'Renamed' })]),
    ]);
    expect(twoNames.booked).toEqual([]);
    expect(twoNames.unbooked.every(u => u.reason === 'split_across_days')).toBe(true);
  });

  it('splitEarners: an earner only the older answer\'s joined list names is the gap', () => {
    const listed = [earner({ ...NONE, name: 'Old Edge', uberDriverUuid: null })];
    expect(splitEarners([dayOf(D, [driverWire()])], listed).unbooked)
      .toEqual([{ name: 'Old Edge', uberDriverUuid: null, trips: 4, reason: 'unmatched' }]);
  });

  it('buildImportRows: the earner\'s rows carry its key and name, one day each', () => {
    const rows = buildImportRows([dayOf(D, [], [earner()])]);
    expect(rows.map(r => [r.external_driver_id, r.driver_name, r.type, r.amount, r.period_start, r.period_end]))
      .toEqual([
        ['uber:abc-1', 'Former Driver', 'umsatz', '50.00', D, D],
        ['uber:abc-1', 'Former Driver', 'trinkgeld', '1.50', D, D],
        ['uber:abc-1', 'Former Driver', 'bargeld', '12.00', D, D],
      ]);
    expect(rows.every(r => r.uber_driver_uuid === undefined)).toBe(true);
  });

  it('buildImportRows: a driver\'s rows carry its uuid only when it is unambiguous', () => {
    const one = buildImportRows([dayOf(D, [driverWire({ uber_driver_uuid: 'U-1' })])]);
    expect(one.every(r => r.uber_driver_uuid === 'u-1' && r.driver_name === undefined)).toBe(true);
    const two = buildImportRows([
      dayOf(D, [driverWire({ uber_driver_uuid: 'u-1' })]),
      dayOf('2026-10-08', [driverWire({ uber_driver_uuid: 'u-2' })]),
    ]);
    expect(two.every(r => r.uber_driver_uuid === undefined)).toBe(true);
    // Only the days Reidey named the uuid on: a day sent without it takes nothing along.
    const gap = buildImportRows([
      dayOf(D, [driverWire({ uber_driver_uuid: 'u-1' })]),
      dayOf('2026-10-08', [driverWire({ uber_driver_uuid: null })]),
    ]);
    expect(gap.filter(r => r.period_start === D).every(r => r.uber_driver_uuid === 'u-1')).toBe(true);
    expect(gap.filter(r => r.period_start === '2026-10-08').every(r => r.uber_driver_uuid === undefined)).toBe(true);
    const shared = buildImportRows([dayOf(D, [driverWire({ uber_driver_uuid: 'u-1' }), driverWire({ driver_id: 140, uber_driver_uuid: 'u-1' })])]);
    expect(shared.every(r => r.uber_driver_uuid === undefined)).toBe(true);
  });

  it('earnerDriverDays: a stored driver row on the earner\'s day the payload does not cover', () => {
    const rows = buildImportRows([dayOf(D, [], [earner()])]);
    const stored = (over: Partial<import('./uberEarningsImport').StoredUberRow>) => ({
      source_driver_key: '139', source_period_start: D, source_period_end: D, date: D, ...over,
    });
    expect(earnerDriverDays(rows, [stored({})])).toEqual([{ name: 'Former Driver', day: D }]);
    expect(earnerDriverDays(rows, [stored({ source_period_start: '2026-10-06', source_period_end: '2026-10-11', date: '2026-10-06' })]))
      .toEqual([{ name: 'Former Driver', day: D }]);
    expect(earnerDriverDays(rows, [stored({ source_driver_key: 'uber:abc-1' })])).toEqual([]);
    expect(earnerDriverDays(rows, [stored({ date: '2026-10-08', source_period_start: '2026-10-08', source_period_end: '2026-10-08' })])).toEqual([]);
    const withDriver = buildImportRows([dayOf(D, [driverWire()], [earner()])]);
    expect(earnerDriverDays(withDriver, [stored({})])).toEqual([]);
  });

  it('findExistingIncome: an earner\'s earlier import by its key, typed rows by its name', () => {
    const w = dayOf(D, [], [earner()]);
    const row = (over: Partial<import('./uberEarningsImport').ExistingIncome>) => ({
      driver_name: 'Former Driver', date: D, type: 'umsatz', amount: 1, source: null,
      source_period_start: null, source_period_end: null, ...over,
    });
    expect(findExistingIncome([w], {}, [
      row({}),
      row({ source: 'uber', source_driver_key: 'uber:abc-1', source_period_start: D, source_period_end: D }),
      row({ source: 'uber', source_driver_key: 'uber:other', source_period_start: D, source_period_end: D }),
    ])).toEqual([{ driverName: 'Former Driver', segment: w.segment, manualCount: 1, importedCount: 1 }]);
  });

  it('findExistingIncome: an earner\'s booking is not a linked driver\'s earlier import', () => {
    const w = dayOf(D, [driverWire()]);
    const links = { '139': { driverId: 'd-1', driverName: 'Nora Vogt' } };
    const booked = {
      driver_name: 'Nora Vogt', date: D, type: 'umsatz', amount: 1, source: 'uber',
      source_driver_key: 'uber:abc-1', source_period_start: D, source_period_end: D,
    };
    expect(findExistingIncome([w], links, [booked])).toEqual([]);
  });

  it('the preview gives the earner a line of its own, without a driver', () => {
    const weeks = [dayOf(D, [driverWire()], [earner()]), dayOf('2026-10-08', [], [earner({ fareCents: 1000, cashCents: -50 })])];
    const lines = summarizeByDriver(weeks, {});
    const line = lines.find(l => l.externalDriverId === 'uber:abc-1')!;
    expect(line).toMatchObject({
      uberName: 'Former Driver', ourName: null, withoutDriver: true,
      fareCents: 6000, tipsCents: 300, cashCents: 1200, trips: 8,
    });
    expect(lines.find(l => l.externalDriverId === '139')?.withoutDriver).toBe(false);
    const months = groupByBusinessMonth(weeks, {});
    expect(JSON.stringify(months)).toContain('uber:abc-1');
  });

  it('a negative cash figure of an earner is listed, never a row', () => {
    const weeks = [dayOf(D, [], [earner({ cashCents: -50 })])];
    expect(skippedFigures(weeks)).toEqual([expect.objectContaining({ name: 'Former Driver', type: 'bargeld', cents: -50, day: D })]);
    expect(buildImportRows(weeks).some(r => r.type === 'bargeld')).toBe(false);
  });
});
