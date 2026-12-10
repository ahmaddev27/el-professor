/**
 * Ausgleich placement: where the Ausgleichsstunden of a Monatsplanung run show
 * up on a driver's Stundennachweis (E2, `MonatsplanungStundennachweisPreview`).
 *
 * THE RULE THIS MODULE SERVES (CLAUDE.md, Domain rules): Ausgleichsstunden
 * exist only in the Stundennachweis, always as Lohnart 1000 with no premium.
 * They never create trips, never touch `fahrtenbuch_trips` and never appear in
 * the Fahrtenbuch. The driver's Brutto does not change either: the Ausgleich
 * is already paid as a total (`planning_run_adjustments`); this module only
 * decides on which day rows those same minutes are shown, by moving the first
 * shift's start earlier or, failing that, the last shift's end later. The
 * caller adds the minutes to the Grundlohn column and to no premium column.
 *
 * It reads no database, renders nothing and knows nothing about money. Every
 * interval is a pair of absolute instants, so a cross-midnight ride and a DST
 * night are measured, never read off a HH:MM string.
 *
 * The rules (owner's brief of 06.12.2026; numbers as there):
 *   2. Evenly over the WORKED days (a row carrying at least one shift), in
 *      15-minute steps. Every worked day has the same ideal share, so "largest
 *      remainders first" is a tie, broken by the earlier date. A day that is
 *      full takes what fits and the others keep going, so days differ by at
 *      most 15 minutes unless a day is full. Minutes below one quarter, and
 *      whatever no day can take, stay in the remainder.
 *   3. BEFORE the first shift of the day. AFTER the last shift when "before"
 *      would cross midnight into the previous day, overlap another shift of the
 *      driver, or leave less than the vehicle-switch buffer to a ride on
 *      another (or an unknown) vehicle. "After" obeys the same rules mirrored.
 *      If neither side fits, the day takes nothing.
 *   4. A day never exceeds 600 paid minutes through padding (§3 ArbZG).
 *      A stretch of work never exceeds 360 minutes through padding (§4 ArbZG):
 *      a stretch is the shifts joined wherever less than 30 minutes lie
 *      between them, across midnight too, so a break of 30 minutes that is
 *      already there separates two stretches and none is invented. (The brief
 *      reads "per-shift cap 360 unless a break is already inside the day"; a
 *      break elsewhere in the day does not make 6.5 hours in a row lawful, so
 *      the cap holds for every padded stretch. The safer side, named in the PR.)
 *
 * Three more rules make the days independent of each other, so the placement
 * of one day can never break a rule for another. Each is the safer side:
 *   a. Padding AFTER the last shift ends at least max(buffer, 30) minutes
 *      before midnight. The padding of two neighbouring days can then never
 *      meet, overlap or join into one stretch across midnight.
 *   b. Padding extends a stretch outward: before only at the stretch's first
 *      ride, after only at its last, never into a gap inside it. And a stretch
 *      that began on an earlier day (a night shift seen from its second day)
 *      is padded at its start only, never at its end. Without this a 22:00 to
 *      02:00 night shift could be padded on both rows and exceed the 360
 *      minutes together while each row's padding looked fine alone. So every
 *      stretch takes at most one padding.
 *   c. Padding never joins two stretches into one.
 *   d. (owner, 06.12.2026, D2) A padded hour is Grundlohn only and never raises
 *      a premium, but showing it inside a premium window invites the opposite
 *      question. So when both sides satisfy every rule above and exactly one of
 *      them lands the pad wholly outside the premium windows (the night window
 *      the caller names, the whole of a Sunday or holiday) while the other
 *      touches one, the outside side wins. Otherwise "before" stays the
 *      default. The preference only chooses between sides that already fit, so
 *      it never leaves a minute unplaced.
 *
 * `verifyAusgleichPlacement` is the read-back: it checks a result against the
 * rules, day by day and pad against pad, and checks the distribution without
 * calling the placer. The screen shows only a placement the read-back accepts;
 * otherwise it places nothing and the whole Ausgleich stays in the total, as
 * before this module.
 */

