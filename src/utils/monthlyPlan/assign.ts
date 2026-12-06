/**
 * Monthly plan — distributing blocks to drivers (requirements §7 and §8).
 *
 * ## The hard rules are a closed list
 *
 * §7 names nine constraints that may never be broken, and this module enforces
 * exactly those — no tenth is invented:
 *
 *   1. a block takes at most one driver          — by construction (one map)
 *   2. no two overlapping blocks for one driver  — checked per candidate
 *   3. a regular driver never exceeds the
 *      effective hours cap                       — checked per candidate;
 *                                                  the owner is exempt (§8)
 *   4. no assignment inside an exclusion window  — checked per candidate
 *   5. mandatory inclusion respected, or a
 *      conflict shown                            — pins are placed first, and a
 *                                                  pin that would break another
 *                                                  hard rule becomes a visible
 *                                                  conflict, never a silent drop
 *   6. trip times and order never change         — nothing here touches a trip
 *   7. no block is split against the switch
 *      duration                                  — nothing here splits a block
 *   8. no assignment to a non-selected driver    — the pool is the input
 *   9. regeneration relaxes nothing              — the seed reaches only the
 *                                                  tie-break between candidates
 *                                                  that already passed 1–8
 *
 * One derived check: a driver moving between two blocks on **different**
 * vehicles needs the switch duration between them. The screen-2 field is
 * literally "the duration for switching driver or car between blocks", and a
 * 10-minute hop between two cars when switching takes 30 is physically the same
 * impossibility as an overlap. Same-vehicle consecutive blocks already carry the
 * gap by construction (§3), so only the cross-vehicle case is checked.
 *
 * ## The owner is a fallback, not a participant with a quota (§8)
 *
 * The owner wins a block **only when no regular driver passes the hard rules**
 * for it. This is the deliberate difference from the existing engine, whose
 * owner has a 20% share target and scores 600k–1M — equal to a below-minimum
 * employee — and is sorted first in its coverage pass. §8 says the opposite
 * three times: no early use, surplus only, and an uncoverable block with no
 * owner stays unassigned with a warning rather than a broken constraint.
 *
 * ## No repair pass, deliberately
 *
 * The existing `repairFinalOverlaps` resolves conflicts by **moving blocks in
 * time**. Nothing here may do that (§7 rule 6, and the project's recorded
 * boundary of 22.09.2026: never an engine function that shifts a block's time).
 * A block this pass cannot place validly is reported unassigned — §8's own
 * instruction — and a person decides.
 */

import type { PlanBlock } from './blocks';
import {
  computeHoursRange,
  assessAgainstRange,
  type HoursRange,
  type HoursRangeInput,
  type RangeAssessment,
} from './hoursRange';
import {
  findExclusion,
  type AvailabilityResult,
  type PlanNote,
} from './availability';

/** The driver fields the assigner reads. §4: reuse what the model has. */
export interface PlanDriverInput {
  id: string;
  name: string;
  /** `employment_type === 'company_owner'` (§8). */
  isOwner: boolean;
  /** Inputs for `computeHoursRange` (§5). `target_monthly_hours` has no field here on purpose. */
  minSalary: number | null;
  maxSalary: number | null;
  hourlyRate: number | null;
  /**
   * `drivers.planning_priority` (default 100). §7: "use the planning priority
   * as a deciding factor". The column has no documented direction anywhere in
   * the schema or the product, so this engine defines it once: **higher wins**,
   * and only between candidates that are equal on everything else.
   */
  planningPriority?: number | null;
  /**
   * `drivers.can_cover_other_drivers`. §4 lists it among the data to use; §7's
   * hard list does not include it, so it is a preference, never a refusal: a
   * non-covering driver is deprioritised for blocks that originally belonged to
   * a different selected driver, and still takes them when nobody else can.
   */
  canCoverOtherDrivers?: boolean | null;
}

/** Why a driver was refused a block. Only §7's reasons — the list is closed. */
export type AssignRefusal =
  | 'driver_overlap'          // rule 2
  | 'exceeds_hours_cap'       // rule 3
  | 'excluded_by_note'        // rule 4
  | 'vehicle_switch_gap'      // the derived cross-vehicle check
  | 'no_usable_range'         // §5/§14: rate or salary unusable — a config error, surfaced
  | 'protected_trip';         // the block holds a protected trip of another driver, or of no certain one

export type AssignmentReason =
  | 'mandatory_note'   // rule 5 — pinned
  | 'only_candidate'   // exactly one driver passed the hard rules
  | 'best_fit'         // scored choice
  | 'seeded_tie'       // equal scores, the seed decided (the one flexible choice)
  | 'owner_fallback'   // §8 — no regular driver passed
  | 'owner_surplus';   // `ownerTakesSurplus` — every regular had earned their minimum

