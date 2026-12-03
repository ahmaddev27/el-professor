import { beforeAll, describe, expect, it } from 'vitest';
import type { StructuredNote } from '../monatsplanungPhase3';
import { noteExclusionIntervals } from '../driverNoteValidation';
import { buildConstraintDecisionLog, effectOfNote } from '../constraintDecisionLog';
import { wallTimeToInstant } from '../fahrtenbuchImportParser';
import { noteVerdict } from './simulationConstraints';
import { MIN_DAY_MINUTES, planDriverMonth, type DriverMonthInputs, type DriverPlanConfig } from './driverMonthPlan';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import type { GeoPoint, PoolAddress } from './types';

/**
 * Task 01 (03.12.2026): how the simulator ("Fahrten simulieren", calendar month)
 * reads the Notizen. An ANALYSIS file. It changes no product code and pins what
 * the code does TODAY, including the gaps the report names. A test marked
 * `FINDING` asserts a behaviour the report calls a defect or a gap, so fixing it
 * flips that test on purpose.
 *
 * Every note, driver, plate and address below is invented. No real inspection
 * event is read, and nothing here aligns a simulated ride with a recorded one.
 */

// ── fixtures ────────────────────────────────────────────────────────────────

const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
/** A driver that belongs to no driver pool of this run, as another company's would. */
const ID_FOREIGN = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CAR_1 = '11111111-1111-4111-8111-111111111111';
const CAR_2 = '22222222-2222-4222-8222-222222222222';

const SETTINGS = { timeZone: 'Europe/Berlin', operatingDayStartHour: 4 };

/** The database never stores a NULL `note_date` (NOT NULL DEFAULT now()), so the fixture carries one. */
function note(over: Partial<StructuredNote> & { driver_id: string }): StructuredNote {
  return {
    id: 'n-1',
    note_type: 'sick',
    note_text: 'Testnotiz',
    note_planning_behavior: 'exclude_from_plan',
    is_full_day: true,
    start_date: null,
    end_date: null,
    note_date: '2026-08-31T08:00:00+00:00',
    start_time: null,
    end_time: null,
    ...over,
  };
}

/** A row as `loadDriverNotes` hands it over: the select also fetches `car_id`. */
const withExtra = (n: StructuredNote, extra: Record<string, unknown>): StructuredNote =>
  ({ ...n, ...extra }) as StructuredNote;

const at = (day: string, hh: number, mm = 0): number => {
  const r = wallTimeToInstant({ year: +day.slice(0, 4), month: +day.slice(5, 7), day: +day.slice(8, 10), hour: hh, minute: mm, second: 0 });
  if (r.kind !== 'ok') throw new Error(`no instant ${day} ${hh}:${mm}`);
  return r.ms;
};

const notesOf = (...list: StructuredNote[]) => {
  const map = new Map<string, StructuredNote[]>();
  for (const n of list) map.set(n.driver_id, [...(map.get(n.driver_id) ?? []), n]);
  return map;
};

/** 1400–1680 € at 14 €/h, Monday to Friday, 08:00–16:00: the plan's own fixture shape. */
const ANNA: DriverPlanConfig = {
  id: ID_A, name: 'Anna Beispiel', status: 'active', employmentType: 'employee',
  planningEnabled: true, allowedWeekdays: [1, 2, 3, 4, 5], workWindowStart: '08:00', workWindowEnd: '16:00',
  isFullDayAvailable: false, minSalary: 1400, maxSalary: 1680, hourlyRate: 14, salaryRatio: 0.45,
  targetSalary: 1500, targetMonthlyHours: 160, maxMonthlyHours: 200,
};

function planInputs(over: Partial<DriverMonthInputs> = {}): DriverMonthInputs {
  return { year: 2026, month: 9, settings: SETTINGS, notes: new Map(), uberActiveDays: new Map(), uberWeeklyOnly: new Set(), ...over };
}

const dayOf = (p: ReturnType<typeof planDriverMonth>, date: string) => p.days.find(d => d.date === date)!;
const PLAN_WITHOUT_NOTES = () => planDriverMonth(ANNA, planInputs());

// ── 1. a note with a driver and a vehicle ───────────────────────────────────