export const AUSGLEICH_STEP_MINUTES = 15;
export const AUSGLEICH_DAY_CAP_MINUTES = 600;
export const AUSGLEICH_STRETCH_CAP_MINUTES = 360;
export const AUSGLEICH_BREAK_MINUTES = 30;

const MINUTE_MS = 60_000;

export interface AusgleichShiftInput {
  startMs: number;
  endMs: number;
  /** The vehicle the shift ran on; empty or missing counts as unknown. */
  vehicle?: string | null;
}

export interface AusgleichDayInput {
  /** `YYYY-MM-DD`, the calendar day of the row. */
  dateKey: string;
  /** Local midnight that opens the day. */
  dayStartMs: number;
  /** Local midnight that closes it (23 or 25 hours later on a DST night). */
  dayEndMs: number;
  /** The shifts the row shows; overlapping or touching ones are merged. */
  shifts: AusgleichShiftInput[];
  /** Paid minutes the row already shows (its Grundlohn before placement). */
  paidMinutes: number;
  /** True on a Sunday or a public holiday: the whole day is a premium window (rule d). */
  premiumAllDay?: boolean;
}

export interface AusgleichPlacementOptions {
  /** `settings_json.vehicle_switch_buffer_minutes` of the run, or its default. */
  switchBufferMinutes: number;
  /**
   * Rides of the driver that are on no row passed in (the neighbouring months'
   * part of a shift). Never padded; they count for overlap, buffer and stretch.
   */
  otherShifts?: AusgleichShiftInput[];
  /**
   * The night premium window in local wall-clock hours, e.g. 23 to 6 (rule d).
   * Passed in so the caller's own Lohnart bounds are the only ones; absent
   * means no night window is avoided.
   */
  nightWindow?: { startHour: number; endHour: number };
}

export type AusgleichSide = 'before' | 'after';

export type AusgleichRule =
  | 'no_shift'
  | 'day_cap'
  | 'midnight'
  | 'day_end'
  | 'inside_stretch'
  | 'stretch_from_previous_day'
  | 'overlap'
  | 'buffer'
  | 'joins_stretch'
  | 'stretch_cap';

export interface AusgleichDayPlacement {
  dateKey: string;
  ausgleichMin: number;
  side: AusgleichSide | null;
  /** The day's first start as the sheet shows it (moved when side is 'before'); null without shifts. */
  firstStartMs: number | null;
  /** The day's last end as the sheet shows it (moved when side is 'after'); null without shifts. */
  lastEndMs: number | null;
}

export interface AusgleichPlacementResult {
  /** One entry per input day, in input order. */
  days: AusgleichDayPlacement[];
  requestedMin: number;
  placedMin: number;
  remainderMin: number;
  /** requested % 15: the part never offered to a day, a rounding rest. */
  roundingRestMin: number;
  /** remainderMin - roundingRestMin: whole quarters the caps and rules refused. */
  refusedMin: number;
  /** Days that took at least one quarter. */
  daysUsed: number;
  /** Days carrying at least one shift. */
  workedDays: number;
}

interface Interval {
  startMs: number;
  endMs: number;
  vehicle: string;
}

interface Stretch {
  startMs: number;
  endMs: number;
  members: Interval[];
}

interface Context {
  days: AusgleichDayInput[];
  /** Each day's shifts, sorted and merged. */
  intervals: Interval[][];
  /** Every ride interval of the driver, days and others alike, sorted. */
  all: Interval[];
  /** The stretches of the rides alone. */
  stretches: Stretch[];
  bufferMs: number;
  /** Padding after the last shift ends at least this long before midnight (rule a). */
  dayEndWallMs: number;
  nightWindow: { startHour: number; endHour: number } | null;
}

