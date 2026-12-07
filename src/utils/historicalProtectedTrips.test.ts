/**
 * Protected trips (geschützte Fahrten) in the historical wizards: the guards
 * every mover goes through, the loader's stamp, and the refusal of a plan that
 * names a protected trip.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - `blockHoldsProtectedTrip` reads only the marker, not the rides
 *    → "a block holds a protected trip through its marker or any ride"
 *  - `planProtectedTripIds` reads only the shift map
 *    → "names the protected trips either map would change, once and sorted"
 *  - `stampProtectedTrips` stamps a cancelled trip too
 *    → "stamps a linked trip with its original driver, never a cancelled or simulated one"
 *  - `protectedCellUnchanged` ignores the formatted text `w`
 *    → "a patched cell is a changed cell, its formatted text included"
 */
import { describe, expect, it } from 'vitest';
import {
  assertPlanSparesProtectedTrips,
  blockHoldsProtectedTrip,
  isProtectedRide,
  planProtectedTripIds,
  protectedCellUnchanged,
  protectedTripIds,
  ProtectedTripPlanError,
  withoutProtectedBlocks,
} from './historicalProtectedTrips';
import { stampProtectedTrips, type ProtectedTripLink } from './protectedTrips';

const link = (tripId: string): ProtectedTripLink => ({
  tripId,
  noteId: `n-${tripId}`,
  noteType: 'krankheit',
  noteDriverId: 'd1',
  noteVerificationStatus: null,
} as unknown as ProtectedTripLink);

describe('isProtectedRide and blockHoldsProtectedTrip', () => {
  it('a ride is protected when the stamp is present, a null driver included', () => {
    expect(isProtectedRide({ protectedOriginalDriverId: 'd1' })).toBe(true);
    expect(isProtectedRide({ protectedOriginalDriverId: null })).toBe(true);
    expect(isProtectedRide({})).toBe(false);
    expect(isProtectedRide(null)).toBe(false);
  });

  it('a block holds a protected trip through its marker or any ride', () => {
    expect(blockHoldsProtectedTrip({ protected: { originalDriverId: 'd1' }, rides: [] })).toBe(true);
    expect(blockHoldsProtectedTrip({ rides: [{}, { protectedOriginalDriverId: null }] })).toBe(true);
    expect(blockHoldsProtectedTrip({ rides: [{}, {}] })).toBe(false);
    expect(blockHoldsProtectedTrip({})).toBe(false);
  });

  it('withoutProtectedBlocks keeps every other block, in order', () => {
    const a = { id: 'a', rides: [{}] };
    const b = { id: 'b', rides: [{ protectedOriginalDriverId: 'd1' }] };
    const c = { id: 'c', rides: [{}] };
    expect(withoutProtectedBlocks([a, b, c]).map(x => x.id)).toEqual(['a', 'c']);
  });
});

describe('the plan refusal', () => {
  const trips = [
    { id: 't1' },
    { id: 't2', protectedOriginalDriverId: 'd1' },
    { id: 't3', protectedOriginalDriverId: null },
  ];

  it('protectedTripIds names the stamped trips only', () => {
    expect([...protectedTripIds(trips)].sort()).toEqual(['t2', 't3']);
    expect(protectedTripIds(null).size).toBe(0);
  });

  it('names the protected trips either map would change, once and sorted', () => {
    expect(planProtectedTripIds(trips, [['t3', {}], ['t1', {}]], [['t2', 'X'], ['t3', 'Y']])).toEqual(['t2', 't3']);
    expect(planProtectedTripIds(trips, [], [['t2', 'X']])).toEqual(['t2']);
    expect(planProtectedTripIds(trips, [['t1', {}]], [['t1', 'X']])).toEqual([]);
  });

  it('refuses a saved plan with the way out, and a live plan without it', () => {
    let saved: unknown;
    try { assertPlanSparesProtectedTrips(trips, [['t2', {}]], [], 'saved'); } catch (e) { saved = e; }
    expect(saved).toBeInstanceOf(ProtectedTripPlanError);
    expect(saved).toMatchObject({
      messageKey: 'engine.hwh.protected.savedPlanRefused',
      messageVars: { count: 1 },
      tripIds: ['t2'],
      message: 'Dieser gespeicherte Plan ändert 1 geschützte Fahrt(en) (Fahrten zur Notiz). Es wurde keine Datei erstellt. '
        + 'Entfernen Sie die Verknüpfung auf der Seite Notizen oder planen Sie den Monat neu.',
    });

    let live: unknown;
    try { assertPlanSparesProtectedTrips(trips, [], [['t3', 'X'], ['t2', 'Y']], 'live'); } catch (e) { live = e; }
    expect(live).toMatchObject({ messageKey: 'engine.hwh.protected.planRefused', messageVars: { count: 2 } });
  });

  it('control: a plan that names no protected trip passes', () => {
    expect(() => assertPlanSparesProtectedTrips(trips, [['t1', {}]], [['t1', 'X']], 'saved')).not.toThrow();
    expect(() => assertPlanSparesProtectedTrips([{ id: 't1' }], [['t1', {}]], [], 'live')).not.toThrow();
  });
});

describe('stampProtectedTrips (the loaders’ stamp)', () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, original_driver_id: `drv-${id}` as string | null, is_canceled: false, is_simulated: false, ...over,
  });

  it('stamps a linked trip with its original driver, never a cancelled or simulated one', () => {
    const index = new Map([['t1', [link('t1')]], ['t2', [link('t2')]], ['t3', [link('t3')]], ['t4', [link('t4')]]]);
    const out = stampProtectedTrips([
      row('t1'), row('t2', { is_canceled: true }), row('t3', { is_simulated: true }), row('t4', { original_driver_id: null }), row('t5'),
    ], index);
    expect(out.map(t => ('protectedOriginalDriverId' in t ? t.protectedOriginalDriverId : 'none'))).toEqual([
      'drv-t1', 'none', 'none', null, 'none',
    ]);
  });

  it('control: without links every trip comes back as the same object', () => {
    const trips = [row('t1'), row('t2')];
    const out = stampProtectedTrips(trips, new Map());
    expect(out[0]).toBe(trips[0]);
    expect(out[1]).toBe(trips[1]);
  });
});

describe('protectedCellUnchanged', () => {
  it('a cloned cell is unchanged, an absent source is an empty cell', () => {
    const src = { t: 's', v: 'Fahrer A', w: 'Fahrer A' };
    expect(protectedCellUnchanged(src, { ...src })).toBe(true);
    expect(protectedCellUnchanged(undefined, { t: 'z' })).toBe(true);
  });

  it('a patched cell is a changed cell, its formatted text included', () => {
    const src = { t: 's', v: 'Fahrer A', w: 'Fahrer A' };
    expect(protectedCellUnchanged(src, { t: 's', v: 'Inhaber' })).toBe(false);
    expect(protectedCellUnchanged(src, { t: 's', v: 'Fahrer A' })).toBe(false);
    expect(protectedCellUnchanged({ t: 'n', v: 41.47 }, { t: 's', v: 41.47 })).toBe(false);
    expect(protectedCellUnchanged(undefined, { t: 's', v: '' })).toBe(false);
  });
});
