/**
 * The constants the database decides by, restated for the screen. A test reads
 * `20261224130000` and `20261224140000` migrations and fails when the two part.
 */
import { WINDOW_DAYS } from '../../../supabase/functions/_shared/uber-pull-core';

/** The morning pull rewrites a day on the seven mornings after it; one more for a run in progress. */
export const CORRECTION_DAYS = WINDOW_DAYS + 1;
/** The longest period one document may cover, both ends counted. */
export const MAX_PERIOD_DAYS = 366;

/** Every refusal the four RPCs answer with, `platform_session_not_allowed` being their one exception hint. */
export const INVOICE_REASONS = [
  'not_authorized', 'platform_session_not_allowed', 'range_too_long', 'invalid_request',
  'request_id_conflict', 'request_cancelled', 'period_not_over', 'period_in_correction_window', 'history_open',
  'series_not_set', 'letterhead_incomplete', 'overlapping_invoice', 'multi_day_row_cut',
  'no_uber_rows', 'figures_changed', 'not_found', 'series_in_use',
] as const;
export type InvoiceReason = (typeof INVOICE_REASONS)[number];