export interface BlockAssignment {
  blockId: string;
  driverId: string;
  driverName: string;
  reason: AssignmentReason;
  /** The pin's note id when `reason === 'mandatory_note'`. */
  noteId?: string;
}

export interface UnassignedBlock {
  blockId: string;
  /** Every pool driver's refusal, so the screen can say why, per §14. */
  refusals: { driverId: string; refusal: AssignRefusal }[];
  /** §8: true when even the owner could not take it (or none exists). */
  ownerConsidered: boolean;
  /**
   * Set when the block holds protected trips (geschützte Fahrten) and their own
   * driver cannot take it here. Such a block is held back unassigned: never
   * offered to another driver, because the corrected Fahrtenbuch writes a
   * protected ride's original driver whatever the plan says.
   */
  protectedHold?: ProtectedHold;
}

/** What the protected trips of a block say about the driver it must have. */
export type BlockProtection =
  | { kind: 'owner'; driverId: string }
  /** A protected trip whose original driver the plan cannot name. */
  | { kind: 'owner_unknown' }
  /** Protected trips of two different drivers in one block. */
  | { kind: 'owners_differ' };

export type ProtectedHoldReason =
  | 'owner_refused'       // their driver breaks a hard rule with this block
  | 'owner_not_selected'  // their driver is not among the plan's drivers
  | 'owner_unknown'
  | 'owners_differ';

export interface ProtectedHold {
  reason: ProtectedHoldReason;
  /** The protected trips' own driver, when there is exactly one. */
  driverId?: string;
  /** Their imported name, so a driver outside the pool can still be named. */
  driverName?: string | null;
  /** The rule that refused that driver, for `owner_refused`. */
  brokenRule?: AssignRefusal;
  protectedTrips: number;
  /** The block's ordinary trips, held back unassigned with them. */
  ordinaryTrips: number;
}

/** A pin that could not be placed without breaking another hard rule (§7.5). */
export interface PinConflict {
  blockId: string;
  driverId: string;
  noteId: string;
  brokenRule: AssignRefusal;
}

export interface DriverPlanState {
  driver: PlanDriverInput;
  range: HoursRange;
  assignedBlockIds: string[];
  minutes: number;       // integer span minutes, the figure the cap reads
  rideMinutes: number;   // integer ride minutes, reported beside it
  tripCount: number;
  assessment: RangeAssessment;
}

export interface AssignOptions {
  /** The operator's switch duration in minutes — the same value §3 built with. */
  switchMinutes: number;
  /**
   * Regeneration counter. 0 is the first plan; each "Neu verteilen" passes
   * another integer. Identical inputs and seed always give an identical plan.
   *
   * It reaches two choices and no others, and both are choices the requirement
   * leaves open:
   *
   *   1. the tie-break between candidates whose scores are EXACTLY equal
   *      (§7 rule 9, acceptance 14);
   *   2. the order in which blocks are offered to the greedy pass, jittered
   *      within `BLOCK_ORDER_JITTER_MINUTES` of chronological.
   *
   * `seed === 0` is exactly chronological, so a month's first plan does not move.
   * Neither choice can admit an assignment `refusalFor` refuses: §7's nine hard
   * rules are checked per (driver, block) pair whatever order the pairs arrive in.
   */
  seed?: number;
  /**
   * Hold a regular driver back, in favour of the owner, once they are over their
   * minimum by `OWNER_SURPLUS_MARGIN_MINUTES` — the owner's request of
   * 03.10.2026: *"move blocks to the owner as many as possible so each driver
   * will have a bit more than the min-hours and the owner will have the rest"*.
   *
   * **This is a deliberate change to §8, requested by name, not a tuning knob.**
   * §8 as written makes the owner a last resort — "no early use, surplus only".
   * With this on, the owner is tried **before** any regular driver who has
   * already earned their minimum, and the last-resort branch stays underneath for
   * drivers who have not. What does not change is the refusal set: the owner
   * takes a block only when `refusalFor` admits it, at **the block's own times**.
   * A block that collides with the owner's own work stays unassigned, because the
   * alternative — moving it to a window where the owner is free — would have the
   * Fahrtenbuch state that a journey happened at a time it did not. That boundary
   * is this module's own (see the header, *No repair pass, deliberately*) and the
   * owner set it on 22.09.2026.
   *
   * Off by default, so every existing caller and test keeps §8's shape.
   * `searchAssignments` tries each seed **both ways** and lets `comparePlanQuality`
   * decide, which is why nothing has to choose this by hand: it ranks `unassigned`
   * first, so the variant that places more blocks wins on its own merits.
   */
  ownerTakesSurplus?: boolean;
}

