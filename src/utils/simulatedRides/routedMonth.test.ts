import { describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });
import type { RouteBatchAnswer } from '../../../supabase/functions/_shared/travel-route-core';
import type { StructuredNote } from '../monatsplanungPhase3';
import type { TravelRouter } from '../travelRouting/prefetch';
import { CALENDAR_SHIFT_LIMITS, FULL_MONTH_GENERATOR_VERSION, generateFullMonth, validateFullMonth, type FullMonthInput } from './fullMonth';
import { DEFAULT_OPTIONS, validateRides } from './generator';
import { haversineKm } from './geo';
import { routeChecks, summariseRouteChecks } from './routeCheck';
import { CHECK_DRIVES_MAX, completeRouteChecks } from '../../lib/simulationRouting';
import { verifyMonth } from './monthVerification';
import { ESTIMATE_TRAVEL_MODEL, buildRoutedMatrix, matrixTravelModel, selectRoutingPairs, selectRoutingPoints, type TravelModel } from './travelModel';
import type { PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * A month built against a routing service (external audit round 4).
 *
 * The defect, reproduced: the auditor checked our month with a router that is
 * slower than the generator's straight-line model on short urban hops, and 60
 * gaps were too short. Here the "router" is a synthetic one — the line times
 * 1.4 at 15 km/h, slower than the estimate everywhere — so the same thing
 * happens on invented data: built with the estimate and checked with the
 * router, the month has warnings; built with the router, it has none.
 */
const BASE = { lat: 51.12, lon: 7.05 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '40210', city: 'Demostadt', center: BASE });

const slowRouter: TravelRouter = {
  route: async (pairs): Promise<RouteBatchAnswer> => ({
    ok: true,
    dataVersion: null,
    results: pairs.map(p => {
      const km = haversineKm(p.from, p.to) * 1.4;
      return { id: p.id, kind: 'route' as const, durationSeconds: (km / 15) * 3600 + 20, distanceMeters: km * 1000, snapMeters: [2, 2] as const };
    }),
  }),
};

const noSleep = { sleep: async () => {}, now: () => new Date('2026-10-29T10:00:00Z') };

async function routed(): Promise<{ model: TravelModel; pool: PoolAddress[] }> {
  const pool = selectRoutingPoints(POOL, POOL.length);
  const matrix = await buildRoutedMatrix([...pool, BASE], slowRouter, { ...noSleep, pairs: selectRoutingPairs(pool, BASE, { near: 48, spread: 24 }) });
  return { model: matrixTravelModel(matrix), pool };
}

const DRIVERS = [
  { id: '22222222-2222-4222-8222-222222222201', name: 'Fahrer 1', planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 },
  { id: '22222222-2222-4222-8222-222222222202', name: 'Fahrer 2', planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 },
  { id: '22222222-2222-4222-8222-222222222203', name: 'Fahrer 3', planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 },
];
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111101', plate: 'XX-TEST-1', type: 'Limousine', tuev_gueltig_bis: '2027-04-30' },
  { id: '11111111-1111-4111-8111-111111111102', plate: 'XX-TEST-2', type: 'Limousine', tuev_gueltig_bis: '2027-04-30' },
];

function input(over: Partial<FullMonthInput>): FullMonthInput {
  return {
    year: 2026, month: 10, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS,
    driverNotesMap: new Map(), seed: 20261029, settings: {}, ...over,
  };
}

function month(over: Partial<FullMonthInput>) {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(JSON.stringify(out.failure));
  return out.result;
}

