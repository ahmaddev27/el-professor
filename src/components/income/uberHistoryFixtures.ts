/** An invented, round waiting report in the shape of `uber_history_company_report()`. */
const pair = (rows: number, cents: number) => ({ rows, cents });

export function validReport() {
  return {
    ok: true,
    planned: true,
    phase: 'wait_approval',
    approved: false,
    fingerprint: 'a'.repeat(64),
    view: {
      from: '2026-03-02',
      to: '2026-05-31',
      days_total: 91,
      days_incomplete: 2,
      replaced: { weekly_rows: 4, rows_deleted: 8, rows_inserted: 12, cents_deleted: 100000, cents_inserted: 123400 },
      held_weekly_rows: { sum_differs: 3, span_not_staged: 0, before_reachable: 1, not_reported: 0, manual_rows: 0, not_linked: 0 },
      sum_differs: { stored_cents: 50000, uber_cents: 51000 },
      changed_days: { count: 5, cents_before: 20000, cents_after: 22000, largest_drop_cents: 1500 },
      kept_reported_empty: 6,
      kept_type_missing: 0,
      weeks_changed_since_approval: 0,
      hand_copies: pair(7, 70000),
      hand_held: {
        week_not_whole: pair(0, 0), no_uber: pair(2, 20000), not_linked: pair(0, 0), name_shared: pair(0, 0),
        typed_twice: pair(0, 0), differs: pair(0, 0), mixed_week: pair(0, 0), not_rebuilt: pair(0, 0), copy_needs_approval: pair(0, 0),
      },
      weeks: [
        { monday: '2026-03-02', replaced_weekly_rows: 2, held_weekly_rows: 1, changed_days: 3, days_incomplete: 0, hand_copy_rows: 4, hand_held_rows: 0 },
        { monday: '2026-03-09', replaced_weekly_rows: 2, held_weekly_rows: 3, changed_days: 2, days_incomplete: 2, hand_copy_rows: 3, hand_held_rows: 2 },
      ],
    },
  };
}