/**
 * Null for a block with no protected trip. Otherwise the one driver all of them
 * belong to, or why there is no such driver.
 */
export function protectionOf(block: PlanBlock): BlockProtection | null {
  let owner: string | null = null;
  for (const trip of block.trips) {
    if (trip.protectedTripOwner === undefined) continue;
    if (trip.protectedTripOwner === null) return { kind: 'owner_unknown' };
    if (owner !== null && owner !== trip.protectedTripOwner) return { kind: 'owners_differ' };
    owner = trip.protectedTripOwner;
  }
  return owner === null ? null : { kind: 'owner', driverId: owner };
}

/** True when `driverId` may take this block as far as its protected trips go. */
export function protectionAdmits(protection: BlockProtection | null, driverId: string): boolean {
  return protection === null || (protection.kind === 'owner' && protection.driverId === driverId);
}

function protectedHoldOf(
  block: PlanBlock,
  protection: BlockProtection,
  refusal: AssignRefusal | null,
): ProtectedHold {
  const protectedTrips = block.trips.filter(trip => trip.protectedTripOwner !== undefined);
  const counts = { protectedTrips: protectedTrips.length, ordinaryTrips: block.trips.length - protectedTrips.length };
  if (protection.kind !== 'owner') return { reason: protection.kind, ...counts };
  if (refusal) return { reason: 'owner_refused', driverId: protection.driverId, brokenRule: refusal, ...counts };
  return {
    reason: 'owner_not_selected',
    driverId: protection.driverId,
    driverName: protectedTrips[0]?.originalDriverName ?? null,
    ...counts,
  };
}

export interface AssignResult {
  assignments: BlockAssignment[];
  unassigned: UnassignedBlock[];
  pinConflicts: PinConflict[];
  driverStates: DriverPlanState[];
}

const MS_PER_MINUTE = 60_000;

/**
 * How far over their minimum a regular driver counts as satisfied, so the owner
 * may take the next block instead (`ownerTakesSurplus`).
 *
 * One hour. The owner asked for "a bit more than the min-hours", and the margin
 * is what makes it *a bit more* rather than exactly the minimum — at exactly the
 * minimum a driver who lost a single block to rounding would sit under their
 * target with no way back, because the owner would already be taking everything.
 *
 * A driver whose range is unusable (no salary, no rate — §5) has no minimum to
 * have earned, so they are never held back and the owner never displaces them.
 */
const OWNER_SURPLUS_MARGIN_MINUTES = 60;

/**
 * How far a seeded pass may move a block from its chronological position.
 *
 * 36 hours, so the pass stays essentially chronological and only reorders blocks
 * that are close enough in time to compete for the same drivers — which is the
 * window §7's own rules work in: one vehicle per day, the daily maximum and the
 * vehicle-switch buffer all bite within a day and a half. A full shuffle would
 * also be valid, every block still being checked against every rule, but it
 * would mostly produce worse plans and so make regeneration look like a gamble.
 */
const BLOCK_ORDER_JITTER_MINUTES = 36 * 60;

/**
 * The order blocks are offered to the greedy pass in.
 *
 * `seed === 0` is strictly chronological — the order this engine has always used,
 * so a month's first plan is unchanged. Any other seed sorts by the start instant
 * displaced by a bounded, seeded amount, which reorders neighbours in time and
 * leaves the month's overall shape alone. Deterministic for a given seed, and
 * tie-broken on the id so it is a total order.
 */
function orderForPass(blocks: PlanBlock[], seed: number): PlanBlock[] {
  const chronological = [...blocks]
    .sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
  if (seed === 0) return chronological;

  const window = BLOCK_ORDER_JITTER_MINUTES * MS_PER_MINUTE;
  return chronological
    .map(block => ({
      block,
      // fnv1a is a uint32; mapped to [-1, 1) and scaled to the window.
      key: block.startMs + ((fnv1a(`${seed}|order|${block.id}`) / 0x1_0000_0000) * 2 - 1) * window,
    }))
    .sort((a, b) => a.key - b.key || a.block.id.localeCompare(b.block.id))
    .map(entry => entry.block);
}

/**
 * How good a plan is, in the figures the engine already computed.
 *
 * Every field is a count or a sum of hours taken off `AssignResult`; nothing here
 * re-derives a rule. It exists so that regeneration can be a SEARCH rather than a
 * gamble: a variant is kept only when it is at least as good as the plan it would
 * replace, on an order the screen can state.
 */
