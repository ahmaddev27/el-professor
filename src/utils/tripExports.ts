/**
 * What a trip the fleet manager exported in Reidey reads as on screen
 * (`public.partner_trip_exports`, 20261225100000). Pure.
 *
 * A withdrawn export whose trip is still in the Fahrtenbuch is not offered for a
 * new link; a link that already exists stays and stays visible.
 */

/** `partner_trip_exports_state_check`. */
export type TripExportState = 'exported' | 'withdrawn';

/** Trip id to the state of its export. A trip without an export has no entry. */
export type TripExportMarks = ReadonlyMap<string, TripExportState>;

export const TRIP_EXPORT_BADGE_KEYS = {
  exported: 'tripExport.badge.exported',
  withdrawn: 'tripExport.badge.withdrawn',
} as const satisfies Record<TripExportState, string>;

/**
 * Every value of `partner_trip_exports_outcome_check`: the sentence for a trip
 * that was exported and is not in the Fahrtenbuch, null for an outcome that
 * needs no notice.
 */
export const TRIP_EXPORT_NOTICE_KEYS = {
  written: null,
  day_uploaded: 'tripExport.notice.reason.dayUploaded',
  refused_simulated_week: 'tripExport.notice.reason.simulatedWeek',
  not_storable: 'tripExport.notice.reason.notStorable',
  failed: 'tripExport.notice.reason.failed',
  retries_exhausted: 'tripExport.notice.reason.retriesExhausted',
  never_written: null,
  removed: null,
  kept_linked: null,
  kept_in_use: null,
} as const;

export type TripExportOutcome = keyof typeof TRIP_EXPORT_NOTICE_KEYS;

export type NotWrittenOutcome = {
  [K in TripExportOutcome]: (typeof TRIP_EXPORT_NOTICE_KEYS)[K] extends null ? never : K
}[TripExportOutcome];

export const NOT_WRITTEN_OUTCOMES = (Object.keys(TRIP_EXPORT_NOTICE_KEYS) as TripExportOutcome[])
  .filter((outcome): outcome is NotWrittenOutcome => TRIP_EXPORT_NOTICE_KEYS[outcome] !== null);

export interface NotWrittenCount {
  outcome: NotWrittenOutcome;
  count: number;
}

/** Counts per reason in the map's order; a reason nothing has is left out. */
export function countNotWritten(rows: readonly { outcome: string | null }[]): NotWrittenCount[] {
  return NOT_WRITTEN_OUTCOMES
    .map(outcome => ({ outcome, count: rows.filter(row => row.outcome === outcome).length }))
    .filter(entry => entry.count > 0);
}

/** The items a note may be offered: every one not withdrawn, plus those it already links. */
export function offeredForLinking<T>(
  items: readonly T[],
  tripIdOf: (item: T) => string,
  marks: TripExportMarks,
  isLinked: (tripId: string) => boolean = () => false,
): T[] {
  return items.filter(item => {
    const id = tripIdOf(item);
    return marks.get(id) !== 'withdrawn' || isLinked(id);
  });
}