describe('the route a gap must hold', () => {
  it('reproduces the audit: built with the estimate, checked with a slower router, gaps are too short', async () => {
    const { model, pool } = await routed();
    const built = month({ pool });
    const checked = summariseRouteChecks(routeChecks(built.month.rides, model));
    expect(checked.uniqueConflicts).toBeGreaterThan(0);
  });

  it('built with the router, every gap of every vehicle and every driver holds the routed drive', async () => {
    const { model, pool } = await routed();
    const raw = month({ pool, travel: model });
    expect(raw.violations).toEqual([]);
    // The matrix is sparse by design: only a pair across two shifts can be unrouted, and the page routes those before the check is read.
    expect(raw.routeSummary.byStatus.UNVERIFIABLE === 0 || raw.routeChecks.filter(c => c.status === 'UNVERIFIABLE').every(c => !c.sameShift)).toBe(true);
    const built = await completeRouteChecks(raw, model, { router: slowRouter, sleep: async () => {} });
    expect(built.routeSummary.byStatus.ROUTE_CONFLICT).toBe(0);
    expect(built.routeSummary.byStatus.UNVERIFIABLE).toBe(0);
    expect(built.routeSummary.byStatus.ESTIMATE_ONLY).toBe(0);
    expect(built.repositioningSummary.byStatus).toEqual({ ROUTE_VERIFIED: built.repositioning.length, ROUTE_CONFLICT: 0, UNVERIFIABLE: 0, ESTIMATE_ONLY: 0 });
    expect(built.routeSummary.checks).toBeGreaterThan(200);
    expect(built.provenance.travel).toEqual({ source: 'osrm', measured: true });
    expect(built.provenance.generatorVersion).toBe(FULL_MONTH_GENERATOR_VERSION);
  }, 30000);

  it('never uses a pair the router could not route', async () => {
    const pool = selectRoutingPoints(POOL, POOL.length);
    const cut = pool[10];
    const router: TravelRouter = {
      route: async pairs => {
        const answer = await slowRouter.route(pairs);
        if (!answer.ok) return answer;
        return {
          ...answer,
          results: answer.results.map((r, n) => {
            const p = pairs[n];
            const touches = [p.from, p.to].some(x => Math.abs(x.lat - cut.lat) < 1e-9 && Math.abs(x.lon - cut.lon) < 1e-9);
            return touches ? { id: r.id, kind: 'unavailable' as const, reason: 'no_route' as const } : r;
          }),
        };
      },
    };
    const model = matrixTravelModel(await buildRoutedMatrix([...pool, BASE], router, { ...noSleep, pairs: selectRoutingPairs(pool, BASE, { near: 48, spread: 24 }) }));
    const built = month({ pool, travel: model });
    const used = built.month.rides.filter(r => r.status === 'completed').flatMap(r => [r.pickup.label, r.dropoff.label]);
    expect(used).not.toContain(cut.label);
    expect(validateRides(built.month, BASE, model, DEFAULT_OPTIONS, CALENDAR_SHIFT_LIMITS)).toEqual([]);
  });

  it('a gap shorter than its route is caught by the validator, not only avoided by the builder', async () => {
    const { model, pool } = await routed();
    const built = month({ pool });
    // The estimate-built month, read with the router's model: the validator must object.
    expect(validateRides(built.month, BASE, model).some(v => v.includes('shorter than'))).toBe(true);
  });
});