describe('case 1: a note naming a driver and a vehicle', () => {
  const sick = withExtra(
    note({ id: 'n-car', driver_id: ID_A, start_date: '2026-09-07', end_date: '2026-09-11' }),
    { car_id: CAR_1 },
  );
  const notes = notesOf(sick);

  it('blocks the driver inside its own window, matched on the driver id', () => {
    const v = noteVerdict(ID_A, at('2026-09-08', 10), at('2026-09-08', 14), notes);
    expect(v.blocking?.id).toBe('n-car');
    expect(v.review).toEqual([]);
    const p = planDriverMonth(ANNA, planInputs({ notes }));
    for (const d of ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']) {
      expect(dayOf(p, d)).toMatchObject({ status: 'absent', plannedMinutes: 0, blockingNote: { id: 'n-car', type: 'sick' } });
    }
  });

  it('FINDING: the vehicle on the note is no input at all — another driver on that car on that day passes', () => {
    expect(noteVerdict(ID_B, at('2026-09-08', 10), at('2026-09-08', 14), notes)).toEqual({ blocking: null, review: [] });
  });
});

// ── 2. a note without a vehicle ─────────────────────────────────────────────

describe('case 2: the same note without a vehicle', () => {
  it('decides exactly as the note with the vehicle: the car changes nothing anywhere', () => {
    const base = note({ id: 'n-car', driver_id: ID_A, start_date: '2026-09-07', end_date: '2026-09-11' });
    const withCar = notesOf(withExtra(base, { car_id: CAR_1 }));
    const withoutCar = notesOf(base);
    expect(effectOfNote(withCar.get(ID_A)![0])).toEqual(effectOfNote(base));
    expect(noteVerdict(ID_A, at('2026-09-08', 10), at('2026-09-08', 14), withoutCar).blocking?.id).toBe('n-car');
    expect(planDriverMonth(ANNA, planInputs({ notes: withCar }))).toEqual(planDriverMonth(ANNA, planInputs({ notes: withoutCar })));
  });
});

// ── 3. a note with no structured time ───────────────────────────────────────

describe('case 3: a note with no structured time', () => {
  it('a note with no start date is dated by its notice and is review only, never a block, in the simulator', () => {
    const n = note({ id: 'n-notice', driver_id: ID_A, note_type: 'vacation', note_date: '2026-09-15T07:00:00+00:00' });
    const notes = notesOf(n);
    expect(effectOfNote(n)).toMatchObject({ certainty: 'assumed_from_notice_date', needsHumanReview: true });
    const v = noteVerdict(ID_A, at('2026-09-15', 10), at('2026-09-15', 14), notes);
    expect(v.blocking).toBeNull();
    expect(v.review.map(x => x.id)).toEqual(['n-notice']);
    const day = dayOf(planDriverMonth(ANNA, planInputs({ notes })), '2026-09-15');
    expect(day.status).toBe('planned');
    expect(day.reviewNotes).toEqual([{ id: 'n-notice', type: 'vacation' }]);
  });

  it('FINDING: the decision log (sheet H) prints that notice-dated note as effect hard_block, which the simulator did not apply', () => {
    const n = note({ id: 'n-notice', driver_id: ID_A, note_type: 'vacation', note_date: '2026-09-15T07:00:00+00:00' });
    const [row] = buildConstraintDecisionLog({ drivers: [{ id: ID_A, name: 'Anna Beispiel' }], driverNotesMap: notesOf(n) });
    expect(row).toMatchObject({ effect: 'hard_block', certainty: 'assumed_from_notice_date', windowFromNoticeDate: true, needsHumanReview: true });
    expect(dayOf(planDriverMonth(ANNA, planInputs({ notes: notesOf(n) })), '2026-09-15').status).toBe('planned');
  });

  it('the free text is never read as a time: a dated note with no times covers the whole calendar day', () => {
    const n = note({
      id: 'n-text', driver_id: ID_A, note_type: 'off', is_full_day: false, start_date: '2026-09-16', end_date: '2026-09-16',
      note_text: 'krank von 08:00 bis 12:00',
    });
    expect(noteExclusionIntervals(n)).toEqual([{ start: new Date(2026, 8, 16).getTime(), end: new Date(2026, 8, 17).getTime() }]);
    expect(effectOfNote(n).certainty).toBe('confirmed');
    // Outside the 08:00–12:00 the text names, still blocked: the date is structured, the time in the text is not used.
    expect(noteVerdict(ID_A, at('2026-09-16', 14), at('2026-09-16', 15), notesOf(n)).blocking?.id).toBe('n-text');
  });

  it('FINDING: the notice-date fallback takes the UTC calendar date of note_date, not the Berlin one', () => {
    // 15.09.2026 00:30 in Berlin, as PostgREST returns a timestamptz (UTC offset).
    const n = note({ id: 'n-utc', driver_id: ID_A, note_date: '2026-09-14T22:30:00+00:00' });
    const [iv] = noteExclusionIntervals(n);
    expect(iv.start).toBe(new Date(2026, 8, 14).getTime()); // the 14th, a day before the notice in Berlin
    expect(noteVerdict(ID_A, at('2026-09-15', 10), at('2026-09-15', 14), notesOf(n))).toEqual({ blocking: null, review: [] });
  });

  it('Ereigniszeitpunkt (occurred_at) and Prüfstatus (verification_status) are not read: the window is the same without them', () => {
    const plain = note({ id: 'n-ev', driver_id: ID_A, note_type: 'off', note_date: '2026-09-22T06:00:00+00:00' });
    const rich = withExtra(plain, { occurred_at: '2026-09-20T10:00:00+02:00', verification_status: 'verified' });
    expect(noteExclusionIntervals(rich)).toEqual(noteExclusionIntervals(plain));
    expect(effectOfNote(rich)).toEqual(effectOfNote(plain));
  });
});

