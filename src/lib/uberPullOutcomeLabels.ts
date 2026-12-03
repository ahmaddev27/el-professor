import type { TranslationKey } from '../i18n';

/**
 * The word for every outcome a morning pull run may end in
 * (`uber_pull_runs_outcome_check`, last restated by 20261130100000).
 *
 * One map for every screen that names an outcome: the company's own pull card
 * on Einstellungen, and since panel phase 2 the platform's "Reidey & Uber"
 * card on the company page. `src/i18n/storedCodeLabels.test.ts` holds it to the
 * CHECK's whole domain, so a code the database allows never prints raw.
 */
export const UBER_PULL_OUTCOME_KEYS = {
  imported: 'settings.uberPull.outcome.imported',
  imported_with_gap: 'settings.uberPull.outcome.imported_with_gap',
  nothing_to_import: 'settings.uberPull.outcome.nothing_to_import',
  blocked_unlinked: 'settings.uberPull.outcome.blocked_unlinked',
  blocked_unmatched: 'settings.uberPull.outcome.blocked_unmatched',
  unchanged: 'settings.uberPull.outcome.unchanged',
  already_imported: 'settings.uberPull.outcome.already_imported',
  not_connected: 'settings.uberPull.outcome.not_connected',
  seal_unreadable: 'settings.uberPull.outcome.seal_unreadable',
  token_rejected: 'settings.uberPull.outcome.token_rejected',
  partner_refused: 'settings.uberPull.outcome.partner_refused',
  partner_unavailable: 'settings.uberPull.outcome.partner_unavailable',
  partner_malformed: 'settings.uberPull.outcome.partner_malformed',
  company_blocked: 'settings.uberPull.outcome.company_blocked',
  refused: 'settings.uberPull.outcome.refused',
  failed: 'settings.uberPull.outcome.failed',
} as const satisfies Record<string, TranslationKey>;

/** The word for an outcome, or null for a code this build does not know (shown raw). */
export function uberPullOutcomeKey(outcome: string | null): TranslationKey | null {
  return outcome !== null && Object.prototype.hasOwnProperty.call(UBER_PULL_OUTCOME_KEYS, outcome)
    ? UBER_PULL_OUTCOME_KEYS[outcome as keyof typeof UBER_PULL_OUTCOME_KEYS]
    : null;
}
