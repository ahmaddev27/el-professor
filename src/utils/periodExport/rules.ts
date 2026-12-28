/**
 * The constants the database decides by, restated for the screen. A test reads
 * `20261224130000` and `20261224140000` migrations and fails when the two part.
 */
import { WINDOW_DAYS } from '../../../supabase/functions/_shared/uber-pull-core';

/** The morning pull rewrites a day on the seven mornings after it; one more for a run in progress. */
export const CORRECTION_DAYS = WINDOW_DAYS + 1;
/** The longest period one document may cover, both ends counted. */
export const MAX_PERIOD_DAYS = 366;
