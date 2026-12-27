import { describe, expect, it } from 'vitest';
import type { StructuredNote } from '../monatsplanungPhase3';
import { wallTimeToInstant } from '../fahrtenbuchImportParser';
import { chooseDays, planDriverMonth, raiseStopDays, type DriverMonthInputs, type DriverPlanConfig, type RequiredDay } from './driverMonthPlan';
import { createRng } from './rng';
import { blocksInSimulation, markNotesWithTypedRides, noteStops, noteVerdict, stopRunInto, noteTimeAnchors, vehicleBindings } from './simulationConstraints';

const SETTINGS = { timeZone: 'Europe/Berlin', operatingDayStartHour: 4 };
const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const CAR = 'cccccccc-0000-4000-8000-000000000001';
const CARS = [{ id: CAR, plate: 'XX-AB 100' }];
const PERIOD = { firstDay: '2026-09-01', lastDay: '2026-09-30' };

/** 140-168 EUR at 14 EUR/h: 10-12 h, so 660 minutes over 22 weekdays: only 11 days are worked. */
const FEW: DriverPlanConfig = {
  id: ID, name: 'Anna Beispiel', status: 'active', employmentType: 'employee', planningEnabled: true,
  allowedWeekdays: [1, 2, 3, 4, 5], workWindowStart: '08:00', workWindowEnd: '16:00', isFullDayAvailable: false,
  minSalary: 140, maxSalary: 168, hourlyRate: 14, salaryRatio: 0.45, targetSalary: 150, targetMonthlyHours: 160, maxMonthlyHours: 200,
};

const at = (day: string, hh: number, mm = 0): number => {
  const r = wallTimeToInstant({ year: +day.slice(0, 4), month: +day.slice(5, 7), day: +day.slice(8, 10), hour: hh, minute: mm, second: 0 });
  if (r.kind !== 'ok') throw new Error('no instant');
  return r.ms;
};

function note(over: Partial<StructuredNote> & { car_id?: string }): StructuredNote {
  return {
    id: 'n-1', driver_id: ID, note_type: 'kontrolle', note_text: '', note_planning_behavior: 'must_include_in_plan',
    is_full_day: false, start_date: '2026-09-09', end_date: '2026-09-09', note_date: null, start_time: '13:40', end_time: '13:50', ...over,
  } as StructuredNote;
}

function inputs(over: Partial<DriverMonthInputs> = {}): DriverMonthInputs {
  return { year: 2026, month: 9, settings: SETTINGS, notes: new Map(), uberActiveDays: new Map(), uberWeeklyOnly: new Set(), ...over };
}

const req = (over: Partial<RequiredDay>): RequiredDay => ({ noteId: 'n-1', days: ['2026-09-01'], fromMs: null, toMs: null, stop: false, ...over });
const requiredOf = (...r: RequiredDay[]) => new Map([[ID, r]]);
const dayOf = (p: ReturnType<typeof planDriverMonth>, d: string) => p.days.find(x => x.date === d)!;
const notesOf = (...n: StructuredNote[]) => new Map([[ID, n]]);