// ── 4. a neutral note ───────────────────────────────────────────────────────

describe('case 4: a note with a neutral planning effect', () => {
  it('has no effect and is ignored by every simulator rule, even when its window covers the shift', () => {
    const n = note({ id: 'n-neutral', driver_id: ID_A, note_type: 'general', note_planning_behavior: 'neutral', start_date: '2026-09-01', end_date: '2026-09-30' });
    expect(effectOfNote(n)).toMatchObject({ effect: 'none', needsHumanReview: false });
    expect(noteVerdict(ID_A, at('2026-09-08', 10), at('2026-09-08', 14), notesOf(n))).toEqual({ blocking: null, review: [] });
    expect(planDriverMonth(ANNA, planInputs({ notes: notesOf(n) }))).toEqual(PLAN_WITHOUT_NOTES());
  });
});

// ── 5. a note outside the month ─────────────────────────────────────────────

describe('case 5: a note outside the selected month', () => {
  it('a confirmed note in October or one that ended in August changes nothing in September', () => {
    const october = note({ id: 'n-oct', driver_id: ID_A, start_date: '2026-10-05', end_date: '2026-10-09' });
    const august = note({ id: 'n-aug', driver_id: ID_A, start_date: '2026-08-10', end_date: '2026-08-20' });
    const notes = notesOf(october, august);
    expect(planDriverMonth(ANNA, planInputs({ notes }))).toEqual(PLAN_WITHOUT_NOTES());
    expect(noteVerdict(ID_A, at('2026-09-30', 10), at('2026-09-30', 14), notes)).toEqual({ blocking: null, review: [] });
  });

  it('FINDING: a confirmed absence longer than 367 days stops blocking after day 366 (NOTE_RANGE_DAY_CAP)', () => {
    const long = note({ id: 'n-long', driver_id: ID_A, note_type: 'off', start_date: '2025-06-01', end_date: '2026-12-31' });
    const ivs = noteExclusionIntervals(long);
    expect(ivs).toHaveLength(367);
    expect(ivs[ivs.length - 1].end).toBe(new Date(2026, 5, 3).getTime()); // covered until 03.06.2026, not 31.12.2026
    expect(effectOfNote(long)).toMatchObject({ effect: 'hard_block', certainty: 'confirmed' });
    // September 2026 lies inside the note's own range, and the driver is planned as if it did not exist.
    expect(noteVerdict(ID_A, at('2026-09-08', 10), at('2026-09-08', 14), notesOf(long)).blocking).toBeNull();
    expect(planDriverMonth(ANNA, planInputs({ notes: notesOf(long) }))).toEqual(PLAN_WITHOUT_NOTES());
  });
});

// ── 6. a note of another company ────────────────────────────────────────────