function vehicleOf(v: string | null | undefined): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** Sorted, with overlapping and touching intervals merged; empty ones dropped. */
function normalise(shifts: AusgleichShiftInput[]): Interval[] {
  const sorted = shifts
    .filter(s => Number.isFinite(s.startMs) && Number.isFinite(s.endMs) && s.endMs > s.startMs)
    .map(s => ({ startMs: s.startMs, endMs: s.endMs, vehicle: vehicleOf(s.vehicle) }))
    .sort((a, b) => a.startMs - b.startMs);
  const merged: Interval[] = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (!last || s.startMs > last.endMs) {
      merged.push({ ...s });
    } else {
      last.endMs = Math.max(last.endMs, s.endMs);
      // A merged interval on two vehicles is on no single known vehicle.
      if (last.vehicle !== s.vehicle) last.vehicle = '';
    }
  }
  return merged;
}

/** Joined wherever less than the break lies between two intervals. */
function stretchesOf(intervals: Interval[]): Stretch[] {
  const sorted = [...intervals].sort((a, b) => a.startMs - b.startMs);
  const out: Stretch[] = [];
  const breakMs = AUSGLEICH_BREAK_MINUTES * MINUTE_MS;
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.startMs - last.endMs < breakMs) {
      last.endMs = Math.max(last.endMs, iv.endMs);
      last.members.push(iv);
    } else {
      out.push({ startMs: iv.startMs, endMs: iv.endMs, members: [iv] });
    }
  }
  return out;
}

function buildContext(days: AusgleichDayInput[], options: AusgleichPlacementOptions): Context {
  const raw = Number(options.switchBufferMinutes);
  const bufferMinutes = Number.isFinite(raw) ? Math.max(0, raw) : 0;
  const intervals = days.map(d => normalise(d.shifts));
  const all = [...intervals.flat(), ...normalise(options.otherShifts ?? [])].sort((a, b) => a.startMs - b.startMs);
  return {
    days,
    intervals,
    all,
    stretches: stretchesOf(all),
    bufferMs: bufferMinutes * MINUTE_MS,
    dayEndWallMs: Math.max(bufferMinutes, AUSGLEICH_BREAK_MINUTES) * MINUTE_MS,
    nightWindow: options.nightWindow ?? null,
  };
}

function sameKnownVehicle(a: Interval, b: Interval): boolean {
  return a.vehicle !== '' && a.vehicle === b.vehicle;
}

function padFor(padded: Interval, minutes: number, side: AusgleichSide): Interval {
  return side === 'before'
    ? { startMs: padded.startMs - minutes * MINUTE_MS, endMs: padded.startMs, vehicle: padded.vehicle }
    : { startMs: padded.endMs, endMs: padded.endMs + minutes * MINUTE_MS, vehicle: padded.vehicle };
}

/**
 * Overlap and switch buffer between a pad and another interval, or null.
 * With a side, the buffer is checked on the pad's outer side only: a ride on
 * the inner side lies beyond the padded ride, whose own gap the pad does not
 * change. Without a side (pad against pad) both sides count.
 */
function clash(pad: Interval, other: Interval, bufferMs: number, side?: AusgleichSide): 'overlap' | 'buffer' | null {
  if (other.startMs < pad.endMs && other.endMs > pad.startMs) return 'overlap';
  if (sameKnownVehicle(other, pad)) return null;
  const outerBefore = side !== 'after';
  const outerAfter = side !== 'before';
  if (outerBefore && other.endMs <= pad.startMs && pad.startMs - other.endMs < bufferMs) return 'buffer';
  if (outerAfter && other.startMs >= pad.endMs && other.startMs - pad.endMs < bufferMs) return 'buffer';
  return null;
}

/**
 * The first rule that `minutes` of padding on `side` of day `i` breaks, or
 * null when it fits. Checked against the rides only: rules a to c keep the
 * padding of the other days out of reach (see the header).
 */
