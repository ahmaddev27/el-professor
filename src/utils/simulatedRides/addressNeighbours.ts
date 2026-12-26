/**
 * More real addresses for the simulated month, by the house numbers next to the
 * ones the map already knows (15.12.2026, owner: a city should never run out of
 * distinct addresses the way a small city did — "vary the house number, keep the
 * city").
 *
 * The address pool is OpenStreetMap data: only the buildings a mapper tagged
 * with a street, a house number AND a postcode reach it, so a city of tens of
 * thousands of houses can arrive as a few hundred. The month draws every address
 * once and no address twice, so those few hundred run out.
 *
 * The house next to a tagged one almost always exists too, stands on the same
 * street with the same postcode, and sits a few metres away. So for every pool
 * address this adds its neighbours by house number — the same street, postcode
 * and place, a new number — and hands them to the very same `verifyPool` the
 * real pool goes through: our own geocoder is asked about each one, and it is
 * kept only when the geocoder places it at house level within `SAME_PLACE_METERS`
 * of where we expect it. A number that names no house is dropped, a number whose
 * house is too far is dropped as "moved". **Nothing here fabricates an address
 * or a coordinate, and nothing weakens the audit-round-4 check**: an invented
 * house number that happens to exist is a real house, and one that does not is
 * refused like any other. What grows is the list of candidates offered to the
 * check, up to the city's real building count — not what the check will keep.
 *
 * The seed point of a neighbour is its source's point, because a neighbour is
 * near its source; the check then replaces it with the geocoder's own house-level
 * point, so a kept neighbour carries where the geocoder put it, never a guess.
 *
 * Pure and deterministic: same pool in, same list out, in a fixed order, so a
 * month is reproducible from its seed and a cache key over the pool is stable.
 *
 * The rule lives in `supabase/functions/_shared/sim-address-order.ts` (26.12.2026), so
 * the pre-warmer job prepares exactly the labels this page asks about. It is the
 * same rule, output for output and in the same order; it now keeps one set of taken
 * house numbers per street instead of one string per try (about 2 s instead of 40 s
 * for a large city), and a house number too large to count from gets no neighbours.
 */
import { expandWithNeighbours } from '../../../supabase/functions/_shared/sim-address-order';
import type { AddressPool } from './addressPool';

/**
 * The pool the page routes from: the city's pool with its house-number neighbours, the
 * one call the page makes (26.12.2026). The two tests that hold the page to the pre-warmer
 * (`simulationRouting.test.ts`, `simPrewarm.parity.test.ts`) call it too, so the page's
 * expansion and the one they check are the same line; the page is held to calling it.
 */
export function poolWithNeighbours(pool: AddressPool): AddressPool {
  return { ...pool, addresses: expandWithNeighbours(pool.addresses) };
}

export {
  NEIGHBOUR_BASE_METERS,
  NEIGHBOUR_MAX_METERS,
  NEIGHBOUR_PER_NUMBER_METERS,
  NEIGHBOUR_REACH,
  expandWithNeighbours,
  parseAddressLabel,
  type ParsedLabel,
} from '../../../supabase/functions/_shared/sim-address-order';