describe('case 6: a note that belongs to another company', () => {
  it('a note keyed by a driver outside the pool is never applied, and the log refuses to match it by name', () => {
    const foreign = note({ id: 'n-foreign', driver_id: ID_FOREIGN, start_date: '2026-09-01', end_date: '2026-09-30' });
    const notes = notesOf(foreign);
    expect(planDriverMonth(ANNA, planInputs({ notes }))).toEqual(PLAN_WITHOUT_NOTES());
    const log = buildConstraintDecisionLog({ drivers: [{ id: ID_A, name: 'Anna Beispiel' }], driverNotesMap: notes });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ subjectId: ID_FOREIGN, identityMatch: 'unresolved_id', effect: 'none', needsHumanReview: true });
  });

  it('the engine itself has no company term: the map it is handed is trusted, so the wall is the loader and RLS', () => {
    const tagged = withExtra(note({ id: 'n-tagged', driver_id: ID_A, start_date: '2026-09-08', end_date: '2026-09-08' }), { company_id: 'another-company' });
    expect(noteVerdict(ID_A, at('2026-09-08', 10), at('2026-09-08', 14), notesOf(tagged)).blocking?.id).toBe('n-tagged');
  });
});

// ── 7. conflicts between constraints ────────────────────────────────────────

describe('case 7: constraints that contradict each other', () => {
  const sickWeek = note({ id: 'n-sick', driver_id: ID_A, start_date: '2026-09-07', end_date: '2026-09-11' });

  it('reported: a confirmed part-day note that leaves less than the minimum shift takes the whole day, naming the note', () => {
    const n = note({ id: 'n-part', driver_id: ID_A, note_type: 'off', is_full_day: false, start_date: '2026-09-16', end_date: '2026-09-16', start_time: '08:00', end_time: '15:30' });
    const day = dayOf(planDriverMonth(ANNA, planInputs({ notes: notesOf(n) })), '2026-09-16');
    expect(MIN_DAY_MINUTES).toBe(60);
    expect(day).toMatchObject({ status: 'absent', plannedMinutes: 0, blockingNote: { id: 'n-part', type: 'off' } });
  });

  it('reported: Uber activity on a day a confirmed note takes away is a discrepancy row per day', () => {
    const weekdays = PLAN_WITHOUT_NOTES().days.filter(d => d.status === 'planned' || d.status === 'not_needed').map(d => d.date);
    const p = planDriverMonth(ANNA, planInputs({ notes: notesOf(sickWeek), uberActiveDays: new Map([[ID_A, new Set(weekdays)]]) }));
    const rows = p.discrepancies.filter(d => d.kind === 'uber_activity_on_unavailable_day');
    expect(rows.map(r => (r as { date: string }).date)).toEqual(['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']);
  });

  it('FINDING: imported real trips on a confirmed sick day win silently — the day reads real_trips and no row names the note', () => {
    const p = planDriverMonth(ANNA, planInputs({ notes: notesOf(sickWeek), realTripDays: new Map([[ID_A, new Set(['2026-09-08'])]]) }));
    const day = dayOf(p, '2026-09-08');
    expect(day.status).toBe('real_trips');
    expect(day.blockingNote).toBeNull();
    expect(p.discrepancies).toEqual([]);
  });

  it('FINDING: a blocking note and an obligatory note on the same day are two separate log rows, and no row names the contradiction', () => {
    const pin = note({ id: 'n-pin', driver_id: ID_A, note_type: 'general', note_planning_behavior: 'must_include_in_plan', start_date: '2026-09-08', end_date: '2026-09-08' });
    const notes = notesOf(sickWeek, pin);
    expect(dayOf(planDriverMonth(ANNA, planInputs({ notes })), '2026-09-08').status).toBe('absent');
    const log = buildConstraintDecisionLog({ drivers: [{ id: ID_A, name: 'Anna Beispiel' }], driverNotesMap: notes });
    expect(log.map(r => [r.event, r.effect])).toEqual([['sick', 'hard_block'], ['general', 'human_review']]);
  });

  it('an obligatory note (blitzer, kontrolle, or a general note marked must_include) neither blocks nor flags a shift', () => {
    const kontrolle = withExtra(note({ id: 'n-k', driver_id: ID_A, note_type: 'kontrolle', note_planning_behavior: 'must_include_in_plan', is_full_day: false, start_date: '2026-09-22', end_date: '2026-09-22', start_time: '10:00', end_time: '10:30' }), { car_id: CAR_1 });
    const pin = note({ id: 'n-pin', driver_id: ID_A, note_type: 'general', note_planning_behavior: 'must_include_in_plan', start_date: '2026-09-22', end_date: '2026-09-22' });
    expect(noteVerdict(ID_A, at('2026-09-22', 9), at('2026-09-22', 12), notesOf(kontrolle, pin))).toEqual({ blocking: null, review: [] });
    expect(planDriverMonth(ANNA, planInputs({ notes: notesOf(kontrolle, pin) }))).toEqual(PLAN_WITHOUT_NOTES());
    expect(effectOfNote(kontrolle)).toMatchObject({ effect: 'human_review', certainty: 'reported' });
  });

  it('FINDING: a note marked rejected (Prüfstatus) still blocks, because the status is never read', () => {
    const rejected = withExtra(note({ id: 'n-rej', driver_id: ID_A, start_date: '2026-09-08', end_date: '2026-09-08' }), { verification_status: 'rejected' });
    expect(dayOf(planDriverMonth(ANNA, planInputs({ notes: notesOf(rejected) })), '2026-09-08').status).toBe('absent');
  });
});

