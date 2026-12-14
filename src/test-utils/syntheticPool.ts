import type { GeoPoint, PoolAddress } from '../utils/simulatedRides/types';

/**
 * An invented block of addresses for tests, shaped like a town: `count` labels on a square-ish
 * grid centred on `center`, about 0.2 km apart, so a base sits among as many addresses as a
 * real one does. The calendar month uses no address twice (14.12.2026), so a month fixture
 * needs a pool of the order of twice its rides, and the preferred 2 to 5 minute pickups must
 * exist around the base for every shift of the month.
 */
export function syntheticPool(
  count: number,
  o: { zip?: string; city?: string; center?: GeoPoint; spread?: number } = {},
): PoolAddress[] {
  const { zip = '42651', city = 'Teststadt', center = { lat: 51.0, lon: 10.0 }, spread = 1 } = o;
  // `spread` multiplies the 0.2 km grid, for a fixture whose rides must be as long as a wider town's.
  const dLat = 0.0016 * spread;
  const dLon = 0.0024 * spread;
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  const rows = Math.ceil(count / cols);
  return Array.from({ length: count }, (_, i) => ({
    label: `Teststraße ${i + 1}, ${zip} ${city}, Deutschland`,
    lat: center.lat + (Math.floor(i / cols) - (rows - 1) / 2) * dLat,
    lon: center.lon + ((i % cols) - (cols - 1) / 2) * dLon,
  }));
}
