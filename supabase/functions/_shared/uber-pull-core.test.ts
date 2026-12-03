import { describe, expect, it } from 'vitest';
import { buildImportRows, weekNumberOf } from '../../../src/utils/uberEarningsImport';
import type { UberDriverEarnings } from './uber-earnings-core';
import { addDaysIso, mondayOf } from './uber-earnings-core';
import {
  buildDayRows,
  businessWeekNumber,
  completedOperatingDay,
  earnersToPlace,
  placementBatch,
  rosterDeadline,
  rosterPageCount,
  rosterRowsFor,
  rosterSearchIds,
  ROSTER_MAX_PAGES,
  unlinkedNotes,
  MAX_PLACED_PER_DAY,
  isFailure,
  isGap,
  planDay,
  bookableUnmatched,
  reportedEntries,
  unmatchedNotes,
  outcomeOfRefusal,
  morningOf,
  planDaily,
  runningOperatingDay,
  WINDOW_DAYS,
  type UberDailyCompany,
} from './uber-pull-core';

/** A Berlin wall-clock moment as an instant; summer is +02:00, winter +01:00. */
const berlin = (iso: string, offset: '+01:00' | '+02:00') => new Date(`${iso}${offset}`);

function company(runs: UberDailyCompany['runs'] = []): UberDailyCompany {
  return { company_id: 'c1', runs };
}

describe('the operating day', () => {
  it('is still the previous calendar day before 04:00 Berlin time', () => {
    expect(runningOperatingDay(berlin('2026-10-15T03:59:00', '+02:00'))).toBe('2026-10-14');
    expect(runningOperatingDay(berlin('2026-10-15T04:00:00', '+02:00'))).toBe('2026-10-15');
  });

  it('pulls the COMPLETED day, never the one still running', () => {
    // At 10:00 on the 15th the running day is the 15th, so the 14th is complete.
    expect(completedOperatingDay(berlin('2026-10-15T10:00:00', '+02:00'))).toBe('2026-10-14');
    // At 03:00 on the 15th the 14th is still running; the 13th is the complete one.
    expect(completedOperatingDay(berlin('2026-10-15T03:00:00', '+02:00'))).toBe('2026-10-13');
  });

  it('holds on the spring-forward night (29.03.2026, 02:00 to 03:00)', () => {
    expect(runningOperatingDay(berlin('2026-03-29T03:30:00', '+02:00'))).toBe('2026-03-28');
    expect(runningOperatingDay(berlin('2026-03-29T04:00:00', '+02:00'))).toBe('2026-03-29');
    expect(completedOperatingDay(berlin('2026-03-29T06:00:00', '+02:00'))).toBe('2026-03-28');
  });

  it('holds on the fall-back night (25.10.2026, 03:00 to 02:00)', () => {
    // 02:30 happens twice that night; both are before 04:00, so both are still the 24th's day.
    expect(runningOperatingDay(new Date('2026-10-25T00:30:00Z'))).toBe('2026-10-24');
    expect(runningOperatingDay(new Date('2026-10-25T01:30:00Z'))).toBe('2026-10-24');
    expect(runningOperatingDay(berlin('2026-10-25T04:00:00', '+01:00'))).toBe('2026-10-25');
    expect(completedOperatingDay(berlin('2026-10-25T06:00:00', '+01:00'))).toBe('2026-10-24');
  });
});

describe('the morning a moment belongs to', () => {
  it('is the Berlin date of the latest 06:00, so before 06:00 it is still yesterday', () => {
    expect(morningOf(berlin('2026-10-15T05:59:00', '+02:00'))).toBe('2026-10-14');
    expect(morningOf(berlin('2026-10-15T06:00:00', '+02:00'))).toBe('2026-10-15');
    expect(morningOf(berlin('2026-10-15T23:59:00', '+02:00'))).toBe('2026-10-15');
  });

  it('is the same for every company: there is no time of day of its own any more', () => {
    // A former 17:36 schedule is not consulted: the type has no field for it.
    expect(Object.keys(company())).toEqual(['company_id', 'runs']);
  });

  it('holds across both daylight-saving nights', () => {
    expect(morningOf(berlin('2026-03-29T06:00:00', '+02:00'))).toBe('2026-03-29');
    expect(morningOf(berlin('2026-03-29T05:30:00', '+02:00'))).toBe('2026-03-28');
    expect(morningOf(berlin('2026-10-25T06:00:00', '+01:00'))).toBe('2026-10-25');
    expect(morningOf(berlin('2026-10-25T05:30:00', '+01:00'))).toBe('2026-10-24');
  });
});