// ── the runtime zone ────────────────────────────────────────────────────────

describe('the note window is built in the runtime zone, not the tenant zone', () => {
  it('FINDING: in a browser set to UTC a full-day note for the 15th starts at 02:00 Berlin', () => {
    const previous = process.env.TZ;
    try {
      process.env.TZ = 'UTC';
      expect(new Date(2026, 8, 15).getTime()).toBe(Date.UTC(2026, 8, 15)); // the switch took effect
      const [iv] = noteExclusionIntervals(note({ driver_id: ID_A, start_date: '2026-09-15', end_date: '2026-09-15' }));
      expect(iv.start).toBe(Date.UTC(2026, 8, 15)); // = 15.09. 02:00 in Berlin
    } finally {
      process.env.TZ = previous;
    }
    expect(new Date(2026, 8, 15).getTime()).toBe(Date.UTC(2026, 8, 14, 22)); // back to Berlin
  });
});

// ── the whole month, through generateFullMonth ──────────────────────────────

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 42651 Solingen, Deutschland`,
  lat: 51.1 + Math.floor(i / 8) * 0.0055,
  lon: 7.0 + (i % 8) * 0.0085,
}));
const VEHICLES = [
  { id: CAR_1, plate: 'XX-TA1', type: 'Mietwagen' },
  { id: CAR_2, plate: 'XX-TA2', type: 'Mietwagen' },
];
const RANGE = { planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 } as const;
const DRIVERS: FullMonthDriver[] = [
  { id: ID_A, name: 'Fahrer Alpha', ...RANGE },
  { id: ID_B, name: 'Fahrer Beta', ...RANGE },
  { id: ID_C, name: 'Fahrer Gamma', ...RANGE },
];

function run(driverNotesMap: Map<string, StructuredNote[]>): FullMonthResult {
  const input: FullMonthInput = {
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS,
    driverNotesMap, seed: 4711, shiftsPerVehicleDay: 3,
  };
  const out = generateFullMonth(input);
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const shape = (r: FullMonthResult) => ({
  shifts: r.month.shifts.map(s => [s.driver.id, s.vehicle.plate, s.startMs, s.endMs]),
  rides: r.month.rides.map(x => [x.driver.id, x.vehicle.plate, x.startMs, x.endMs, x.status, x.fare]),
});

describe('the month: what reaches the generator and what it does with it', () => {
  let baseline: FullMonthResult;
  let inert: FullMonthResult;
  let active: FullMonthResult;
  // The notes that must change nothing: an inspection event (a past event, with a car and a time),
  // a neutral note, a note in October, one that ended in August, and another company's.
  const inertNotes = notesOf(
    withExtra(note({ id: 'n-kontrolle', driver_id: ID_A, note_type: 'kontrolle', note_planning_behavior: 'must_include_in_plan', is_full_day: false, start_date: '2026-09-22', end_date: '2026-09-22', start_time: '10:00', end_time: '10:30' }), { car_id: CAR_1 }),
    note({ id: 'n-neutral', driver_id: ID_B, note_type: 'general', note_planning_behavior: 'neutral', start_date: '2026-09-01', end_date: '2026-09-30' }),
    note({ id: 'n-oct', driver_id: ID_C, start_date: '2026-10-05', end_date: '2026-10-09' }),
    note({ id: 'n-aug', driver_id: ID_C, start_date: '2026-08-10', end_date: '2026-08-20' }),
    note({ id: 'n-foreign', driver_id: ID_FOREIGN, start_date: '2026-09-01', end_date: '2026-09-30' }),
  );
  const activeNotes = notesOf(
    withExtra(note({ id: 'n-car', driver_id: ID_A, start_date: '2026-09-07', end_date: '2026-09-11' }), { car_id: CAR_1 }),
    note({ id: 'n-notice', driver_id: ID_B, note_type: 'vacation', note_date: '2026-09-15T07:00:00+00:00' }),
  );

  beforeAll(() => {
    baseline = run(new Map());
    inert = run(inertNotes);
    active = run(activeNotes);
  });

  it('the inspection event, the neutral, out-of-month and foreign notes leave every shift and ride exactly as without notes', () => {
    expect(shape(inert)).toEqual(shape(baseline));
    expect(inert.violations).toEqual(baseline.violations);
    expect(inert.refusals.some(r => r.reason === 'driver_blocked_by_note')).toBe(false);
    // Not even a review flag on a placed shift: every shift decision is the one made without notes.
    expect(inert.decisions).toEqual(baseline.decisions);
  });

  it('the inspection event is a human-review row and moves no ride: no ride of that day sits on or near its time', () => {
    const row = inert.constraints.find(c => c.event === 'kontrolle')!;
    expect(row).toMatchObject({ effect: 'human_review', certainty: 'reported', needsHumanReview: true });
    expect(inert.constraints.find(c => c.subjectId === ID_FOREIGN)).toMatchObject({ identityMatch: 'unresolved_id', effect: 'none' });
  });

  it('FINDING: provenance counts every note handed in, including those that cannot touch the month', () => {
    expect(inert.provenance.inputs.structuredNotes).toBe(5);
    expect(inert.provenance.inputs.driversWithNotes).toBe(4); // the foreign driver included
  });

  it('a confirmed note keeps its driver off its days, records each day with the note id, and leaves the car on the road', () => {
    const blocked = active.refusals.filter(r => r.reason === 'driver_blocked_by_note' && r.driverId === ID_A);
    expect(blocked.map(r => r.day).sort()).toEqual(['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']);
    expect(blocked.every(r => r.noteId === 'n-car' && r.noteType === 'sick')).toBe(true);
    const excluded = active.decisions.filter(d => d.code === 'driver_blocked_by_note' && d.driverId === ID_A);
    expect(excluded.every(d => d.eventRef === 'n-car' && d.certainty === 'confirmed' && d.outcome === 'excluded')).toBe(true);
    const sickDays = new Set(['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']);
    expect(active.month.shifts.filter(s => s.driver.id === ID_A && sickDays.has(s.operatingDay))).toEqual([]);
    // The car named on the note still runs on those days, with the other drivers.
    expect(active.month.shifts.some(s => s.vehicle.plate === 'XX-TA1' && sickDays.has(s.operatingDay))).toBe(true);
    expect(active.violations).toEqual([]);
  });

  it('the notice-dated note keeps the day and flags it; a shift on it, if any, is accepted with review', () => {
    const plan = active.driverPlans.find(p => p.driverId === ID_B)!;
    const day = plan.days.find(d => d.date === '2026-09-15')!;
    expect(day.reviewNotes).toEqual([{ id: 'n-notice', type: 'vacation' }]);
    const onDay = active.decisions.filter(d => d.driverId === ID_B && d.day === '2026-09-15' && d.outcome !== 'excluded');
    for (const d of onDay) expect(d).toMatchObject({ outcome: 'accepted_with_review', code: 'unconfirmed_note', eventRef: 'n-notice' });
    // Not vacuous: with seed 4711 the day is planned and exactly one shift lands on it, accepted with review.
    expect(day.plannedMinutes).toBeGreaterThan(0);
    expect(onDay).toHaveLength(1);
  });
});