function ruleBroken(ctx: Context, i: number, minutes: number, side: AusgleichSide): AusgleichRule | null {
  const day = ctx.days[i];
  const intervals = ctx.intervals[i];
  if (intervals.length === 0) return 'no_shift';
  if (minutes <= 0) return null;
  if (day.paidMinutes + minutes > AUSGLEICH_DAY_CAP_MINUTES) return 'day_cap';

  const padded = side === 'before' ? intervals[0] : intervals[intervals.length - 1];
  const pad = padFor(padded, minutes, side);
  if (side === 'before' && pad.startMs < day.dayStartMs) return 'midnight';
  if (side === 'after' && pad.endMs > day.dayEndMs - ctx.dayEndWallMs) return 'day_end';

  const own = ctx.stretches.find(s => s.members.includes(padded));
  if (!own) return 'joins_stretch';
  const atEdge = side === 'before' ? padded.startMs === own.startMs : padded.endMs === own.endMs;
  if (!atEdge) return 'inside_stretch';
  if (side === 'after' && own.startMs < day.dayStartMs) return 'stretch_from_previous_day';

  for (const other of ctx.all) {
    if (other === padded) continue;
    const why = clash(pad, other, ctx.bufferMs, side);
    if (why) return why;
  }

  const joined = stretchesOf([...ctx.all, pad]).find(s => s.members.includes(pad));
  if (!joined || joined.members.length !== own.members.length + 1) return 'joins_stretch';
  if (joined.endMs - joined.startMs > AUSGLEICH_STRETCH_CAP_MINUTES * MINUTE_MS) return 'stretch_cap';
  return null;
}

/** Whether a pad on day `i` touches a premium window: a premium day, or the night window of that date. */
function padTouchesPremium(ctx: Context, i: number, pad: Interval): boolean {
  const day = ctx.days[i];
  if (day.premiumAllDay) return true;
  const w = ctx.nightWindow;
  if (!w) return false;
  const [y, m, d] = day.dateKey.split('-').map(Number);
  const at = (hour: number) => new Date(y, m - 1, d, hour).getTime();
  const overlaps = (a: number, b: number) => pad.startMs < b && pad.endMs > a;
  // Wall-clock hours of the pad's own date: the early window and the late one.
  return overlaps(day.dayStartMs, at(w.endHour)) || overlaps(at(w.startHour), day.dayEndMs);
}

/**
 * The side a day's `minutes` go on: the sides the hard rules allow, then rule
 * d, then "before". Null when neither side fits.
 */
function chooseSide(ctx: Context, i: number, minutes: number): AusgleichSide | null {
  const intervals = ctx.intervals[i];
  if (intervals.length === 0 || minutes <= 0) return null;
  const before = ruleBroken(ctx, i, minutes, 'before') === null;
  const after = ruleBroken(ctx, i, minutes, 'after') === null;
  if (before && after) {
    const touchesBefore = padTouchesPremium(ctx, i, padFor(intervals[0], minutes, 'before'));
    const touchesAfter = padTouchesPremium(ctx, i, padFor(intervals[intervals.length - 1], minutes, 'after'));
    return touchesBefore && !touchesAfter ? 'after' : 'before';
  }
  return before ? 'before' : after ? 'after' : null;
}

/**
 * The first rule `minutes` of padding on `side` of day `index` would break, or
 * null when it fits. For tests and for a screen that wants to say why.
 */
export function ausgleichRuleFor(
  days: AusgleichDayInput[],
  options: AusgleichPlacementOptions,
  index: number,
  minutes: number,
  side: AusgleichSide,
): AusgleichRule | null {
  return ruleBroken(buildContext(days, options), index, minutes, side);
}

function capacityQuarters(ctx: Context, i: number, side: AusgleichSide): number {
  const limit = Math.floor(AUSGLEICH_DAY_CAP_MINUTES / AUSGLEICH_STEP_MINUTES);
  let q = 0;
  while (q < limit && ruleBroken(ctx, i, (q + 1) * AUSGLEICH_STEP_MINUTES, side) === null) q++;
  return q;
}

function requestedMinutes(ausgleichMinutes: number): number {
  return Number.isFinite(ausgleichMinutes) && ausgleichMinutes > 0 ? Math.round(ausgleichMinutes) : 0;
}