describe('what a morning claims', () => {
  const NOW = berlin('2026-10-15T06:10:00', '+02:00');
  const week = ['2026-10-14', '2026-10-13', '2026-10-12', '2026-10-11', '2026-10-10', '2026-10-09', '2026-10-08'];

  it('the seven completed operating days before the morning, the day before first', () => {
    const plan = planDaily(company(), NOW);
    expect(plan?.morning).toBe('2026-10-15');
    expect(plan?.tasks.map((t) => t.day)).toEqual(week);
    expect(plan?.tasks.map((t) => t.offset)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(WINDOW_DAYS).toBe(7);
  });

  it('never a day still running, and never one older than the window', () => {
    for (const minute of ['06:00', '12:00', '23:59']) {
      const plan = planDaily(company(), berlin(`2026-10-15T${minute}:00`, '+02:00'));
      expect(plan?.tasks.every((t) => t.day < runningOperatingDay(NOW))).toBe(true);
      expect(plan?.tasks.at(-1)?.day).toBe('2026-10-08');
    }
  });

  it('before 06:00 it is still the previous morning, and asks for that morning\'s days', () => {
    const plan = planDaily(company(), berlin('2026-10-15T05:00:00', '+02:00'));
    expect(plan?.morning).toBe('2026-10-14');
    expect(plan?.tasks[0].day).toBe('2026-10-13');
  });

  it('skips a day claimed THIS morning, whatever its outcome, and only that', () => {
    const runs = [
      { day_key: '2026-10-14', occurrence_day: '2026-10-15', outcome: 'partner_unavailable' },
      { day_key: '2026-10-12', occurrence_day: '2026-10-15', outcome: null },
      // Yesterday morning's claim of the 13th does not hold it this morning.
      { day_key: '2026-10-13', occurrence_day: '2026-10-14', outcome: 'imported' },
      // An old first/recheck claim carries no morning and holds nothing.
      { day_key: '2026-10-11', occurrence_day: null, outcome: 'imported' },
    ];
    expect(planDaily(company(runs), NOW)?.tasks.map((t) => t.day))
      .toEqual(['2026-10-13', '2026-10-11', '2026-10-10', '2026-10-09', '2026-10-08']);
  });

  it('a failed day of yesterday morning is pulled again this morning', () => {
    const runs = week.map((day) => ({ day_key: day, occurrence_day: '2026-10-14', outcome: 'failed' }));
    expect(planDaily(company(runs), NOW)?.tasks).toHaveLength(7);
  });

  it('is null once every day of the morning is held', () => {
    const runs = week.map((day) => ({ day_key: day, occurrence_day: '2026-10-15', outcome: 'unchanged' }));
    expect(planDaily(company(runs), NOW)).toBeNull();
  });

  it('a later tick of the same morning asks for the same days', () => {
    expect(planDaily(company(), berlin('2026-10-15T15:40:00', '+02:00'))?.tasks)
      .toEqual(planDaily(company(), NOW)?.tasks);
  });
});

describe('the rows of one day', () => {
  const driver = (over: Partial<UberDriverEarnings> = {}): UberDriverEarnings => ({
    externalDriverId: '4711', uberDriverUuid: null, name: 'X', fareCents: 12345, promotionCents: 0,
    tipsCents: 250, cashCents: 1000, netOutstandingCents: 0, trips: 7, differenceCents: 0, ...over,
  });

  it('writes one row per driver per type, zero amounts left out, trips on umsatz only', () => {
    const rows = buildDayRows('2026-10-14', [driver()]);
    expect(rows.map((r) => [r.type, r.amount, r.trip_count])).toEqual([
      ['umsatz', '123.45', 7], ['trinkgeld', '2.50', null], ['bargeld', '10.00', null],
    ]);
    expect(rows.every((r) => r.period_start === '2026-10-14' && r.period_end === '2026-10-14' && r.date === '2026-10-14')).toBe(true);
  });

  it('keeps a day of trips and no fare as a umsatz of zero', () => {
    const rows = buildDayRows('2026-10-14', [driver({ fareCents: 0, tipsCents: 0, cashCents: 0 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'umsatz', amount: '0.00', trip_count: 7 });
  });

  it('is the screen\'s own row for the same day (parity with buildImportRows)', () => {
    const day = '2026-10-14';
    const monday = mondayOf(day);
    const screen = buildImportRows([{ segment: { from: day, to: day, monday }, drivers: [driver()] }]);
    expect(buildDayRows(day, [driver()])).toEqual(screen);
  });
});

describe('the week number', () => {
  it('equals the screen\'s weekNumberOf for every Monday of four years', () => {
    let monday = '2025-01-06';
    const differences: string[] = [];
    while (monday < '2029-01-01') {
      const screen = weekNumberOf({ from: monday, to: addDaysIso(monday, 6), monday });
      if (businessWeekNumber(monday) !== screen) differences.push(`${monday}: ${businessWeekNumber(monday)} vs ${screen}`);
      monday = addDaysIso(monday, 7);
    }
    expect(differences).toEqual([]);
  });
});

describe('outcomes', () => {
  it('only imported, unchanged and nothing_to_import are not failures, and a claim with no outcome is one', () => {
    expect(isFailure('imported')).toBe(false);
    expect(isFailure('unchanged')).toBe(false);
    expect(isFailure('nothing_to_import')).toBe(false);
    expect(isFailure('already_imported')).toBe(true);
    expect(isFailure('partner_unavailable')).toBe(true);
    expect(isFailure(null)).toBe(true);
  });

  it('a gap is neither a success nor a failure, and only it is a gap', () => {
    expect(isFailure('imported_with_gap')).toBe(false);
    expect(isGap('imported_with_gap')).toBe(true);
    expect(isGap('imported')).toBe(false);
    expect(isGap(null)).toBe(false);
  });

  it('maps a writer refusal to the outcome a person reads', () => {
    expect(outcomeOfRefusal('already_imported')).toBe('already_imported');
    expect(outcomeOfRefusal('driver_not_linked')).toBe('blocked_unlinked');
    expect(outcomeOfRefusal('wrong_pass')).toBe('refused');
    expect(outcomeOfRefusal('anything else')).toBe('refused');
  });
});


describe('a day with an earner Reidey could not place', () => {
  const day = '2026-10-14';
  const sent = (id: string, fare: number): UberDriverEarnings => ({
    externalDriverId: id, uberDriverUuid: null, name: 'N' + id, fareCents: fare, promotionCents: 0,
    tipsCents: 0, cashCents: 0, netOutstandingCents: 0, trips: 3, differenceCents: 0,
  });
  const nobody = {
    name: 'Nobody Known', uberDriverUuid: null, trips: 12,
    fareCents: null, promotionCents: null, tipsCents: null, cashCents: null,
  };
  const linked = new Set(['1', '2']);

  it('still has the matched earners\' rows to write', () => {
    const plan = planDay(day, [sent('1', 1000), sent('2', 2000)], [nobody], linked);
    expect(plan.unlinked).toEqual([]);
    expect(plan.rows.map((r) => r.external_driver_id)).toEqual(['1', '2']);
  });

  it('carries the unmatched earner to the run\'s record, with the trip count', () => {
    const plan = planDay(day, [sent('1', 1000)], [nobody, nobody], linked);
    expect(plan.unmatched).toEqual([{ name: 'Nobody Known', trips: 12 }]);
  });

  it('records a day of only unmatched earners as a gap, and an empty day as nothing', () => {
    expect(planDay(day, [], [nobody], linked)).toMatchObject({ rows: [], emptyOutcome: 'imported_with_gap' });
    expect(planDay(day, [], [], linked)).toMatchObject({ rows: [], emptyOutcome: 'nothing_to_import' });
  });

  it('reports every driver Reidey sent once, a driver with nothing left included', () => {
    // A day Uber corrected to zero has no rows for that driver; the writer must
    // still see the driver to remove the rows stored for the day.
    const plan = planDay(day, [sent('1', 1000), sent('2', 0), sent('1', 1000)], [nobody], linked);
    expect(plan.reported).toEqual(['1', '2']);
    expect(plan.rows.some((r) => r.external_driver_id === '2' && r.amount !== '0.00')).toBe(false);
    expect(planDay(day, [], [nobody], linked).reported).toEqual([]);
  });

  it('writes the linked drivers and lists an earner with money and no link (owner, 30.11.2026)', () => {
    const plan = planDay(day, [sent('1', 1000), sent('9', 500)], [], linked);
    expect(plan.unlinked).toEqual([{ external_driver_id: '9', name: 'N9' }]);
    expect(plan.rows.map((r) => r.external_driver_id)).toEqual(['1']);
    // Still reported, so the writer sees the whole answer; it judges only linked drivers.
    expect(plan.reported).toEqual(['1', '9']);
  });

  it('a day of only unlinked earners writes nothing and is a gap, never nothing_to_import', () => {
    const plan = planDay(day, [sent('9', 500)], [], linked);
    expect(plan.rows).toEqual([]);
    expect(plan.emptyOutcome).toBe('imported_with_gap');
  });

  it('an unlinked earner with nothing on the day (no money, no trip) is no gap', () => {
    expect(planDay(day, [{ ...sent('9', 0), trips: 0 }], [], linked))
      .toMatchObject({ unlinked: [], emptyOutcome: 'nothing_to_import' });
  });

  it('writes a negative promotion as a row, with its sign, and lists nothing', () => {
    const plan = planDay(day, [{ ...sent('1', 1000), promotionCents: -500 }], [], linked);
    expect(plan.rows.map((r) => [r.type, r.amount])).toEqual([['umsatz', '10.00'], ['aktionen', '-5.00']]);
    expect(plan.skipped).toEqual([]);
    expect(plan.emptyOutcome).toBe('nothing_to_import');
  });

  it('a negative fare and a negative tip are rows too', () => {
    const plan = planDay(day, [{ ...sent('1', -300), tipsCents: -150 }], [], linked);
    expect(plan.rows.map((r) => [r.type, r.amount])).toEqual([['umsatz', '-3.00'], ['trinkgeld', '-1.50']]);
    expect(plan.skipped).toEqual([]);
  });

  it('lists a negative CASH figure for the run and still writes the other rows of the driver', () => {
    const plan = planDay(day, [{ ...sent('1', 1000), cashCents: -500 }], [], linked);
    expect(plan.rows.map((r) => r.type)).toEqual(['umsatz']);
    expect(plan.skipped).toEqual([{ externalDriverId: '1', name: 'N1', type: 'bargeld', cents: -500 }]);
    expect(plan.emptyOutcome).toBe('imported_with_gap');
  });

  it('records each earner once and at most 200', () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ name: 'E' + i, uberDriverUuid: 'u' + i, trips: null }));
    expect(unmatchedNotes(many)).toHaveLength(200);
  });
});