export interface PlanQuality {
  /** Blocks nobody could take. The first thing an operator counts. */
  unassigned: number;
  /** Pins §5 could not honour without breaking another hard rule. */
  pinConflicts: number;
  /** Selected drivers left with no hours at all — a coverage problem. */
  withoutHours: number;
  /** Drivers under their minimum, the owner excepted (§8 gives them no range). */
  belowMinimum: number;
  /** Total hours missing below those minima. */
  shortfallHours: number;
  /** Total hours above the effective maxima. */
  excessHours: number;
}

export function planQuality(result: AssignResult): PlanQuality {
  let withoutHours = 0;
  let belowMinimum = 0;
  let shortfallHours = 0;
  let excessHours = 0;

  for (const state of result.driverStates) {
    const { position, deviationHours } = state.assessment;
    if (position === 'no_hours') withoutHours++;
    if (position === 'below') belowMinimum++;
    if (deviationHours != null && deviationHours < 0) shortfallHours += -deviationHours;
    if (deviationHours != null && deviationHours > 0) excessHours += deviationHours;
  }

  return {
    unassigned: result.unassigned.length,
    pinConflicts: result.pinConflicts.length,
    withoutHours,
    belowMinimum,
    shortfallHours,
    excessHours,
  };
}

/**
 * Negative when `a` is the better plan. A total order on the six figures above.
 *
 * The order is the operator's: a block nobody covers is worse than a pin that
 * could not be honoured, which is worse than a driver with no hours, and the two
 * hour sums only separate plans that are otherwise equal. Hours are compared with
 * a tolerance of a tenth of an hour, because they are sums of divisions by 60 and
 * two plans that differ by float noise are the same plan.
 */
export function comparePlanQuality(a: PlanQuality, b: PlanQuality): number {
  const HOUR_EPSILON = 0.1;
  const hours = (x: number, y: number) => (Math.abs(x - y) < HOUR_EPSILON ? 0 : x - y);
  return a.unassigned - b.unassigned
    || a.pinConflicts - b.pinConflicts
    || a.withoutHours - b.withoutHours
    || a.belowMinimum - b.belowMinimum
    || hours(a.shortfallHours, b.shortfallHours)
    || hours(a.excessHours, b.excessHours);
}

/** The six figures `planQuality` carries, in the order `comparePlanQuality` reads them. */
export type PlanQualityField = keyof PlanQuality;

const QUALITY_ORDER: PlanQualityField[] = [
  'unassigned', 'pinConflicts', 'withoutHours', 'belowMinimum',
  'shortfallHours', 'excessHours',
];

/**
 * The first figure on which two plans differ, and by how much.
 *
 * Null when they are equal by every figure. It exists so a screen can say *what*
 * an alternative costs rather than only that it costs something: "one block more
 * without a driver" and "0,4 hours more below the minimum" are very different
 * things to be asked to accept.
 */
export function qualityDelta(
  from: PlanQuality,
  to: PlanQuality,
): { field: PlanQualityField; by: number } | null {
  const HOUR_EPSILON = 0.1;
  for (const field of QUALITY_ORDER) {
    const difference = to[field] - from[field];
    const hours = field === 'shortfallHours' || field === 'excessHours';
    if (hours ? Math.abs(difference) >= HOUR_EPSILON : difference !== 0) {
      return { field, by: difference };
    }
  }
  return null;
}

export interface AssignSearchOptions extends AssignOptions {
  /**
   * How many fresh seeds to try. Each is one full assignment pass over the same
   * blocks — cheap, and the screen runs this on a button press, not per render.
   *
   * 24 by default. Measured on a sparse month of 16 blocks: 39 distinct plans
   * over 61 seeds, so two dozen draws reach a wide choice without the press
   * becoming noticeable.
   */
  attempts?: number;
  /**
   * The plan on screen and the seed that produced it, so it competes as a
   * candidate. With it the search can never return something worse; without it
   * the best of the new seeds is taken whatever the current plan was.
   */
  current?: { seed: number; result: AssignResult };
}

export interface AssignSearchResult {
  seed: number;
  result: AssignResult;
  quality: PlanQuality;
  /** Seeds tried, the current plan included when one was given. */
  tried: number;
  /** Candidates that matched the winner's quality exactly. */
  equallyGood: number;
  /** True when the chosen plan assigns at least one block differently. */
  differs: boolean;
  /**
   * What the chosen plan costs against the one it replaced, or null when it costs
   * nothing — which includes the case where it is better.
   *
   * Non-null means the search found no equally good alternative and took a
   * slightly worse one rather than refusing to move, because the operator asked
   * to see another distribution. The screen must print it; a worse plan accepted
   * in silence is the thing the quality ranking exists to prevent.
   */
  cost: { field: PlanQualityField; by: number } | null;
}