describe('must-include notes: the plan (owner, 26.12.2026)', () => {
  it('1 plan: a day the even choice skips is worked when a note needs it, and the minutes stay', () => {
    const base = planDriverMonth(FEW, inputs());
    expect(dayOf(base, '2026-09-01').plannedMinutes).toBe(0);
    const p = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: ['2026-09-01'] })) }));
    expect(dayOf(p, '2026-09-01').plannedMinutes).toBeGreaterThanOrEqual(60);
    expect(p.plannedMinutes).toBe(base.plannedMinutes);
    expect(p.days.filter(d => d.plannedMinutes > 0)).toHaveLength(base.days.filter(d => d.plannedMinutes > 0).length);
  });

  it('1 plan: no required day is exactly the plan it was', () => {
    expect(planDriverMonth(FEW, inputs({ requiredDays: new Map() }))).toEqual(planDriverMonth(FEW, inputs()));
    expect(chooseDays(22, 11, [])).toEqual(Array.from({ length: 11 }, (_, i) => Math.floor(((i + 0.5) * 22) / 11)));
  });

  // Mutation control: `needed` always false in `chooseDays`, then a note loses its only chosen day to the next one.
  it('1 plan: with as many days as notes every note keeps one, also a note over several days', () => {
    const rng = createRng(28);
    for (let round = 0; round < 500; round++) {
      const n = rng.int(3, 30);
      const groups = Array.from({ length: rng.int(1, Math.min(6, n)) }, () => {
        const first = rng.int(0, n - 1);
        return Array.from({ length: rng.int(1, Math.min(4, n - first)) }, (_, i) => first + i);
      });
      const chosen = chooseDays(n, rng.int(groups.length, n), groups);
      expect(new Set(chosen).size).toBe(chosen.length);
      expect(groups.filter(g => !g.some(i => chosen.includes(i)))).toEqual([]);
    }
  });

  it('1 plan: a note whose day only another note needs reports hours_too_few (stays unplanned)', () => {
    // 1 day worked of 22, two notes on two different days: only one can be kept.
    const one = { ...FEW, minSalary: 14, maxSalary: 14 };
    const p = planDriverMonth(one, inputs({ requiredDays: requiredOf(req({ noteId: 'a', days: ['2026-09-01'] }), req({ noteId: 'b', days: ['2026-09-30'] })) }));
    const worked = p.days.filter(d => d.plannedMinutes > 0).map(d => d.date);
    expect(worked.length).toBeLessThanOrEqual(1);
    expect(p.days.filter(d => d.status === 'not_needed').length).toBeGreaterThan(0);
  });

  it('2: the note weekday is closed for him and its time lies outside his window: a duty that day, holding the time', () => {
    const sat = '2026-09-05';
    expect(dayOf(planDriverMonth(FEW, inputs()), sat).status).toBe('weekday_not_allowed');
    const p = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: [sat], fromMs: at(sat, 18, 30), toMs: at(sat, 18, 30) })) }));
    const d = dayOf(p, sat);
    expect(d.status).toBe('planned');
    expect(d.windowEndMs!).toBeGreaterThanOrEqual(at(sat, 19, 30));
    expect(d.plannedMinutes).toBeGreaterThanOrEqual(60);
  });

  it('2: a range note opens no weekday', () => {
    const p = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: ['2026-09-05', '2026-09-06'] })) }));
    expect(dayOf(p, '2026-09-05').status).toBe('weekday_not_allowed');
  });

  it('3 plan: a short must-include stop (10 min) does not cut the day; a 5 h stop does', () => {
    const day = '2026-09-09';
    const short = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: [day], fromMs: at(day, 13, 40), toMs: at(day, 13, 50), stop: true })) }));
    expect(dayOf(short, day)).toMatchObject({ windowStartMs: at(day, 8), windowEndMs: at(day, 16) });
    const long = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: [day], fromMs: at(day, 8, 30), toMs: at(day, 13, 30), stop: true })) }));
    const d = dayOf(long, day);
    expect(d.windowStartMs!).toBeGreaterThanOrEqual(at(day, 13, 30));
    expect(d.windowEndMs!).toBeLessThanOrEqual(at(day, 16));
  });

  it('4: the same note without must-include keeps the 14.12.2026 block', () => {
    const neutral = note({ note_planning_behavior: 'neutral' });
    expect(blocksInSimulation(neutral)).toBe(true);
    expect(noteVerdict(ID, at('2026-09-09', 13, 41), at('2026-09-09', 13, 45), notesOf(neutral)).blocking?.id).toBe('n-1');
    const must = note({});
    expect(blocksInSimulation(must)).toBe(false);
    expect(noteVerdict(ID, at('2026-09-09', 13, 41), at('2026-09-09', 13, 45), notesOf(must)).blocking).toBeNull();
    const day = dayOf(planDriverMonth(FEW, inputs({ notes: notesOf(neutral) })), '2026-09-09');
    expect(day.blockingNote).toMatchObject({ id: 'n-1' });
  });

  it('5: a 5 h breakdown, must-include: the long stop is a stop of the note, a duty beside it', () => {
    const b = note({ note_type: 'breakdown', start_time: '08:30', end_time: '13:30' });
    const stops = noteStops(notesOf(b), CARS, PERIOD, SETTINGS);
    const s = stops.get(ID)!.get('2026-09-09')!;
    expect(s).toEqual([{ startMs: at('2026-09-09', 8, 30), endMs: at('2026-09-09', 13, 30), noteId: 'n-1', carId: null }]);
    const p = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: ['2026-09-09'], fromMs: s[0].startMs, toMs: s[0].endMs, stop: true })) }));
    expect(dayOf(p, '2026-09-09').plannedMinutes).toBeGreaterThanOrEqual(60);
  });

  it('6: start 06:00, end 03:00 on one date neither blocks nor steers, and still ties the day and car', () => {
    const odd = note({ note_type: 'accident', note_planning_behavior: 'neutral', start_time: '06:00', end_time: '03:00', car_id: CAR } as never);
    expect(blocksInSimulation(odd)).toBe(false);
    expect(noteVerdict(ID, at('2026-09-09', 9), at('2026-09-09', 12), notesOf(odd)).blocking).toBeNull();
    expect(noteStops(notesOf(odd), CARS, PERIOD, SETTINGS).size).toBe(0);
    const must = { ...odd, note_planning_behavior: 'must_include_in_plan' as const };
    expect(noteTimeAnchors(notesOf(must), CARS, PERIOD, SETTINGS).size).toBe(0);
    const b = vehicleBindings(notesOf(must), CARS, PERIOD, SETTINGS).bindings.get(ID)!.get('2026-09-09')!;
    expect(b.carId).toBe(CAR);
    expect(b.at).toBeUndefined();
  });

  it('6: the same times on an absence note still block', () => {
    const absence = note({ note_type: 'sick', note_planning_behavior: 'exclude_from_plan', start_time: '06:00', end_time: '03:00' });
    expect(blocksInSimulation(absence)).toBe(true);
  });

  it('7 plan: an absence note on the day still wins over a required day', () => {
    const sick = note({ id: 'n-sick', note_type: 'sick', note_planning_behavior: 'exclude_from_plan', is_full_day: true, start_time: null, end_time: null });
    const p = planDriverMonth(FEW, inputs({ notes: notesOf(sick), requiredDays: requiredOf(req({ days: ['2026-09-09'] })) }));
    expect(dayOf(p, '2026-09-09').status).toBe('absent');
  });

  it('a note with typed rides gives no stop, and a stop is no anchor', () => {
    expect(noteStops(notesOf(note({})), CARS, PERIOD, SETTINGS, new Set(['n-1'])).size).toBe(0);
    expect(noteTimeAnchors(notesOf(note({})), CARS, PERIOD, SETTINGS).size).toBe(0);
  });

  it('6: a day with a short stop gets room for 30 minutes each side from the other days; the month total is unchanged', () => {
    const dates = ['2026-09-01', '2026-09-03', '2026-09-07'];
    const stop = req({ days: ['2026-09-03'], fromMs: at('2026-09-03', 13, 40), toMs: at('2026-09-03', 13, 50), stop: true });
    const out = raiseStopDays([100, 60, 100], dates, [300, 300, 300], [stop]);
    expect(out[1]).toBe(70);
    expect(out.reduce((a, b) => a + b, 0)).toBe(260);
    expect(out.every(m => m >= 60)).toBe(true);
    // nothing to spare: unchanged (the placement reports it as partly met)
    expect(raiseStopDays([60, 60, 60], dates, [300, 300, 300], [stop])).toEqual([60, 60, 60]);
  });

  it('4: a long stop that leaves less than a shift does not make the day absent', () => {
    const day = '2026-09-09';
    const p = planDriverMonth(FEW, inputs({ requiredDays: requiredOf(req({ days: [day], fromMs: at(day, 8, 20), toMs: at(day, 15, 50), stop: true })) }));
    expect(dayOf(p, day).status).not.toBe('absent');
    expect(dayOf(p, day).windowStartMs).toBe(at(day, 7, 20)); // the window kept whole, widened by the note's own 60 minutes
  });

  it('9: a ride typed on one note may not run into the must-include stop of another note', () => {
    const stop = note({ id: 'n-stop' });
    const hit = stopRunInto(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), notesOf(stop), SETTINGS, 'n-typed');
    expect(hit).toBe('n-stop');
    expect(stopRunInto(ID, at('2026-09-09', 14, 0), at('2026-09-09', 15, 0), notesOf(stop), SETTINGS, 'n-typed')).toBeNull();
    expect(stopRunInto(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), notesOf(stop), SETTINGS, 'n-stop')).toBeNull(); // its own note
  });
});