describe('earnersToPlace', () => {
  const day = '2026-10-14';
  const earner = (id: string, name: string, fareCents: number, trips: number | null = 3): UberDriverEarnings => ({
    externalDriverId: id, uberDriverUuid: null, name, fareCents, promotionCents: 0, tipsCents: 0,
    cashCents: 0, netOutstandingCents: 0, trips, differenceCents: 0,
  });

  it('names the unlinked earners with money, and nobody else', () => {
    const drivers = [earner('1', 'Anna Beispiel', 1000), earner('2', 'Ben Muster', 2000), earner('3', 'Cara Probe', 0, null)];
    expect(earnersToPlace(drivers, day, new Set(['1']))).toEqual([{ external_driver_id: '2', name: 'Ben Muster' }]);
  });

  it('lists an id once even if the partner repeats it', () => {
    const drivers = [earner('2', 'Ben Muster', 2000), earner('2', 'Ben Muster', 500)];
    expect(earnersToPlace(drivers, day, new Set())).toHaveLength(1);
  });

  it('is empty when every earner is linked', () => {
    expect(earnersToPlace([earner('1', 'Anna Beispiel', 1000)], day, new Set(['1']))).toEqual([]);
  });

  it("is in the numeric order of Reidey's id, whatever order Reidey sent", () => {
    const drivers = [earner('10', 'C', 100), earner('9', 'B', 100), earner('2', 'A', 100)];
    expect(earnersToPlace(drivers, day, new Set()).map((e) => e.external_driver_id)).toEqual(['2', '9', '10']);
  });
});

