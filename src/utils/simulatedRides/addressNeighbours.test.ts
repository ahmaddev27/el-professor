import { describe, it, expect } from 'vitest';
import { parseAddressLabel, expandWithNeighbours, NEIGHBOUR_REACH } from './addressNeighbours';
import type { PoolAddress } from './types';

const addr = (label: string, lat = 51.17, lon = 7.08): PoolAddress => ({ label, lat, lon });

describe('parseAddressLabel', () => {
  it('reads the street, the number and the rest', () => {
    expect(parseAddressLabel('Hauptstraße 25, 42651 Solingen, Deutschland')).toEqual({
      street: 'Hauptstraße', number: 25, rest: '42651 Solingen, Deutschland',
    });
  });

  it('reads a number with a letter suffix as its integer', () => {
    expect(parseAddressLabel('Bahnhofstraße 7a, 42651 Solingen, Deutschland')).toMatchObject({ street: 'Bahnhofstraße', number: 7 });
  });

  it('keeps a multi-word street name whole', () => {
    expect(parseAddressLabel('Alte Poststraße 3, 42653 Solingen, Deutschland')).toMatchObject({ street: 'Alte Poststraße', number: 3 });
  });

  it('refuses a label with no plain house number', () => {
    expect(parseAddressLabel('Hauptstraße 25;27, 42651 Solingen, Deutschland')).toBeNull();
    expect(parseAddressLabel('Marktplatz, 42651 Solingen, Deutschland')).toBeNull();
    expect(parseAddressLabel('no comma here')).toBeNull();
  });
});

describe('expandWithNeighbours', () => {
  it('keeps the real addresses first and unchanged', () => {
    const real = [addr('Hauptstraße 25, 42651 Solingen, Deutschland'), addr('Bahnhofstraße 7, 42651 Solingen, Deutschland')];
    const out = expandWithNeighbours(real, 2);
    expect(out.slice(0, 2)).toEqual(real);
  });

  it('adds the neighbouring house numbers on the same street, postcode and place', () => {
    const out = expandWithNeighbours([addr('Hauptstraße 25, 42651 Solingen, Deutschland')], 2);
    expect(out.map(a => a.label)).toEqual([
      'Hauptstraße 25, 42651 Solingen, Deutschland',
      'Hauptstraße 23, 42651 Solingen, Deutschland',
      'Hauptstraße 24, 42651 Solingen, Deutschland',
      'Hauptstraße 26, 42651 Solingen, Deutschland',
      'Hauptstraße 27, 42651 Solingen, Deutschland',
    ]);
  });

  it('gives a neighbour its source point as a seed', () => {
    const out = expandWithNeighbours([addr('Hauptstraße 25, 42651 Solingen, Deutschland', 51.2, 7.1)], 1);
    expect(out[1]).toEqual({ label: 'Hauptstraße 24, 42651 Solingen, Deutschland', lat: 51.2, lon: 7.1 });
  });

  it('never goes below house number 1', () => {
    const out = expandWithNeighbours([addr('Hauptstraße 2, 42651 Solingen, Deutschland')], 5);
    const numbers = out.map(a => parseAddressLabel(a.label)?.number);
    expect(Math.min(...numbers.filter((n): n is number => n != null))).toBe(1);
    expect(numbers).not.toContain(0);
  });

  it('produces no duplicate label when two sources are neighbours', () => {
    const out = expandWithNeighbours([
      addr('Hauptstraße 10, 42651 Solingen, Deutschland'),
      addr('Hauptstraße 12, 42651 Solingen, Deutschland'),
    ], 3);
    expect(new Set(out.map(a => a.label)).size).toBe(out.length);
  });

  it('leaves a non-numeric address with no neighbours but still in the pool', () => {
    const real = [addr('Marktplatz, 42651 Solingen, Deutschland'), addr('Hauptstraße 25, 42651 Solingen, Deutschland')];
    const out = expandWithNeighbours(real, 1);
    expect(out).toContainEqual(real[0]);
    expect(out.filter(a => a.label.startsWith('Marktplatz'))).toHaveLength(1);
  });

  it('is deterministic: same pool in, same list out', () => {
    const real = [addr('Hauptstraße 25, 42651 Solingen, Deutschland'), addr('Bahnhofstraße 7, 42651 Solingen, Deutschland')];
    expect(expandWithNeighbours(real)).toEqual(expandWithNeighbours(real));
  });

  it('multiplies a small pool well past its own size', () => {
    const real = Array.from({ length: 5 }, (_, i) => addr(`Teststraße ${100 + i * 50}, 42651 Solingen, Deutschland`));
    const out = expandWithNeighbours(real, NEIGHBOUR_REACH);
    // 5 sources, each contributing 2*REACH neighbours with no overlap (50 apart > 2*REACH).
    expect(out.length).toBe(5 + 5 * 2 * NEIGHBOUR_REACH);
  });

  it('reach 0 returns the real pool unchanged', () => {
    const real = [addr('Hauptstraße 25, 42651 Solingen, Deutschland')];
    expect(expandWithNeighbours(real, 0)).toEqual(real);
  });
});