describe('a month over a sparse matrix (12.12.2026)', () => {
  async function sparse(): Promise<{ model: TravelModel; pool: PoolAddress[] }> {
    const pool = selectRoutingPoints(POOL, POOL.length);
    const pairs = selectRoutingPairs(pool, BASE, { near: 48, spread: 24 });
    return { model: matrixTravelModel(await buildRoutedMatrix([...pool, BASE], slowRouter, { ...noSleep, pairs })), pool };
  }
  const counting = (inner: TravelRouter = slowRouter) => {
    const asked: string[] = [];
    const router: TravelRouter = { route: async pairs => { asked.push(...pairs.map(p => `${p.from.lat},${p.from.lon}>${p.to.lat},${p.to.lon}`)); return inner.route(pairs); } };
    return { router, asked };
  };

  it('holds every drive of a shift but not the drive between two shifts, and the completed check routes exactly those', async () => {
    const { model, pool } = await sparse();
    const built = month({ pool, travel: model });
    expect(built.violations).toEqual([]);
    const unrouted = built.routeChecks.filter(c => c.status === 'UNVERIFIABLE');
    expect(unrouted.length).toBeGreaterThan(0);
    expect(unrouted.every(c => !c.sameShift)).toBe(true);
    expect(built.routeSummary.byStatus.ROUTE_CONFLICT).toBe(0);

    const { router, asked } = counting();
    const checked = await completeRouteChecks(built, model, { router, sleep: async () => {} });
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked.length).toBeLessThanOrEqual(unrouted.length);
    expect(checked.routeSummary.byStatus).toEqual({ ROUTE_VERIFIED: checked.routeSummary.checks, ROUTE_CONFLICT: 0, UNVERIFIABLE: 0, ESTIMATE_ONLY: 0 });
    expect(checked.routeSummary.checks).toBe(built.routeSummary.checks);
    expect(verifyMonth(checked).checks.find(c => c.code === 'route_pairs')?.outcome).toBe('passed');
    expect(verifyMonth(built).checks.find(c => c.code === 'route_pairs')?.outcome).toBe('not_verified');
    // Nothing the generator decided moves.
    expect(checked.month).toBe(built.month);
    expect(checked.provenance).toBe(built.provenance);
    expect(checked.repositioning).toBe(built.repositioning);
    expect(checked.violations).toBe(built.violations);
  });

  it('asks nothing when the matrix already holds every drive, or the month is an estimate', async () => {
    // Zero address repeat (14.12.2026) draws a drive between two shifts that the sparse matrix never held, so the month is
    // completed once, as the page does, and kept; the point is that the same month, asked again, asks nothing more.
    const { model, pool } = await routed();
    const kept = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => { memory.set(k, v); } };
    const memory = new Map<string, string>();
    const raw = month({ pool, travel: model });
    const full = await completeRouteChecks(raw, model, { router: slowRouter, storage: kept, sleep: async () => {} });
    expect(full.routeSummary.byStatus.UNVERIFIABLE).toBe(0);
    const estimate = month({ pool });
    const { router, asked } = counting();
    expect(await completeRouteChecks(raw, model, { router, storage: kept })).toStrictEqual(full);
    expect(await completeRouteChecks(estimate, undefined, { router })).toBe(estimate);
    expect(await completeRouteChecks(estimate, ESTIMATE_TRAVEL_MODEL, { router })).toBe(estimate);
    expect(asked).toEqual([]);
  });

  const store = (initial: Record<string, string> = {}) => {
    const map = new Map(Object.entries(initial));
    return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, map };
  };
  const KEY = 'simulatedRides.checkDrives.v1';
  const at = (iso: string) => () => new Date(iso);

  it('keeps what it routed, so the same check asks nothing the second time and reads the same', async () => {
    const { model, pool } = await sparse();
    const built = month({ pool, travel: model });
    const storage = store();
    const first = counting();
    const once = await completeRouteChecks(built, model, { router: first.router, storage, now: at('2026-12-12T10:00:00Z'), sleep: async () => {} });
    expect(first.asked.length).toBeGreaterThan(0);
    expect(storage.map.has(KEY)).toBe(true);
    const second = counting();
    const twice = await completeRouteChecks(built, model, { router: second.router, storage, now: at('2026-12-20T10:00:00Z'), sleep: async () => {} });
    expect(second.asked).toEqual([]);
    expect(twice.routeChecks).toEqual(once.routeChecks);
    // Another month adds its own drives later; the 90 days still run from the first write.
    const other = counting();
    await completeRouteChecks(month({ pool, travel: model, seed: 7 }), model, { router: other.router, storage, now: at('2026-12-20T10:00:00Z'), sleep: async () => {} });
    expect(other.asked.length).toBeGreaterThan(0);
    const third = counting();
    await completeRouteChecks(built, model, { router: third.router, storage, now: at('2027-03-13T10:00:00Z'), sleep: async () => {} });
    expect(third.asked.length).toBe(first.asked.length);
  });

  it('keeps nothing of an answer with no route at all, so the next run asks again', async () => {
    const { model, pool } = await sparse();
    const built = month({ pool, travel: model });
    const storage = store();
    const down: TravelRouter = { route: async () => ({ ok: false, reason: 'function_unreachable' }) };
    await completeRouteChecks(built, model, { router: down, storage, sleep: async () => {} });
    expect(storage.map.has(KEY)).toBe(false);
  });

  it('past its size, the entry keeps only the month\'s own drives', async () => {
    const { model, pool } = await sparse();
    const built = month({ pool, travel: model });
    const legs = Object.fromEntries(Array.from({ length: CHECK_DRIVES_MAX }, (_, i) => [`0,${i}>1,${i}`, [60, 1]]));
    const storage = store({ [KEY]: JSON.stringify({ storedAt: '2026-12-01T10:00:00.000Z', value: { source: 'osrm', legs, failures: {} } }) });
    const { router, asked } = counting();
    await completeRouteChecks(built, model, { router, storage, now: at('2026-12-12T10:00:00Z'), sleep: async () => {} });
    const kept = JSON.parse(storage.map.get(KEY)!);
    expect(Object.keys(kept.value.legs).length).toBe(asked.length);
    expect(kept.storedAt).toBe('2026-12-12T10:00:00.000Z');
  });

  it('a drive the service cannot answer stays UNVERIFIABLE, never a pass', async () => {
    const { model, pool } = await sparse();
    const built = month({ pool, travel: model });
    const down: TravelRouter = { route: async () => ({ ok: false, reason: 'function_unreachable' }) };
    const checked = await completeRouteChecks(built, model, { router: down, sleep: async () => {} });
    expect(checked.routeSummary.byStatus.UNVERIFIABLE).toBe(built.routeSummary.byStatus.UNVERIFIABLE);
    expect(verifyMonth(checked).checks.find(c => c.code === 'route_pairs')?.outcome).toBe('not_verified');
  });
});