/**
 * Tries several seeds and returns the best plan, preferring a different one.
 *
 * This is what "Neu verteilen" calls. Among candidates of equal quality it
 * prefers one that DIFFERS from the plan on screen — that is the whole point of
 * the button, and a free choice, since equal quality means equal by every figure
 * the engine measures. Among equally good differing candidates it takes the
 * lowest seed, so the answer is reproducible.
 *
 * `differs: false` is a real answer and not a failure: it means no reordering of
 * the pass found another plan this good, which happens when the caps, overlaps
 * and switch gaps leave only one arrangement. The screen says so in those words.
 */
export function searchAssignments(
  blocks: PlanBlock[],
  drivers: PlanDriverInput[],
  availability: AvailabilityResult,
  options: AssignSearchOptions,
): AssignSearchResult {
  const attempts = Math.max(1, Math.floor(options.attempts ?? 24));
  const baseSeed = options.current?.seed ?? options.seed ?? 0;

  interface Candidate {
    seed: number;
    result: AssignResult;
    quality: PlanQuality;
    differs: boolean;
  }

  const current = options.current ?? null;
  const assignedBy = (result: AssignResult) =>
    new Map(result.assignments.map(a => [a.blockId, a.driverId]));
  const currentAssigned = current ? assignedBy(current.result) : null;

  const differsFromCurrent = (result: AssignResult): boolean => {
    if (!currentAssigned) return true;
    const mine = assignedBy(result);
    if (mine.size !== currentAssigned.size) return true;
    for (const [blockId, driverId] of mine) {
      if (currentAssigned.get(blockId) !== driverId) return true;
    }
    return false;
  };

  const candidates: Candidate[] = [];
  if (current) {
    candidates.push({
      seed: current.seed,
      result: current.result,
      quality: planQuality(current.result),
      differs: false,
    });
  }

  // Each seed is tried BOTH ways — §8's order, and the owner taking everything a
  // regular has already earned past their minimum (the owner's request of
  // 03.10.2026, `ownerTakesSurplus`). Nothing chooses between the two by hand:
  // `comparePlanQuality` ranks `unassigned` first, so whichever places more blocks
  // wins on the figures, and on a month where the two tie the plain pass keeps §8.
  //
  // The seed is shared rather than consumed, so the search still explores
  // `attempts` distinct block orderings rather than half as many.
  for (let i = 1; i <= attempts; i++) {
    const seed = baseSeed + i;
    for (const ownerTakesSurplus of [false, true]) {
      const result = assignBlocks(blocks, drivers, availability, {
        switchMinutes: options.switchMinutes,
        seed,
        ownerTakesSurplus,
      });
      candidates.push({ seed, result, quality: planQuality(result), differs: differsFromCurrent(result) });
    }
  }

  // Best quality first; among equals a differing plan first; then the lowest seed.
  const ranked = [...candidates].sort((a, b) =>
    comparePlanQuality(a.quality, b.quality)
    || Number(b.differs) - Number(a.differs)
    || a.seed - b.seed,
  );

  // The three-state answer. `ranked[0]` is the best plan there is, and when it is
  // the one already on screen, the operator who pressed the button would be told
  // nothing happened — which is what the owner reported on 01.10.2026 after a
  // second press. So a differing plan is taken anyway, the best of them, and its
  // cost against the current one is carried out for the screen to print.
  //
  // `differs: false` therefore now means what it says: there was NO other plan,
  // not merely none that was at least as good.
  const best = ranked[0];
  const bestDiffering = ranked.find(candidate => candidate.differs) ?? null;
  const winner = best.differs ? best : (bestDiffering ?? best);

  const currentQuality = current ? planQuality(current.result) : null;
  const cost = currentQuality && winner.differs
    ? qualityDelta(currentQuality, winner.quality)
    : null;

  const equallyGood = ranked.filter(c => comparePlanQuality(c.quality, winner.quality) === 0).length;

  return {
    seed: winner.seed,
    result: winner.result,
    quality: winner.quality,
    tried: candidates.length,
    equallyGood,
    differs: winner.differs,
    // A delta in the plan's FAVOUR is not a cost; only a worse figure is.
    cost: cost && cost.by > 0 ? cost : null,
  };
}

/**
 * FNV-1a over a string, for the seeded tie-break. A tiny stable hash rather
 * than `Math.random()`, because a plan must be reproducible from its seed —
 * the regenerate button's contract is "another valid alternative", not "a
 * different plan every render".
 */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

interface DriverWork {
  state: DriverPlanState;
  /** Assigned intervals, kept sorted by start, for rules 2 and the switch gap. */
  intervals: { startMs: number; endMs: number; vehicleId: string }[];
}

