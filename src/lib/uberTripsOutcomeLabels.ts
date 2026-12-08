import type { TranslationKey } from '../i18n';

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
} as const satisfies Record<string, TranslationKey>;

/** The two reasons a day can be held back (`held_back[].reason`). */
export const UBER_TRIPS_HELD_REASON_KEYS = {
  day_uploaded: 'imp.pull.reason.day_uploaded',
  partner_not_ready: 'imp.pull.reason.partner_not_ready',
} as const satisfies Record<string, TranslationKey>;

/** Outcomes that are a problem a person should see rather than a normal answer. */
const NORMAL: ReadonlySet<string> = new Set(['imported', 'unchanged', 'nothing_to_import']);

export function uberTripsOutcomeKey(outcome: string): TranslationKey | null {
  return Object.prototype.hasOwnProperty.call(UBER_TRIPS_OUTCOME_KEYS, outcome)
    ? UBER_TRIPS_OUTCOME_KEYS[outcome as keyof typeof UBER_TRIPS_OUTCOME_KEYS] : null;
}

export function uberTripsOutcomeTone(outcome: string): 'positive' | 'caution' | 'critical' {
  if (NORMAL.has(outcome)) return 'positive';
  return outcome === 'day_uploaded' || outcome === 'partner_not_ready' ? 'caution' : 'critical';
}

/** `YYYY-MM-DD` as `DD.MM.YYYY`. */
export function germanDay(day: string): string {
  const [y, m, d] = day.split('-');
  return `${d}.${m}.${y}`;
}