describe('review of 26.12.2026, engine round 2 (points 3, 4, 8, 9)', () => {
  it('3: a must-include stopping note that carries typed rides still blocks its driver; without typed rides it does not', () => {
    const n = note({ id: 'n-typed' });
    expect(blocksInSimulation(n)).toBe(false);
    const marked = markNotesWithTypedRides(notesOf(n), new Set(['n-typed'])).get(ID)![0];
    expect(blocksInSimulation(marked)).toBe(true);
    // another note's typed ride inside the window is refused, the note's own is not
    const notes = markNotesWithTypedRides(notesOf(n), new Set(['n-typed']));
    expect(stopRunInto(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), notes, SETTINGS, 'n-other')).toBe('n-typed');
    expect(stopRunInto(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), notes, SETTINGS, 'n-typed')).toBeNull();
    expect(noteVerdict(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), notes).blocking?.id).toBe('n-typed');
    expect(noteVerdict(ID, at('2026-09-09', 13, 30), at('2026-09-09', 14, 0), new Map([[ID, [{ ...n, id: 'x' } as StructuredNote]]])).blocking).toBeFalsy();
  });

  it('4: a stopping note over several days with a time gives one stop per day', () => {
    const range = note({ id: 'n-range', start_date: '2026-09-09', end_date: '2026-09-11', start_time: '23:50', end_time: '00:20' });
    const days = noteStops(notesOf(range), CARS, PERIOD, SETTINGS).get(ID)!;
    expect([...days.keys()].sort()).toEqual(['2026-09-09', '2026-09-10', '2026-09-11']);
    expect(days.get('2026-09-10')![0]).toMatchObject({ startMs: at('2026-09-10', 23, 50), endMs: at('2026-09-11', 0, 20) });
    expect(stopRunInto(ID, at('2026-09-10', 23, 55), at('2026-09-11', 0, 5), notesOf(range), SETTINGS, 'n-other')).toBe('n-range');
  });

  it('8: a range of which one day lies in the month opens no closed weekday', () => {
    const sat = '2026-09-05';
    const cutRange = req({ days: [sat], oneDay: false, fromMs: null, toMs: null });
    expect(dayOf(planDriverMonth(FEW, inputs({ requiredDays: requiredOf(cutRange) })), sat).status).toBe('weekday_not_allowed');
    const single = req({ days: [sat], oneDay: true });
    expect(dayOf(planDriverMonth(FEW, inputs({ requiredDays: requiredOf(single) })), sat).status).toBe('planned');
  });

  it('9: the hour that exists twice takes the earlier instant', () => {
    const n = note({ id: 'n-dst', start_date: '2026-10-25', end_date: '2026-10-25', start_time: '02:30', end_time: '03:00' });
    const m = noteStops(notesOf(n), CARS, { firstDay: '2026-10-01', lastDay: '2026-10-31' }, SETTINGS).get(ID)!;
    const stop = [...m.values()][0][0];
    expect(stop.startMs).toBe(Date.parse('2026-10-25T02:30:00+02:00'));
  });
});