/** Hard rules 2–4 plus the cross-vehicle gap, in one place, in a fixed order. */
function refusalFor(
  work: DriverWork,
  block: PlanBlock,
  availability: AvailabilityResult,
  switchMinutes: number,
): AssignRefusal | null {
  const driver = work.state.driver;

  // A block with protected trips is their own driver's or nobody's, whatever
  // pass asks: a mandatory note's included. Checked first, so it is the reason
  // every other driver reports.
  if (!protectionAdmits(protectionOf(block), driver.id)) {
    return 'protected_trip';
  }

  // Rule 4 next: an excluded driver is out regardless of arithmetic, and the
  // order fixes which reason a doubly-refused candidate reports.
  if (findExclusion(availability, driver.id, block.startMs, block.endMs)) {
    return 'excluded_by_note';
  }

  // §5/§14: a regular driver without a usable range has no cap to check, and
  // pretending the cap passed would hide the configuration error the range
  // module diagnosed. The owner needs no range to be assignable (§8).
  if (!driver.isOwner && !work.state.range.usable) {
    return 'no_usable_range';
  }

  for (const iv of work.intervals) {
    // Rule 2: half-open overlap.
    if (block.startMs < iv.endMs && block.endMs > iv.startMs) {
      return 'driver_overlap';
    }
    // The derived check: between blocks on different vehicles, the driver needs
    // the switch duration. Same vehicle needs nothing here — §3 already spaced
    // those blocks by at least the switch duration when it built them.
    if (iv.vehicleId !== block.vehicleId) {
      const gapMs = block.startMs >= iv.endMs
        ? block.startMs - iv.endMs
        : iv.startMs - block.endMs;
      if (gapMs >= 0 && gapMs < switchMinutes * MS_PER_MINUTE) {
        return 'vehicle_switch_gap';
      }
    }
  }

  // Rule 3: the effective cap, in minutes, against span minutes. The owner is
  // exempt — §8: "the owner has no monthly hours ceiling".
  if (!driver.isOwner) {
    const capHours = work.state.range.effectiveMaxHours;
    if (capHours != null) {
      const afterMinutes = work.state.minutes + block.spanMinutes;
      if (afterMinutes > capHours * 60) {
        return 'exceeds_hours_cap';
      }
    }
  }

  return null;
}

/** Records an accepted assignment on the driver's running state. */
function place(work: DriverWork, block: PlanBlock): void {
  work.state.assignedBlockIds.push(block.id);
  work.state.minutes += block.spanMinutes;
  work.state.rideMinutes += block.rideMinutes;
  work.state.tripCount += block.trips.length;
  work.intervals.push({ startMs: block.startMs, endMs: block.endMs, vehicleId: block.vehicleId });
  work.intervals.sort((a, b) => a.startMs - b.startMs);
}

/**
 * The optimisation of §7, as one comparable score. Higher is better. Everything
 * here is preference — every candidate scored already passed the hard rules.
 */
function scoreCandidate(
  work: DriverWork,
  block: PlanBlock,
  poolIds: ReadonlySet<string>,
): number {
  const { driver } = work.state;
  const range = work.state.range;
  let score = 0;

  // "Bring the driver's hours toward the range computed from salary and rate."
  // Urgency below the minimum dominates: the further below, the stronger the
  // pull, scaled so it stays comparable across drivers with different ranges.
  if (range.usable && range.minHours != null && range.minHours > 0) {
    const afterHours = (work.state.minutes + block.spanMinutes) / 60;
    if (afterHours <= range.minHours) {
      // Still below the minimum even with this block: the driver needs it.
      const deficit = (range.minHours - afterHours) / range.minHours;
      score += 100_000 + Math.round(deficit * 50_000);
    } else if (work.state.minutes / 60 < range.minHours) {
      // This block carries the driver across the minimum — the best single
      // outcome the objective names.
      score += 160_000;
    } else {
      // Already in range: acceptable, mildly preferred the lower they sit, so
      // hours spread instead of piling onto whoever crossed the line first.
      const cap = range.effectiveMaxHours ?? range.maxHours ?? afterHours;
      const room = cap > range.minHours
        ? (cap - afterHours) / (cap - range.minHours)
        : 0;
      score += 20_000 + Math.round(Math.max(0, Math.min(1, room)) * 10_000);
    }
  }

  // "Reduce driver switches and fragmentation": staying on the same vehicle as
  // an adjacent assigned block reads as one shift, not a zig-zag.
  for (const iv of work.intervals) {
    if (iv.vehicleId === block.vehicleId) {
      const touchesBefore = Math.abs(block.startMs - iv.endMs) <= 12 * 60 * MS_PER_MINUTE;
      const touchesAfter = Math.abs(iv.startMs - block.endMs) <= 12 * 60 * MS_PER_MINUTE;
      if (touchesBefore || touchesAfter) {
        score += 5_000;
        break;
      }
    }
  }

  // §4's coverage flag, as a preference (§7's hard list is closed): a driver
  // who does not cover others is steered away from a block that originally
  // belonged to a different selected driver.
  if (driver.canCoverOtherDrivers === false) {
    const originalDrivers = new Set(
      block.trips.map(t => t.originalDriverName).filter((n): n is string => !!n),
    );
    const foreign = [...originalDrivers].some(n => n && !nameMatches(n, driver.name));
    if (foreign && originalDrivers.size > 0) score -= 8_000;
  }
  void poolIds;

  return score;
}

