import type { PoolAddress } from '../utils/simulatedRides/types';

/**
 * An invented grid of addresses for tests: `count` labels laid out in a square-ish block
 * (rows of `cols`), spacing about 0.6 km. The calendar month uses no address twice (14.12.2026),
 * so a month fixture needs a pool of the order of twice its rides, not forty.
 */
export function syntheticPool(
  count: number,
  o: { zip?: string; city?: string; lat0?: number; lon0?: number; dLat?: number; dLon?: number } = {},
): PoolAddress[] {
  const { zip = '42651', city = 'Solingen', lat0 = 51.1, lon0 = 7.0, dLat = 0.0055, dLon = 0.0085 } = o;
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  return Array.from({ length: count }, (_, i) => ({
    label: `Teststraße ${i + 1}, ${zip} ${city}, Deutschland`,
    lat: lat0 + Math.floor(i / cols) * dLat,
    lon: lon0 + (i % cols) * dLon,
  }));
}
