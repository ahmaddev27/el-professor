import { describe, expect, it } from 'vitest';
import { grossUpCents } from './grossUp';

/**
 * The owner's rule of 13.12.2026: Uber reports what reached the company (the
 * net), and the simulated Fahrtenbuch shows what the customer paid (the gross).
 * Uber's commission is a share OF THE GROSS, so gross = net / (1 - r). His own
 * example: the customer paid 10, Uber took 3 (30 % of 10), the company got 7.
 */

/** The rule the owner rejected (7 x 1,30 = 9,10), kept here so the test is shown to tell the two apart. */
const rejectedRule = (netCents: number, rateBp: number) => Math.round((netCents * (10000 + rateBp)) / 10000);

const OWNER_CASES: [netCents: number, rateBp: number, grossCents: number][] = [
  [700, 3000, 1000],
  [700, 3300, 1045],
  [700, 3100, 1014],
  [700, 3200, 1029],
  [0, 3000, 0],
];

describe('grossUpCents: gross = net / (1 - r)', () => {
  it('his example: net 7,00 at 30 % is 10,00; at 33 % it is 10,45', () => {
    for (const [net, bp, gross] of OWNER_CASES) expect(grossUpCents(net, bp), `${net} at ${bp}`).toBe(gross);
  });

  it('control: net x (1 + r), the rule he rejected, fails the same table', () => {
    expect(rejectedRule(700, 3000)).toBe(910);
    const failed = OWNER_CASES.filter(([net, bp, gross]) => rejectedRule(net, bp) !== gross);
    expect(failed.length).toBe(OWNER_CASES.length - 1); // only 0 agrees
  });

  it('rounds the cent half away from zero, in integers', () => {
    // 1 / 0,7 = 1,428571… -> 1; 1 cent at 50 % is exactly 2.
    expect(grossUpCents(1, 3000)).toBe(1);
    expect(grossUpCents(1, 5000)).toBe(2);
    // 3 / 0,8 = 3,75 -> 4; 5 / 0,8 = 6,25 -> 6; 3 / 0,4 = 7,5 -> 8.
    expect(grossUpCents(3, 2000)).toBe(4);
    expect(grossUpCents(5, 2000)).toBe(6);
    expect(grossUpCents(3, 6000)).toBe(8);
    // A month of Uber turnover: 12.345,67 EUR at 32 % -> 18.155,40 EUR (18155,397…).
    expect(grossUpCents(1234567, 3200)).toBe(1815540);
  });

  it('answers null for an amount or a rate it cannot gross up', () => {
    expect(grossUpCents(-1, 3000)).toBeNull();
    expect(grossUpCents(1.5, 3000)).toBeNull();
    expect(grossUpCents(Number.NaN, 3000)).toBeNull();
    expect(grossUpCents(700, 10000)).toBeNull();
    expect(grossUpCents(700, -1)).toBeNull();
    expect(grossUpCents(700, 3000.5)).toBeNull();
  });
});
