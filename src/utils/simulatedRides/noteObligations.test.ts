import { describe, expect, it } from 'vitest';
import {
  BOUND_CAR_CAUSE, CAPACITY_CAUSE, DAY_STATUS_CAUSE, NOTE_OBLIGATION_CAUSE_TEXT, NOT_PLANNED_CAUSE,
  compareObligations, noteObligationKeys, obligationNeedsAction, obligationOutcome,
  type NoteObligation, type ObligationFacts,
} from './noteObligations';

const none: ObligationFacts = {
  realRides: 0, typedRides: { total: 0, placed: 0 }, duty: null, carMet: true, timeMet: true, cause: null,
};
const duty = { plate: 'XX-AB 1', startMs: 0, endMs: 3_600_000 };

describe('obligationOutcome', () => {
  it('puts real rides first, whatever else holds', () => {
    expect(obligationOutcome({ ...none, realRides: 1, duty, typedRides: { total: 2, placed: 2 } })).toEqual({ outcome: 'real_rides', cause: null });
  });

  it('reads typed rides before a duty', () => {
    expect(obligationOutcome({ ...none, typedRides: { total: 2, placed: 2 }, duty })).toEqual({ outcome: 'typed_rides', cause: null });
    expect(obligationOutcome({ ...none, typedRides: { total: 2, placed: 1 } })).toEqual({ outcome: 'partly', cause: 'typed_rides_not_placed' });
    expect(obligationOutcome({ ...none, typedRides: { total: 2, placed: 0 } })).toEqual({ outcome: 'missing', cause: 'typed_rides_not_placed' });
  });

  it('calls a duty on the car that holds the time simulated, and anything less partly', () => {
    expect(obligationOutcome({ ...none, duty })).toEqual({ outcome: 'simulated', cause: null });
    expect(obligationOutcome({ ...none, duty, timeMet: false })).toEqual({ outcome: 'partly', cause: 'time_not_met' });
    expect(obligationOutcome({ ...none, duty, carMet: false })).toEqual({ outcome: 'partly', cause: 'other_car' });
    expect(obligationOutcome({ ...none, duty, carMet: false, cause: 'car_taken' })).toEqual({ outcome: 'partly', cause: 'car_taken' });
  });

  it('calls no duty missing, with the recorded cause or the honest fallback', () => {
    expect(obligationOutcome({ ...none, cause: 'absent' })).toEqual({ outcome: 'missing', cause: 'absent' });
    expect(obligationOutcome(none)).toEqual({ outcome: 'missing', cause: 'not_placed' });
  });
});

describe('the cause tables', () => {
  it('give every cause a German sentence and a next step', () => {
    for (const [cause, entry] of Object.entries(NOTE_OBLIGATION_CAUSE_TEXT)) {
      expect(entry.text.trim(), cause).not.toBe('');
      expect(entry.nextStep.trim(), cause).not.toBe('');
      expect(entry.text + entry.nextStep, cause).not.toMatch(/_|\b[a-z]+_[a-z]+\b/);
    }
  });

  it('map every engine code onto a cause the text table names', () => {
    const texts = new Set(Object.keys(NOTE_OBLIGATION_CAUSE_TEXT));
    for (const table of [DAY_STATUS_CAUSE, NOT_PLANNED_CAUSE, CAPACITY_CAUSE, BOUND_CAR_CAUSE]) {
      for (const cause of Object.values(table)) if (cause !== null) expect(texts.has(cause), String(cause)).toBe(true);
    }
    expect(DAY_STATUS_CAUSE.planned).toBeNull();
    expect(DAY_STATUS_CAUSE.real_trips).toBeNull();
    expect(CAPACITY_CAUSE.driver_has_real_trips).toBeNull();
  });

  it('builds the screen keys from the cause', () => {
    expect(noteObligationKeys('car_taken')).toEqual({
      messageKey: 'simrides.cal.obligation.cause.car_taken',
      nextStepKey: 'simrides.cal.obligation.next.car_taken',
    });
  });
});

function obligation(over: Partial<NoteObligation>): NoteObligation {
  return {
    noteId: 'n1', noteType: 'kontrolle', driverId: 'd1', driverName: 'Fahrer A', days: ['2026-11-28'],
    plate: null, time: null, timeContradictory: false, outcome: 'simulated', cause: null, duty: null, realRides: 0, realWindow: null,
    ...over,
  };
}

describe('order and action', () => {
  it('sorts by day, then driver name, then note id', () => {
    const list = [
      obligation({ noteId: 'n3', days: ['2026-11-29'], driverName: 'Fahrer A' }),
      obligation({ noteId: 'n2', days: ['2026-11-28'], driverName: 'Fahrer B' }),
      obligation({ noteId: 'n9', days: ['2026-11-28'], driverName: 'Fahrer A' }),
      obligation({ noteId: 'n1', days: ['2026-11-28'], driverName: 'Fahrer A' }),
    ];
    expect([...list].sort(compareObligations).map(o => o.noteId)).toEqual(['n1', 'n9', 'n2', 'n3']);
  });

  it('asks for action on missing, partly and a contradictory time only', () => {
    expect(obligationNeedsAction(obligation({ outcome: 'missing' }))).toBe(true);
    expect(obligationNeedsAction(obligation({ outcome: 'partly' }))).toBe(true);
    expect(obligationNeedsAction(obligation({ outcome: 'real_rides', timeContradictory: true }))).toBe(true);
    expect(obligationNeedsAction(obligation({ outcome: 'real_rides' }))).toBe(false);
    expect(obligationNeedsAction(obligation({ outcome: 'typed_rides' }))).toBe(false);
  });
});