describe('what a note and a vehicle fact do to a simulated shift', () => {
  const confirmedSick: StructuredNote = {
    id: 'note-confirmed', driver_id: DRIVERS[0].id, note_type: 'sick', note_text: 'krank',
    note_planning_behavior: 'exclude_from_plan', is_full_day: true,
    start_date: '2026-10-05', end_date: '2026-10-11', note_date: '2026-10-04T08:00:00.000Z', start_time: null, end_time: null,
  };
  const assumedSick: StructuredNote = {
    ...confirmedSick, id: 'note-assumed', start_date: null, end_date: null, note_date: '2026-10-20T08:00:00.000Z',
  };

  it('keeps a driver out of every window his confirmed note covers', () => {
    const built = month({ driverNotesMap: new Map([[DRIVERS[0].id, [confirmedSick]]]) });
    const inside = built.month.shifts.filter(s => s.driver.id === DRIVERS[0].id && s.operatingDay >= '2026-10-05' && s.operatingDay <= '2026-10-11');
    expect(inside).toEqual([]);
    expect(built.decisions.some(d => d.outcome === 'excluded' && d.code === 'driver_blocked_by_note' && d.eventRef === 'note-confirmed')).toBe(true);
    expect(built.violations).toEqual([]);
  });

  it('lets a shift run past a note whose window is only the notice date, and says so on its decision', () => {
    const solo = [DRIVERS[0]];
    // Seed 1 since the duty-length variance of 4.16.0 (20.12.2026; was 2), not the file's: whether the duty on the notice day overlaps the note's window is the draw
    // of its start, and the per-ISO-week length variance moved which seeds land late that day. Seed 1 overlaps under 4.16.0 (so do most others; seed 2 no longer does).
    const built = month({ seed: 1, drivers: solo, vehicles: [VEHICLES[0]], driverNotesMap: new Map([[DRIVERS[0].id, [assumedSick]]]) });
    const onThatDay = built.month.shifts.filter(s => s.operatingDay === '2026-10-20');
    expect(onThatDay.length).toBeGreaterThan(0);
    const decision = built.decisions.find(d => d.day === '2026-10-20' && d.outcome !== 'excluded');
    expect(decision?.outcome).toBe('accepted_with_review');
    expect(decision?.eventRef).toBe('note-assumed');
    expect(decision?.certainty).toBe('assumed_from_notice_date');
  });

  it('keeps a vehicle off the road from the day after its TÜV expired', () => {
    const expiring = [{ ...VEHICLES[0] }, { ...VEHICLES[1], tuev_gueltig_bis: '2026-10-15' }];
    const built = month({ vehicles: expiring });
    const late = built.month.shifts.filter(s => s.vehicle.plate === 'XX-TEST-2' && s.operatingDay > '2026-10-15');
    expect(late).toEqual([]);
    expect(built.month.shifts.some(s => s.vehicle.plate === 'XX-TEST-2' && s.operatingDay <= '2026-10-15')).toBe(true);
    const offDays = new Set(built.decisions.filter(d => d.code === 'vehicle_tuev_expired').map(d => d.day));
    expect(offDays.size).toBe(16);
    expect(built.violations).toEqual([]);
  });

  it('a TÜV shift that slipped through is caught by the validator', () => {
    const built = month({});
    const after = validateFullMonth(built.month, built.period, new Map(), built.provenance.settings, [
      { ...VEHICLES[0], tuev_gueltig_bis: '2026-10-01' },
    ]);
    expect(after.some(v => v.includes('after its TÜV expired'))).toBe(true);
  });
});

describe('cancelled orders', () => {
  it('a cancellation carries no fare and no fee unless the tenant charges one', () => {
    const built = month({ options: { cancellationShare: 0.2 } });
    const cancelled = built.month.rides.filter(r => r.status === 'cancelled');
    expect(cancelled.length).toBeGreaterThan(0);
    expect(cancelled.every(r => r.fare === 0)).toBe(true);
    expect(built.revenue.cancelledFeeCents).toBe(0);
    const charged = month({ options: { cancellationShare: 0.2 }, settings: { cancellationFeeEnabled: true } });
    expect(charged.revenue.cancelledFeeCents).toBe(charged.revenue.counts.cancelled * 600);
  });

  it('the estimate is still the default, and says it is an estimate', () => {
    const built = month({});
    expect(built.provenance.travel).toEqual({ source: ESTIMATE_TRAVEL_MODEL.source, measured: false });
  });
});