export function placeAusgleich(
  days: AusgleichDayInput[],
  ausgleichMinutes: number,
  options: AusgleichPlacementOptions,
): AusgleichPlacementResult {
  const ctx = buildContext(days, options);
  const requested = requestedMinutes(ausgleichMinutes);

  const caps = days.map((_, i) => {
    if (ctx.intervals[i].length === 0) return { before: 0, total: 0 };
    const before = capacityQuarters(ctx, i, 'before');
    const after = capacityQuarters(ctx, i, 'after');
    return { before, total: Math.max(before, after) };
  });

  // Water-fill: each quarter goes to the day holding the fewest, the earlier
  // date first among equals, until no quarter or no room is left.
  const order = days.map((_, i) => i).sort((a, b) => days[a].dateKey.localeCompare(days[b].dateKey) || a - b);
  const quarters = days.map(() => 0);
  let left = Math.floor(requested / AUSGLEICH_STEP_MINUTES);
  while (left > 0) {
    let pick = -1;
    for (const i of order) {
      if (quarters[i] >= caps[i].total) continue;
      if (pick === -1 || quarters[i] < quarters[pick]) pick = i;
    }
    if (pick === -1) break;
    quarters[pick]++;
    left--;
  }

  const placedDays: AusgleichDayPlacement[] = days.map((d, i) => {
    const intervals = ctx.intervals[i];
    const first = intervals[0];
    const last = intervals[intervals.length - 1];
    const minutes = quarters[i] * AUSGLEICH_STEP_MINUTES;
    const side: AusgleichSide | null = minutes === 0
      ? null
      : chooseSide(ctx, i, minutes) ?? (quarters[i] <= caps[i].before ? 'before' : 'after');
    return {
      dateKey: d.dateKey,
      ausgleichMin: minutes,
      side,
      firstStartMs: first ? first.startMs - (side === 'before' ? minutes * MINUTE_MS : 0) : null,
      lastEndMs: last ? last.endMs + (side === 'after' ? minutes * MINUTE_MS : 0) : null,
    };
  });

  const placed = placedDays.reduce((s, d) => s + d.ausgleichMin, 0);
  return {
    days: placedDays,
    requestedMin: requested,
    placedMin: placed,
    remainderMin: requested - placed,
    roundingRestMin: requested % AUSGLEICH_STEP_MINUTES,
    refusedMin: requested - placed - (requested % AUSGLEICH_STEP_MINUTES),
    daysUsed: placedDays.filter(d => d.ausgleichMin > 0).length,
    workedDays: ctx.intervals.filter(iv => iv.length > 0).length,
  };
}

/**
 * The read-back. Returns every rule the result breaks, as English sentences
 * for a test or a log; an empty list means the result may be shown.
 */
