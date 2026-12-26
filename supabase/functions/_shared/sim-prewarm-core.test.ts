import { describe, expect, it } from 'vitest';
/**
 * Mutation controls (each was made by hand and must fail a test here):
 *   - distinctCities comparing with case             -> "trims, drops empty values and keeps the first spelling of a city"
 *   - parseCityBox reading west and east swapped     -> "reads the centre and the box of the first answer"
 *   - nominatimSearchUrl without countrycodes        -> "asks Nominatim for one German place by name"
 *   - PREWARM_LABELS at 9 999                        -> "answers at most ten thousand labels a city"
 */
import { OVERPASS_URL, overpassCsvQuery } from './sim-address-order.ts';
import { distinctCities, nominatimSearchUrl, overpassUrl, parseCityBox, PREWARM_LABELS } from './sim-prewarm-core.ts';

describe('distinctCities', () => {
  it('trims, drops empty values and keeps the first spelling of a city', () => {
    expect(distinctCities([
      { city: ' Teststadt ' }, { city: 'teststadt' }, { city: null }, { city: '   ' }, { city: 'Testdorf' },
    ])).toEqual(['Testdorf', 'Teststadt']);
  });
});

describe('parseCityBox', () => {
  it('reads the centre and the box of the first answer, in Nominatim order south, north, west, east', () => {
    expect(parseCityBox([{ lat: '51.05', lon: '7.05', boundingbox: ['50.9', '51.2', '6.9', '7.2'] }])).toEqual({
      center: { lat: 51.05, lon: 7.05 }, south: 50.9, north: 51.2, west: 6.9, east: 7.2,
    });
  });

  it('is null for an answer that names no box', () => {
    expect(parseCityBox([])).toBeNull();
    expect(parseCityBox([{ lat: '1' }])).toBeNull();
    expect(parseCityBox({ boundingbox: ['1', '2', '3', '4'] })).toBeNull();
  });
});

describe('the two public requests', () => {
  it('asks Nominatim for one German place by name', () => {
    const url = new URL(nominatimSearchUrl('Teststadt'));
    expect(url.searchParams.get('q')).toBe('Teststadt');
    expect(url.searchParams.get('limit')).toBe('1');
    expect(url.searchParams.get('countrycodes')).toBe('de');
  });

  it('asks Overpass for the shared CSV query over the box', () => {
    const box = { south: 50.9, west: 6.9, north: 51.2, east: 7.2 };
    expect(overpassUrl(box)).toBe(`${OVERPASS_URL}?data=${encodeURIComponent(overpassCsvQuery(box))}`);
  });

  it('answers at most ten thousand labels a city', () => {
    expect(PREWARM_LABELS).toBe(10_000);
  });
});