describe('placementBatch', () => {
  const e = (id: string) => ({ external_driver_id: id, name: 'N' + id });

  it('gives one call at most five, so a sixth new hire never makes the database create nobody', () => {
    const seven = ['7', '3', '1', '6', '2', '5', '4'].map(e);
    expect(MAX_PLACED_PER_DAY).toBe(5);
    expect(placementBatch(seven, new Set()).map((x) => x.external_driver_id)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('puts the earners a person must decide on last, so five of them never take every place', () => {
    const batch = placementBatch(['1', '2', '3', '4', '5', '6'].map(e), new Set(['1', '2', '3', '4', '5']));
    expect(batch.map((x) => x.external_driver_id)).toEqual(['6', '1', '2', '3', '4']);
  });

  it('still tries a held earner when there is room', () => {
    expect(placementBatch([e('1'), e('2')], new Set(['1'])).map((x) => x.external_driver_id)).toEqual(['2', '1']);
  });
});

describe('unlinkedNotes', () => {
  const e = (id: string, name = 'N' + id) => ({ external_driver_id: id, name });

  it("takes each refused earner's reason from the database, matched by the name it answered with", () => {
    const batch = [e('1', ' Anna Beispiel '), e('2', 'Ben Muster')];
    const answer = { ok: true, created: [], linked: [], refused: [
      { name: 'Anna Beispiel', reason: 'name_ambiguous' }, { name: 'Ben Muster', reason: 'name_inactive' },
    ] };
    expect(unlinkedNotes(batch, batch, answer)).toEqual([
      { name: 'Anna Beispiel', reason: 'name_ambiguous' }, { name: 'Ben Muster', reason: 'name_inactive' },
    ]);
  });

  it("gives a call refused as a whole its reason, and an earner left out of the call too_many", () => {
    const unlinked = [e('1'), e('2'), e('3')];
    expect(unlinkedNotes(unlinked, [e('1'), e('2')], { ok: false, reason: 'company_blocked' }).map((n) => n.reason))
      .toEqual(['company_blocked', 'company_blocked', 'too_many']);
  });

  it('says not_linked when the database gave no reason it knows, and never stores free text as a reason', () => {
    const batch = [e('1'), e('2')];
    const answer = { ok: true, refused: [{ name: 'N1', reason: 'Anna Beispiel' }] };
    expect(unlinkedNotes(batch, batch, answer).map((n) => n.reason)).toEqual(['not_linked', 'not_linked']);
    expect(unlinkedNotes(batch, batch, null).map((n) => n.reason)).toEqual(['not_linked', 'not_linked']);
    expect(unlinkedNotes(batch, batch, { ok: false, reason: 'x' }).map((n) => n.reason)).toEqual(['not_linked', 'not_linked']);
  });

  it('carries a name only: no id, cut to 100 characters without splitting one, never empty', () => {
    const long = '😀'.repeat(150);
    const [note] = unlinkedNotes([e('4711', long)], [], null);
    expect(Object.keys(note).sort()).toEqual(['name', 'reason']);
    expect(Array.from(note.name)).toHaveLength(100);
    expect(note.name).toBe('😀'.repeat(100));
    expect(unlinkedNotes([e('1', '   ')], [], null)[0].name).toBe('—');
  });

  it('records at most 200', () => {
    const many = Array.from({ length: 250 }, (_, i) => e(String(i + 1)));
    expect(unlinkedNotes(many, [], null)).toHaveLength(200);
  });
});

describe('roster lookup helpers', () => {
  const e = (id: string) => ({ external_driver_id: id, name: `N${id}` });

  describe('rosterSearchIds', () => {
    it('excludes held and searched ids, dedupes and keeps batch order', () => {
      const batch = [e('9'), e('3'), e('5'), e('3'), e('7')];
      expect(rosterSearchIds(batch, new Set(['5']), new Set(['7']))).toEqual(['9', '3']);
    });
  });

  describe('rosterRowsFor', () => {
    const wanted = new Set(['12', '34']);
    it('keeps numeric and padded string ids as the same objects', () => {
      const a = { id: 12, email: 'x' };
      const b = { id: ' 34 ', phone: 'y' };
      const out = rosterRowsFor({ data: [a, b, { id: 99 }] }, wanted);
      expect(out.rows[0]).toBe(a);
      expect(out.rows[1]).toBe(b);
      expect(out.found).toEqual(['12', '34']);
      expect(out.pageSize).toBe(3);
    });
    it('skips rows with no usable id', () => {
      const data = [{ name: 'a' }, null, { id: {} }, { id: NaN }, 5];
      const out = rosterRowsFor({ data }, wanted);
      expect(out.rows).toEqual([]);
      expect(out.pageSize).toBe(5);
    });
    it('lists a found id once', () => {
      const out = rosterRowsFor({ data: [{ id: 12 }, { id: '12' }] }, wanted);
      expect(out.rows).toHaveLength(2);
      expect(out.found).toEqual(['12']);
    });
    it('reports page size 0 for anything that is not a page', () => {
      for (const p of [null, 'x', 4, {}, { data: {} }]) expect(rosterRowsFor(p, wanted).pageSize).toBe(0);
    });
  });

  describe('rosterPageCount', () => {
    it('follows the roster button', () => {
      expect(rosterPageCount({ meta: { total: 250 } })).toBe(3);
      expect(rosterPageCount({})).toBe(1);
      expect(rosterPageCount(null)).toBe(1);
      expect(rosterPageCount({ meta: { total: 0 } })).toBe(1);
      expect(rosterPageCount({ meta: { total: 250, per_page: 50 } })).toBe(5);
      expect(rosterPageCount({ meta: { total: 100000 } })).toBe(ROSTER_MAX_PAGES);
    });
  });

  describe('rosterDeadline', () => {
    it('is now plus the budget early in the run', () => {
      expect(rosterDeadline(1_000, 2_000)).toBe(10_000);
    });
    it('is the run cutoff when that comes first', () => {
      expect(rosterDeadline(0, 40_000)).toBe(45_000);
    });
    it('is null when too little time is left', () => {
      expect(rosterDeadline(0, 44_500)).toBeNull();
    });
  });
});


describe('an unplaced earner with figures is booked without a driver (owner, 02.12.2026)', () => {
  const day = '2026-10-14';
  const sent = (id: string, fare: number, uuid: string | null = null): UberDriverEarnings => ({
    externalDriverId: id, uberDriverUuid: uuid, name: 'N' + id, fareCents: fare, promotionCents: 0,
    tipsCents: 0, cashCents: 0, netOutstandingCents: 0, trips: 3, differenceCents: 0,
  });
  const money = { fareCents: 5000, promotionCents: 0, tipsCents: 150, cashCents: 1200 };
  const none = { fareCents: null, promotionCents: null, tipsCents: null, cashCents: null };
  const gone = (over: Record<string, unknown> = {}) => ({
    name: '  Former Driver ', uberDriverUuid: 'AB-12', trips: 67, ...money, ...over,
  });
  const linked = new Set(['1']);
  const book = { bookUnmatched: true };

  it('Reidey\'s older answer (no figures) is exactly the gap it was', () => {
    const plan = planDay(day, [sent('1', 1000)], [gone(none)], linked, book);
    expect(plan.rows.map((r) => r.external_driver_id)).toEqual(['1']);
    expect(plan.unmatched).toEqual([{ name: '  Former Driver ', trips: 67 }]);
    expect(plan.emptyOutcome).toBe('imported_with_gap');
    expect(plan.entries).toEqual(['1']);
  });

  it('the newer answer books rows under uber:<uuid> with Reidey\'s trimmed name and no driver', () => {
    const plan = planDay(day, [sent('1', 1000)], [gone()], linked, book);
    const own = plan.rows.filter((r) => r.external_driver_id === 'uber:ab-12');
    expect(own.map((r) => [r.type, r.amount, r.driver_name, r.trip_count])).toEqual([
      ['umsatz', '50.00', 'Former Driver', 67],
      ['trinkgeld', '1.50', 'Former Driver', null],
      ['bargeld', '12.00', 'Former Driver', null],
    ]);
    expect(own.every((r) => r.period_start === day && r.period_end === day && r.date === day)).toBe(true);
    expect(plan.rows.find((r) => r.external_driver_id === '1')?.driver_name).toBeUndefined();
    expect(plan.unmatched).toEqual([{ name: 'Former Driver', trips: 67, booked: true }]);
    expect(plan.entries).toEqual(['1', { key: 'uber:ab-12', name: 'Former Driver' }]);
    // Never placed: an unplaced earner is not an earner to link or create.
    expect(plan.unlinked).toEqual([]);
  });

  it('a day of only booked earners is not a gap', () => {
    expect(planDay(day, [], [gone()], linked, book).emptyOutcome).toBe('nothing_to_import');
    expect(planDay(day, [], [gone(), gone({ uberDriverUuid: null })], linked, book).emptyOutcome).toBe('imported_with_gap');
  });

  it('without a name or a usable uuid the money stays a gap; a name is never invented', () => {
    for (const over of [{ name: '   ' }, { uberDriverUuid: null }, { uberDriverUuid: 'a/b' }]) {
      const plan = planDay(day, [], [gone(over)], linked, book);
      expect(plan.rows, JSON.stringify(over)).toEqual([]);
      expect(plan.unmatched[0].booked, JSON.stringify(over)).toBeUndefined();
      expect(plan.emptyOutcome).toBe('imported_with_gap');
    }
  });

  it('a uuid listed twice, or carried by a placed driver too, is not booked', () => {
    expect(bookableUnmatched([gone(), gone({ uberDriverUuid: 'ab-12' })], [])).toEqual([]);
    expect(bookableUnmatched([gone()], [sent('7', 100, 'ab-12')])).toEqual([]);
    expect(bookableUnmatched([gone()], [sent('7', 100, 'other')])).toHaveLength(1);
  });

  it('a driver carries its uuid so the writer can take the earlier uber: rows along', () => {
    expect(reportedEntries([sent('1', 1, 'AB-12'), sent('2', 1)], [])).toEqual([
      { key: '1', uber_driver_uuid: 'ab-12' }, '2',
    ]);
    // Two driver ids with one uuid: neither carries it.
    expect(reportedEntries([sent('1', 1, 'x'), sent('2', 1, 'X')], [])).toEqual(['1', '2']);
  });

  it('a booked earner\'s negative cash is carried as skipped, like a driver\'s', () => {
    const plan = planDay(day, [], [gone({ cashCents: -500 })], linked, book);
    expect(plan.skipped).toEqual([{ externalDriverId: 'uber:ab-12', name: 'Former Driver', type: 'bargeld', cents: -500 }]);
    expect(plan.rows.some((r) => r.type === 'bargeld')).toBe(false);
    expect(plan.emptyOutcome).toBe('imported_with_gap');
  });

  it('the history rebuild leaves the option off and stages exactly what it did', () => {
    const plan = planDay(day, [sent('1', 1000, 'u')], [gone()], linked);
    expect(plan.rows.map((r) => r.external_driver_id)).toEqual(['1']);
    expect(plan.reported).toEqual(['1']);
    expect(plan.unmatched).toEqual([{ name: '  Former Driver ', trips: 67 }]);
  });

  it('unmatchedNotes marks only the earners it is told were booked', () => {
    expect(unmatchedNotes([gone(), gone({ uberDriverUuid: 'zz', name: 'Other' })], new Map([['uber:ab-12', 'Former Driver']])))
      .toEqual([{ name: 'Former Driver', trips: 67, booked: true }, { name: 'Other', trips: 67 }]);
  });
});
