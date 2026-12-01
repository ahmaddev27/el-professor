import { describe, expect, it } from 'vitest';
import { cancellationFeeOf, countRevenue } from './revenue';
import { DEFAULT_SIMULATION_TENANT_SETTINGS, type SimulationTenantSettings } from './tenantSettings';
import type { SimRide, SimRideStatus } from './types';

const ADDR = { label: 'Teststraße 1, 42651 Solingen, Deutschland', lat: 51.17, lon: 7.07 };

let counter = 0;
function ride(status: SimRideStatus, over: Partial<SimRide> = {}): SimRide {
  counter += 1;
  return {
    shiftId: `S${counter}`,
    vehicle: { plate: 'XX-TEST1', type: 'Mietwagen' },
    driver: { name: 'Test Fahrer', id: '00000000-0000-4000-8000-000000000001' },
    status,
    orderReceivedMs: 1_000 * counter,
    orderTransmittedMs: 1_000 * counter,
    plannedPickupMs: null,
    startMs: status === 'completed' ? 1_000 * counter : null,
    endMs: status === 'completed' ? 1_000 * counter + 600_000 : null,
    vehiclePosition: ADDR,
    pickup: ADDR,
    dropoff: ADDR,
    fare: 0,
    tip: 0,
    km: 0,
    payment: 'App',
    prebooked: false,
    ...over,
  };
}

const completed = (fare: number, tip = 0, km = 0, payment: 'App' | 'Bar' = 'App') =>
  ride('completed', { fare, tip, km, payment });
const cancelled = (sheetFare = 0) => ride('cancelled', { fare: sheetFare });

const S = (over: Partial<SimulationTenantSettings> = {}): SimulationTenantSettings => ({
  ...DEFAULT_SIMULATION_TENANT_SETTINGS,
  ...over,
});

describe('status buckets are disjoint', () => {
  it('a completed ride earns fare and tip and never a fee', () => {
    const r = countRevenue([completed(12.5, 1.5, 4.2)], S());
    expect(r).toMatchObject({ fareCents: 1250, tipCents: 150, cancelledFeeCents: 0, km: 4.2 });
    expect(r.counts).toEqual({ completed: 1, cancelled: 0, total: 1 });
  });

  it('a cancelled ride earns no fee by default', () => {
    const r = countRevenue([cancelled(6)], S());
    expect(r).toMatchObject({ fareCents: 0, tipCents: 0, cancelledFeeCents: 0 });
    expect(r.counts.cancelled).toBe(1);
  });

  it('a mixed month adds each bucket exactly once', () => {
    const r = countRevenue([completed(10), completed(20, 2, 3, 'Bar'), cancelled(6)], S());
    expect(r.fareCents).toBe(3000);
    expect(r.appFareCents).toBe(1000);
    expect(r.cashFareCents).toBe(2000);
    expect(r.tipCents).toBe(200);
    expect(r.counts).toEqual({ completed: 2, cancelled: 1, total: 3 });
  });
});

describe('the cancellation fee', () => {
  it('is off by default', () => {
    expect(DEFAULT_SIMULATION_TENANT_SETTINGS.cancellationFeeEnabled).toBe(false);
    expect(cancellationFeeOf(cancelled(), S())).toBeNull();
  });

  it('is the company setting, in cancelledFeeCents', () => {
    const s = S({ cancellationFeeEnabled: true, cancellationFeeCents: 600 });
    expect(countRevenue([cancelled(), cancelled()], s).cancelledFeeCents).toBe(1200);
  });
});

describe('cancelledSheetFareCents', () => {
  const rides = [completed(10), cancelled(6), cancelled(7.2)];

  it('is reported but is not in the fare', () => {
    const r = countRevenue(rides, S());
    expect(r.cancelledSheetFareCents).toBe(1320);
    expect(r.fareCents).toBe(1000);
  });

  it('is added to no other figure, with or without the company cancellation fee', () => {
    for (const charge of [false, true]) {
      const r = countRevenue(rides, S({ cancellationFeeEnabled: charge }));
      expect(r.cancelledSheetFareCents).toBe(1320);
      expect(r.fareCents).toBe(1000);
      expect(r.cancelledFeeCents).toBe(charge ? 1200 : 0);
    }
  });
});

describe('unreadable figures', () => {
  it.each([
    ['NaN', NaN, 'unreadable_amount'],
    ['Infinity', Infinity, 'unreadable_amount'],
    ['-12.5', -12.5, 'negative_amount'],
    ['12.345', 12.345, 'unreadable_amount'],
  ])('a fare of %s is a finding and is left out, not counted as zero', (text, fare, code) => {
    const r = countRevenue([completed(fare), completed(10)], S());
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]).toMatchObject({ field: 'fare', code, value: text, status: 'completed' });
    expect(r.fareCents).toBe(1000);
    expect(r.appFareCents).toBe(1000);
    // The ride is still an order received, so it stays in the count.
    expect(r.counts.completed).toBe(2);
  });

  it('a bad tip and a bad distance are reported on their own fields', () => {
    const r = countRevenue([completed(10, NaN, Infinity)], S());
    expect(r.findings.map(f => [f.field, f.code, f.value])).toEqual([
      ['tip', 'unreadable_amount', 'NaN'],
      ['km', 'unreadable_amount', 'Infinity'],
    ]);
    expect(r.fareCents).toBe(1000);
    expect(r.tipCents).toBe(0);
  });

  it('a cancellation fee that is not whole cents or is negative is a finding and is not counted', () => {
    const on = { cancellationFeeEnabled: true };
    const frac = countRevenue([cancelled()], S({ ...on, cancellationFeeCents: 5.5 }));
    expect(frac.findings.map(f => f.code)).toEqual(['fee_not_whole_cents']);
    expect(frac.cancelledFeeCents).toBe(0);
    const neg = countRevenue([cancelled()], S({ ...on, cancellationFeeCents: -100 }));
    expect(neg.findings.map(f => f.code)).toEqual(['negative_amount']);
    expect(neg.cancelledFeeCents).toBe(0);
  });
});

describe('an empty month', () => {
  it('is all zeros with no findings', () => {
    const r = countRevenue([], S());
    expect(r.counts).toEqual({ completed: 0, cancelled: 0, total: 0 });
    expect(r).toMatchObject({
      fareCents: 0, tipCents: 0, cancelledFeeCents: 0,
      cancelledSheetFareCents: 0, appFareCents: 0, cashFareCents: 0, km: 0,
    });
    expect(r.findings).toEqual([]);
  });

  it('does not share state between calls', () => {
    countRevenue([completed(10), cancelled()], S());
    expect(countRevenue([], S()).counts.total).toBe(0);
  });
});
