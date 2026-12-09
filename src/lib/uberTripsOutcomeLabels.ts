import type { TranslationKey } from '../i18n';
import { DOCUMENTED_UNRULED_STATUSES } from '../../supabase/functions/_shared/uber-trips-core';

/**
 * The word for every outcome a trips-pull run may end in
 * (`uber_trip_pull_runs_outcome_check`, 20261209100000).
 * `src/i18n/storedCodeLabels.test.ts` holds it to the CHECK's whole domain.
 */
export const UBER_TRIPS_OUTCOME_KEYS = {
  imported: 'imp.pull.outcome.imported',
  unchanged: 'imp.pull.outcome.unchanged',
  nothing_to_import: 'imp.pull.outcome.nothing_to_import',
  day_uploaded: 'imp.pull.outcome.day_uploaded',
  partner_not_ready: 'imp.pull.outcome.partner_not_ready',
  not_connected: 'imp.pull.outcome.not_connected',
  seal_unreadable: 'imp.pull.outcome.seal_unreadable',
  token_rejected: 'imp.pull.outcome.token_rejected',
  partner_refused: 'imp.pull.outcome.partner_refused',
  partner_unavailable: 'imp.pull.outcome.partner_unavailable',
  partner_malformed: 'imp.pull.outcome.partner_malformed',
  company_blocked: 'imp.pull.outcome.company_blocked',
  refused: 'imp.pull.outcome.refused',
  failed: 'imp.pull.outcome.failed',
  unknown_status: 'imp.pull.outcome.unknown_status',
} as const satisfies Record<string, TranslationKey>;

/** The reasons a day can be held back (`held_back[].reason`). */
export const UBER_TRIPS_HELD_REASON_KEYS = {
  day_uploaded: 'imp.pull.reason.day_uploaded',
  partner_not_ready: 'imp.pull.reason.partner_not_ready',
  simulated_week: 'imp.pull.reason.simulated_week',
} as const satisfies Record<string, TranslationKey>;

/** Outcomes that are a problem a person should see rather than a normal answer. */
const NORMAL: ReadonlySet<string> = new Set(['imported', 'unchanged', 'nothing_to_import']);

export function uberTripsOutcomeKey(outcome: string): TranslationKey | null {
  return Object.prototype.hasOwnProperty.call(UBER_TRIPS_OUTCOME_KEYS, outcome)
    ? UBER_TRIPS_OUTCOME_KEYS[outcome as keyof typeof UBER_TRIPS_OUTCOME_KEYS] : null;
}

export function uberTripsOutcomeTone(outcome: string): 'positive' | 'caution' | 'critical' {
  if (NORMAL.has(outcome)) return 'positive';
  return outcome === 'day_uploaded' || outcome === 'partner_not_ready' || outcome === 'unknown_status'
    ? 'caution' : 'critical';
}

/**
 * The words Uber's documentation lists for a trip's status that the pull has no
 * rule for (Vehicle Suppliers, Performance Based Reports, trip activity). A held
 * day names its word; the card says whether Uber documents it.
 */
// One list, the edge's: the card and the job cannot disagree about which words Uber documents.
export const DOCUMENTED_UNRULED_WORDS: readonly string[] = DOCUMENTED_UNRULED_STATUSES;

export interface UnknownStatusDetail { readonly count: number; readonly word: string }

/**
 * The detail of a run settled `unknown_status`, `<count>|<word>`, or null for
 * anything that does not read exactly so: a count of one to six digits without a
 * leading zero, a bar, a word of at most 64 code points.
 */
export function parseUnknownStatusDetail(detail: string | null | undefined): UnknownStatusDetail | null {
  const m = typeof detail === 'string' ? /^([1-9]\d{0,5})\|([^|]+)$/.exec(detail) : null;
  if (!m || [...m[2]].length > 64) return null;
  return { count: Number(m[1]), word: m[2] };
}

export const isDocumentedUnruledWord = (word: string): boolean => DOCUMENTED_UNRULED_WORDS.includes(word);

/** The pulled trip's cancellation word as the screen needs it. */
export interface PulledCancellationFacts {
  readonly is_canceled: boolean;
  readonly raw_data_json?: Record<string, unknown> | null;
}

/** `Storniert (Fahrgast|Fahrer)` for a cancelled trip the pull stored, else null. */
export function pulledCancellationLabelKey(trip: PulledCancellationFacts): TranslationKey | null {
  if (!trip.is_canceled) return null;
  const word = trip.raw_data_json?.uber_trip_status;
  if (word === 'rider_cancelled') return 'imp.trips.status.canceledByRider';
  return word === 'driver_cancelled' ? 'imp.trips.status.canceledByDriver' : null;
}

/** `YYYY-MM-DD` as `DD.MM.YYYY`. */
export function germanDay(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}.${m}.${y}`;
}

/**
 * An open run older than this was cut off (the worker is stopped at 60 s) and
 * the next tick claims it again. The database's `uber_trip_open_run_stale_after()`
 * holds the same ten minutes; `uberTripsPullCard.render.test.ts` compares them.
 */
export const OPEN_RUN_STALE_MS = 10 * 60 * 1000;

/** An unsettled run whose claim is older than `OPEN_RUN_STALE_MS`; an unreadable time is not called interrupted. */
export function isInterruptedRun(outcome: string | null, claimedAt: string | null | undefined, nowMs: number): boolean {
  if (outcome !== null || !claimedAt) return false;
  const claimed = Date.parse(claimedAt);
  return Number.isFinite(claimed) && nowMs - claimed > OPEN_RUN_STALE_MS;
}