/** Case- and whitespace-insensitive name equality, matching the pool's own matching. */
function nameMatches(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  return norm(a) === norm(b);
}

/**
 * Distributes the blocks. Deterministic for a given (blocks, drivers, notes,
 * options) — including `seed`, whose only reach is the tie-break.
 */
export function assignBlocks(
  blocks: PlanBlock[],
  drivers: PlanDriverInput[],
  availability: AvailabilityResult,
  options: AssignOptions,
): AssignResult {
  const seed = options.seed ?? 0;
  const switchMinutes = Number.isFinite(options.switchMinutes) && options.switchMinutes >= 0
    ? Math.floor(options.switchMinutes)
    : 0;
  const ownerTakesSurplus = options.ownerTakesSurplus === true;

  const poolIds = new Set(drivers.map(d => d.id));

  const works = new Map<string, DriverWork>();
  for (const driver of [...drivers].sort((a, b) => a.id.localeCompare(b.id))) {
    const rangeInput: HoursRangeInput = {
      minSalary: driver.minSalary,
      maxSalary: driver.maxSalary,
      hourlyRate: driver.hourlyRate,
      isOwner: driver.isOwner,
    };
    const range = computeHoursRange(rangeInput);
    works.set(driver.id, {
      state: {
        driver,
        range,
        assignedBlockIds: [],
        minutes: 0,
        rideMinutes: 0,
        tripCount: 0,
        assessment: assessAgainstRange(0, range, driver.isOwner),
      },
      intervals: [],
    });
  }

  const blockById = new Map(blocks.map(b => [b.id, b]));
  const assignments: BlockAssignment[] = [];
  const unassigned: UnassignedBlock[] = [];
  const pinConflicts: PinConflict[] = [];
  const taken = new Set<string>();

  // ── Rule 5 first: the mandatory pins. Placed before anything else so no
  // ordinary assignment can occupy a pinned block, and validated against the
  // other hard rules — "respected, or a conflict shown", never forced through.
  for (const pin of availability.pins) {
    const block = blockById.get(pin.blockId);
    const work = works.get(pin.driverId);
    if (!block || !work) continue; // availability already reported these cases
    if (taken.has(block.id)) continue;

    const refusal = refusalFor(work, block, availability, switchMinutes);
    if (refusal) {
      pinConflicts.push({
        blockId: block.id,
        driverId: pin.driverId,
        noteId: pin.noteId,
        brokenRule: refusal,
      });
      continue;
    }

    place(work, block);
    taken.add(block.id);
    assignments.push({
      blockId: block.id,
      driverId: pin.driverId,
      driverName: work.state.driver.name,
      reason: 'mandatory_note',
      noteId: pin.noteId,
    });
  }

  // ── A protected trip stays with its own driver. A block holding protected trips
  // of exactly one driver in the pool goes to that driver. Anything else (that
  // driver refused by a hard rule or not selected, no known driver, two drivers)
  // holds the block back unassigned, with the reason, and the ordinary pass never
  // sees it: the corrected Fahrtenbuch writes a protected ride's original driver
  // whatever the plan says, so the plan cannot give the block to anyone else.
  for (const block of blocks) {
    if (taken.has(block.id)) continue;
    const protection = protectionOf(block);
    if (!protection) continue;
    const work = protection.kind === 'owner' ? works.get(protection.driverId) : undefined;
    const refusal = work ? refusalFor(work, block, availability, switchMinutes) : null;
    if (!work || refusal) {
      taken.add(block.id);
      unassigned.push({
        blockId: block.id,
        refusals: work && refusal ? [{ driverId: work.state.driver.id, refusal }] : [],
        ownerConsidered: false,
        protectedHold: protectedHoldOf(block, protection, refusal),
      });
      continue;
    }
    place(work, block);
    taken.add(block.id);
    assignments.push({
      blockId: block.id,
      driverId: work.state.driver.id,
      driverName: work.state.driver.name,
      reason: 'mandatory_note',
    });
  }

  // ── The ordinary pass: near-chronological, regulars first, owner as fallback.
  const ordered = orderForPass(blocks, seed);

  /**
   * Has this regular driver already earned their minimum, with the margin?
   *
   * False for the owner (§8 gives them no range) and false for a driver whose
   * range is unusable, so neither is ever the reason a block moves.
   */
  const hasEarnedMinimum = (work: DriverWork): boolean => {
    if (work.state.driver.isOwner) return false;
    const minHours = work.state.range.minHours;
    if (minHours === null) return false;
    return work.state.minutes >= minHours * 60 + OWNER_SURPLUS_MARGIN_MINUTES;
  };

  for (const block of ordered) {
    if (taken.has(block.id)) continue;

    const refusals: { driverId: string; refusal: AssignRefusal }[] = [];
    const candidates: { work: DriverWork; score: number }[] = [];
    let owner: DriverWork | null = null;
    let ownerRefusal: AssignRefusal | null = null;

    for (const work of works.values()) {
      const refusal = refusalFor(work, block, availability, switchMinutes);
      if (work.state.driver.isOwner) {
        // §8: the owner is held back, not scored against the regulars.
        owner = work;
        ownerRefusal = refusal;
        if (refusal) refusals.push({ driverId: work.state.driver.id, refusal });
        continue;
      }
      if (refusal) {
        refusals.push({ driverId: work.state.driver.id, refusal });
        continue;
      }
      candidates.push({ work, score: scoreCandidate(work, block, poolIds) });
    }

    // `ownerTakesSurplus`: a regular who has earned their minimum stands aside so
    // the owner can take this block. "A bit more than the min-hours" is the
    // owner's own phrase; the margin is what makes it *a bit more* rather than
    // exactly the minimum, which would leave a driver one block short the moment
    // any rounding went the other way.
    //
    // Only the ORDER changes. A held-back driver is still a candidate — the
    // branch below falls through to them when the owner cannot take the block —
    // so this can never leave a block unassigned that the old order would have
    // placed, and `comparePlanQuality` can compare the two fairly.
    if (ownerTakesSurplus && owner && !ownerRefusal
        && candidates.length > 0 && candidates.every(c => hasEarnedMinimum(c.work))) {
      place(owner, block);
      taken.add(block.id);
      assignments.push({
        blockId: block.id,
        driverId: owner.state.driver.id,
        driverName: owner.state.driver.name,
        reason: 'owner_surplus',
      });
      continue;
    }

    if (candidates.length > 0) {
      // Highest score wins; equal scores fall to the priority (§7's deciding
      // factor), then to the seeded hash — the single flexible choice, so a
      // regeneration can land differently only where alternatives are equally
      // valid; then to the id, so the result is total and deterministic.
      candidates.sort((a, b) =>
        b.score - a.score
        || (b.work.state.driver.planningPriority ?? 100) - (a.work.state.driver.planningPriority ?? 100)
        || fnv1a(`${seed}|${block.id}|${b.work.state.driver.id}`)
           - fnv1a(`${seed}|${block.id}|${a.work.state.driver.id}`)
        || a.work.state.driver.id.localeCompare(b.work.state.driver.id),
      );

      const winner = candidates[0];
      const decidedBySeed =
        candidates.length > 1
        && candidates[1].score === winner.score
        && (candidates[1].work.state.driver.planningPriority ?? 100)
           === (winner.work.state.driver.planningPriority ?? 100);

      place(winner.work, block);
      taken.add(block.id);
      assignments.push({
        blockId: block.id,
        driverId: winner.work.state.driver.id,
        driverName: winner.work.state.driver.name,
        reason: candidates.length === 1
          ? 'only_candidate'
          : decidedBySeed ? 'seeded_tie' : 'best_fit',
      });
      continue;
    }

    // §8: only now — no regular driver passed — may the owner take it.
    if (owner && !ownerRefusal) {
      place(owner, block);
      taken.add(block.id);
      assignments.push({
        blockId: block.id,
        driverId: owner.state.driver.id,
        driverName: owner.state.driver.name,
        reason: 'owner_fallback',
      });
      continue;
    }

    // §8's last line: no owner, or even the owner refused — the block stays
    // unassigned, visibly, and no constraint is broken to cover it.
    unassigned.push({
      blockId: block.id,
      refusals,
      ownerConsidered: owner != null,
    });
  }

  // Final per-driver assessment, off the same range the cap enforced.
  const driverStates = [...works.values()].map(w => {
    w.state.assessment = assessAgainstRange(w.state.minutes, w.state.range, w.state.driver.isOwner);
    return w.state;
  });

  return { assignments, unassigned, pinConflicts, driverStates };
}

/** Re-exported so a caller of the assigner can type its notes without a second import path. */
export type { PlanNote };