export function verifyAusgleichPlacement(
  days: AusgleichDayInput[],
  ausgleichMinutes: number,
  options: AusgleichPlacementOptions,
  result: AusgleichPlacementResult,
): string[] {
  const problems: string[] = [];
  const ctx = buildContext(days, options);
  const requested = requestedMinutes(ausgleichMinutes);

  if (result.days.length !== days.length) {
    return [`expected ${days.length} days, got ${result.days.length}`];
  }
  const placed = result.days.reduce((s, d) => s + d.ausgleichMin, 0);
  if (result.requestedMin !== requested) problems.push(`requested ${result.requestedMin} is not ${requested}`);
  if (result.placedMin !== placed) problems.push(`placedMin ${result.placedMin} is not the days' sum ${placed}`);
  if (placed + result.remainderMin !== requested) problems.push('placed + remainder is not the requested Ausgleich');
  if (result.remainderMin < 0) problems.push('the remainder is negative');
  if (result.roundingRestMin + result.refusedMin !== result.remainderMin) problems.push('roundingRestMin + refusedMin is not the remainder');
  if (result.roundingRestMin < 0 || result.roundingRestMin >= AUSGLEICH_STEP_MINUTES) problems.push(`roundingRestMin ${result.roundingRestMin} is not under one quarter`);
  if (result.refusedMin < 0 || result.refusedMin % AUSGLEICH_STEP_MINUTES !== 0) problems.push(`refusedMin ${result.refusedMin} is not a whole number of quarters`);
  const used = result.days.filter(d => d.ausgleichMin > 0).length;
  if (result.daysUsed !== used) problems.push(`daysUsed ${result.daysUsed} is not ${used}`);
  const worked = ctx.intervals.filter(iv => iv.length > 0).length;
  if (result.workedDays !== worked) problems.push(`workedDays ${result.workedDays} is not ${worked}`);

  const fits = (i: number, minutes: number, side: AusgleichSide) => ruleBroken(ctx, i, minutes, side) === null;
  const canTakeMore = result.days.map((d, i) => {
    if (ctx.intervals[i].length === 0) return false;
    const next = d.ausgleichMin + AUSGLEICH_STEP_MINUTES;
    return fits(i, next, 'before') || fits(i, next, 'after');
  });

  const pads: { day: number; pad: Interval }[] = [];
  result.days.forEach((d, i) => {
    const intervals = ctx.intervals[i];
    const label = d.dateKey;
    if (d.dateKey !== days[i].dateKey) problems.push(`day ${i} is ${d.dateKey}, expected ${days[i].dateKey}`);
    if (d.ausgleichMin < 0 || d.ausgleichMin % AUSGLEICH_STEP_MINUTES !== 0) {
      problems.push(`${label}: ${d.ausgleichMin} minutes is not a whole number of quarters`);
    }
    const first = intervals[0];
    const last = intervals[intervals.length - 1];
    if (d.ausgleichMin === 0) {
      if (d.side !== null) problems.push(`${label}: a side without minutes`);
      if (d.firstStartMs !== (first ? first.startMs : null)) problems.push(`${label}: the shown start moved without minutes`);
      if (d.lastEndMs !== (last ? last.endMs : null)) problems.push(`${label}: the shown end moved without minutes`);
      return;
    }
    if (!first || !last) { problems.push(`${label}: placed on a day without a shift`); return; }
    if (d.side === null) { problems.push(`${label}: minutes without a side`); return; }
    const why = ruleBroken(ctx, i, d.ausgleichMin, d.side);
    if (why !== null) problems.push(`${label}: ${d.side} breaks ${why}`);
    const wanted = chooseSide(ctx, i, d.ausgleichMin);
    if (wanted !== null && d.side !== wanted) {
      problems.push(wanted === 'before'
        ? `${label}: placed after although before fits`
        : `${label}: placed before although after fits and keeps the pad out of a premium window`);
    }
    const wantStart = first.startMs - (d.side === 'before' ? d.ausgleichMin * MINUTE_MS : 0);
    const wantEnd = last.endMs + (d.side === 'after' ? d.ausgleichMin * MINUTE_MS : 0);
    if (d.firstStartMs !== wantStart) problems.push(`${label}: the shown start does not match the side and the minutes`);
    if (d.lastEndMs !== wantEnd) problems.push(`${label}: the shown end does not match the side and the minutes`);
    pads.push({ day: i, pad: padFor(d.side === 'before' ? first : last, d.ausgleichMin, d.side) });
  });

  // Pad against pad, and every padded stretch as a whole: what one day's own
  // check cannot see.
  for (let a = 0; a < pads.length; a++) {
    for (let b = a + 1; b < pads.length; b++) {
      const why = clash(pads[a].pad, pads[b].pad, ctx.bufferMs);
      if (why) {
        const names = `${result.days[pads[a].day].dateKey} and ${result.days[pads[b].day].dateKey}`;
        problems.push(`${names}: the paddings ${why === 'overlap' ? 'overlap' : 'break the switch buffer'}`);
      }
    }
  }
  const padSet = new Set(pads.map(p => p.pad));
  for (const s of stretchesOf([...ctx.all, ...padSet])) {
    const padsInside = s.members.filter(m => padSet.has(m)).length;
    if (padsInside > 1) problems.push(`one stretch holds ${padsInside} paddings`);
    if (padsInside > 0 && s.endMs - s.startMs > AUSGLEICH_STRETCH_CAP_MINUTES * MINUTE_MS) {
      problems.push(`a padded stretch of ${Math.round((s.endMs - s.startMs) / MINUTE_MS)} minutes exceeds ${AUSGLEICH_STRETCH_CAP_MINUTES}`);
    }
  }

  // Evenness: a day more than one quarter behind another must be full.
  result.days.forEach((a, i) => {
    result.days.forEach((b, j) => {
      if (i === j || !canTakeMore[j]) return;
      if (a.ausgleichMin > b.ausgleichMin + AUSGLEICH_STEP_MINUTES) {
        problems.push(`${b.dateKey} holds ${b.ausgleichMin} beside ${a.dateKey}'s ${a.ausgleichMin} and could take more`);
      }
    });
  });

  // A remainder of a quarter or more is allowed only when no day can take one more.
  if (result.remainderMin >= AUSGLEICH_STEP_MINUTES) {
    const open = canTakeMore.findIndex(Boolean);
    if (open !== -1) problems.push(`${result.remainderMin} minutes left over while ${result.days[open].dateKey} could take more`);
  }
  return problems;
}

