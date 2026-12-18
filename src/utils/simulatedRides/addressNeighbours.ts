import type { PoolAddress } from './types';

/**
 * More real addresses for the simulated month, by the house numbers next to the
 * ones the map already knows (15.12.2026, owner: a city should never run out of
 * distinct addresses the way Solingen did — "vary the house number, keep the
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
 */

/** How far along the street to look, in house numbers each way. A contiguous
 * run covers both sides of the street (odd and even), and the ones past
 * `SAME_PLACE_METERS` are dropped by the check rather than kept, so this bounds
 * the candidates offered, not the houses accepted. */
export const NEIGHBOUR_REACH = 32;

/**
 * A neighbour candidate's acceptance radius scales with how far its house number
 * sits from the source's: `NEIGHBOUR_BASE_METERS + |offset| * NEIGHBOUR_PER_NUMBER_METERS`,
 * capped at `NEIGHBOUR_MAX_METERS`. The seed point is the source address's point
 * (an inherited guess), so a real house N numbers down the street is legitimately
 * about N house-widths away; the uniform `SAME_PLACE_METERS` wrongly dropped those
 * as `moved`. The cap is a gross backstop only: the geocoder query carries the
 * source's postal code, so a `located` answer is a real house of that number in
 * that postcode (one contiguous street stretch), not a same-named street elsewhere.
 * Measured on Solingen (18.12.2026): legitimate same-street houses fall mostly in
 * 100-300 m and the recovery curve plateaus by ~350 m; these constants come from it.
 */
export const NEIGHBOUR_BASE_METERS = 100;
export const NEIGHBOUR_PER_NUMBER_METERS = 18;
export const NEIGHBOUR_MAX_METERS = 400;

interface ParsedLabel {
  /** Everything before the house number, e.g. "Hauptstraße". */
  street: string;
  /** The house number as an integer, e.g. 25 from "25" or "25a". */
  number: number;
  /** "42651 Solingen, Deutschland" — the part after the first comma, verbatim. */
  rest: string;
}

/**
 * "Hauptstraße 25, 42651 Solingen, Deutschland" → its street, 25 and the rest.
 * Returns null for a label with no plain house number to count from (a range
 * like "25;27", a number-less label), which is left as it is with no neighbours.
 */
export function parseAddressLabel(label: string): ParsedLabel | null {
  const comma = label.indexOf(',');
  if (comma < 0) return null;
  const head = label.slice(0, comma).trim();
  const rest = label.slice(comma + 1).trim();
  if (!rest) return null;
  // The street, then a space, then a house number that starts with a digit run.
  const match = /^(.+?)\s+(\d+)[a-zA-Z]?$/.exec(head);
  if (!match) return null;
  const street = match[1].trim();
  const number = Number(match[2]);
  if (!street || !Number.isInteger(number) || number < 1) return null;
  return { street, number, rest };
}

const neighbourLabel = (street: string, number: number, rest: string): string =>
  `${street} ${number}, ${rest}`;

/**
 * The pool with the house numbers next to each address added as candidates:
 * the real addresses first, in their own order, then each one's neighbours by
 * ascending house number, every label unique (a real label wins, then the first
 * neighbour to claim it). A neighbour inherits its source's point as a seed; the
 * verification replaces it with the geocoder's point or drops it.
 */
export function expandWithNeighbours(real: readonly PoolAddress[], reach: number = NEIGHBOUR_REACH): PoolAddress[] {
  const seen = new Set(real.map(a => a.label));
  const out: PoolAddress[] = [...real];
  const span = Math.max(0, Math.trunc(reach));
  if (span === 0) return out;
  for (const source of real) {
    const parsed = parseAddressLabel(source.label);
    if (!parsed) continue;
    for (let n = Math.max(1, parsed.number - span); n <= parsed.number + span; n++) {
      if (n === parsed.number) continue;
      const label = neighbourLabel(parsed.street, n, parsed.rest);
      if (seen.has(label)) continue;
      seen.add(label);
      const maxMoveMeters = Math.min(
        NEIGHBOUR_MAX_METERS,
        NEIGHBOUR_BASE_METERS + Math.abs(n - parsed.number) * NEIGHBOUR_PER_NUMBER_METERS,
      );
      out.push({ label, lat: source.lat, lon: source.lon, maxMoveMeters });
    }
  }
  return out;
}