describe('a driver with few hours and a note\'s window (27.12.2026): fewer, longer days only when they hold the month', () => {
  // The windows' days hold at most 480 minutes here, so two windows of 8 hours keep 2 x 420 above the floor of their days.
  const termsOf = (minSalary: number, targetSalary: number, maxSalary: number): DriverPlanConfig => ({ ...FEW, minSalary, maxSalary, targetSalary });
  const window = (noteId: string, day: string) => req({ noteId, days: [day], fromMs: at(day, 8), toMs: at(day, 16) });
  const withWindows = () => inputs({ requiredDays: requiredOf(window('a', '2026-09-09'), window('b', '2026-09-23')) });
  const worked = (p: ReturnType<typeof planDriverMonth>) => p.days.filter(d => d.plannedMinutes > 0);

  // Mutation control: `windowReserve` answering 0 leaves days of about one hour, and both window days stay far below 480.
  it('17 hours (1020 minutes): three days hold the month, and both windows\' days get their 480', () => {
    const terms = termsOf(224, 238, 252);
    const base = planDriverMonth(terms, inputs());
    const p = planDriverMonth(terms, withWindows());
    expect(base.plannedMinutes).toBe(1020);
    expect(p.plannedMinutes).toBe(base.plannedMinutes);
    expect(worked(p).length).toBeLessThan(worked(base).length);
    expect(dayOf(p, '2026-09-09').plannedMinutes).toBe(480);
    expect(dayOf(p, '2026-09-23').plannedMinutes).toBe(480);
    expect(worked(p).every(d => d.plannedMinutes >= 60)).toBe(true);
  });

  // Mutation control: without `sum(longer) === sum(minutes)` two days of 480 are taken and the month loses 30 minutes.
  it('16.5 hours (990 minutes): two days of 480 cannot hold the month, so the days stay as they were and the month keeps its minutes', () => {
    const terms = termsOf(224, 231, 238);
    const base = planDriverMonth(terms, inputs());
    const p = planDriverMonth(terms, withWindows());
    expect(base.plannedMinutes).toBe(990);
    expect(p.plannedMinutes).toBe(base.plannedMinutes);
    expect(worked(p)).toHaveLength(worked(base).length);
  });
});