/**
 * A placement read back by `verifyAusgleichPlacement` before anything uses it.
 * One the read-back refuses is replaced by "nothing placed": the whole figure
 * stays the remainder, so a defect in the placer can never move a minute onto
 * a day. `problems` says why, for a log.
 */
export function guardAusgleichPlacement(
  days: AusgleichDayInput[],
  ausgleichMinutes: number,
  options: AusgleichPlacementOptions,
  placement: AusgleichPlacementResult,
): { result: AusgleichPlacementResult; problems: string[] } {
  const problems = verifyAusgleichPlacement(days, ausgleichMinutes, options, placement);
  if (problems.length === 0) return { result: placement, problems };
  const nothing = placeAusgleich(days, 0, options);
  return {
    result: {
      ...nothing,
      requestedMin: placement.requestedMin,
      remainderMin: placement.requestedMin,
      roundingRestMin: placement.requestedMin % AUSGLEICH_STEP_MINUTES,
      refusedMin: placement.requestedMin - (placement.requestedMin % AUSGLEICH_STEP_MINUTES),
    },
    problems,
  };
}

/** `placeAusgleich` through `guardAusgleichPlacement`: what the screen calls. */
export function placeAusgleichChecked(
  days: AusgleichDayInput[],
  ausgleichMinutes: number,
  options: AusgleichPlacementOptions,
): { result: AusgleichPlacementResult; problems: string[] } {
  return guardAusgleichPlacement(days, ausgleichMinutes, options, placeAusgleich(days, ausgleichMinutes, options));
}

// ── Applying a placement to the sheet's day rows ────────────────────────────

/** The columns of a Stundennachweis day row this module may change. */
export interface AusgleichRowLike {
  von1: string; bis1: string;
  von2: string; bis2: string;
  von3: string; bis3: string;
  grundlohn: string;
}

function hhmmFromMinutes(m: number): string {
  if (m <= 0) return '';
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function minutesFromHhmm(s: string): number {
  const m = /^(\d+):(\d{2})/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

const BIS_KEYS = ['bis3', 'bis2', 'bis1'] as const;

/**
 * The rows with the placed minutes shown: Grundlohn grows by them, the first
 * `von` moves earlier or the last filled `bis` moves later, and every other
 * column — the night, 0–4, Sunday, holiday and Christmas buckets included — is
 * copied untouched. That is rule 5: the padding is Lohnart 1000 and nothing
 * else, even where it falls inside the night window. Rows and placement days
 * are matched by position; a placement of another length changes nothing.
 * The input rows are not modified.
 */
export function applyAusgleichToRows<T extends AusgleichRowLike>(
  rows: T[],
  placement: AusgleichPlacementResult | null,
): T[] {
  if (!placement || placement.days.length !== rows.length) return rows.map(r => ({ ...r }));
  return rows.map((row, i) => {
    const day = placement.days[i];
    if (day.ausgleichMin <= 0 || day.side === null) return { ...row };
    const next: T = { ...row, grundlohn: hhmmFromMinutes(minutesFromHhmm(row.grundlohn) + day.ausgleichMin) };
    if (day.side === 'before' && day.firstStartMs !== null) {
      next.von1 = clockOf(day.firstStartMs);
    } else if (day.side === 'after' && day.lastEndMs !== null) {
      const key = BIS_KEYS.find(k => row[k] !== '');
      if (key) next[key] = clockOf(day.lastEndMs);
    }
    return next;
  });
}
