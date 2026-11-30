/**
 * The pure half of "split a weekly Uber row into its days".
 *
 * The old weekly import left one row per driver and type for a stretch of one
 * business week, and the stretch could be shorter than seven days. The Umsätze
 * day view cannot place such a row on a day, so the history button swaps each
 * span for day rows (`income_import_uber_split_week`). What the swap needs from
 * the browser is decided here; the database holds every rule that protects data.
 */
import type { TranslationKey } from '../i18n';
import { mondayOf } from '../../supabase/functions/_shared/uber-earnings-core';
import type { IncomeImportRow, IncomeImportType } from '../utils/uberEarningsImport';

export type Cents = Record<IncomeImportType, number>;

/** One stored multi-day Uber row: the stretch it covers and the partner's id of its driver. */
export interface WeeklyRow { start: string; end: string; driverKey: string }

/** A stretch several weekly rows share, with the drivers whose rows are in it. */
export interface WeekSpan { from: string; to: string; keys: string[] }

/** A stretch left as it was, and why. `detail` is a fixed code or a count, never a name. */
export interface KeptWeek { from: string; to: string; reason: TranslationKey; detail?: string }

/** A converted stretch whose figures Uber has corrected since the weekly row was written. */
export interface ChangedWeek { from: string; to: string; before: Cents; after: Cents }

export interface SplitReport { converted: number; kept: KeptWeek[]; changed: ChangedWeek[] }

export type SplitResult =
  | { ok: true; deleted: number; inserted: number; before: Cents; after: Cents }
  | { ok: false; reason: TranslationKey; detail?: string };

export const emptySplitReport = (): SplitReport => ({ converted: 0, kept: [], changed: [] });

const TYPES: readonly IncomeImportType[] = ['umsatz', 'aktionen', 'trinkgeld', 'bargeld'];

/** Rows that cover more than one day; a one-day row is already what we want. */
export function weeklyRowsOf(
  rows: ReadonlyArray<{ start: string; end: string; driverKey: string | null | undefined }>,
): WeeklyRow[] {
  const weekly: WeeklyRow[] = [];
  for (const r of rows) {
    if (r.start !== r.end && typeof r.driverKey === 'string' && r.driverKey !== '') {
      weekly.push({ start: r.start, end: r.end, driverKey: r.driverKey });
    }
  }
  return weekly;
}

/**
 * Valid stretches oldest first, and the ones that are not safe to convert: a
 * stretch that is not inside one Monday-to-Sunday week (the database would
 * refuse it) or that has not ended on a completed operating day (its day rows
 * would not all exist yet).
 */
export function planSpans(rows: readonly WeeklyRow[], through: string): { spans: WeekSpan[]; kept: KeptWeek[] } {
  const bySpan = new Map<string, WeekSpan>();
  for (const { start, end, driverKey } of rows) {
    const id = `${start}|${end}`;
    const span = bySpan.get(id) ?? { from: start, to: end, keys: [] };
    if (!span.keys.includes(driverKey)) span.keys.push(driverKey);
    bySpan.set(id, span);
  }
  const spans: WeekSpan[] = [];
  const kept: KeptWeek[] = [];
  for (const span of [...bySpan.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to))) {
    if (span.from > span.to || mondayOf(span.from) !== mondayOf(span.to)) {
      kept.push({ from: span.from, to: span.to, reason: 'import.earnings.split.notOneWeek' });
    } else if (span.to > through) {
      kept.push({ from: span.from, to: span.to, reason: 'import.earnings.split.notFinished' });
    } else spans.push(span);
  }
  return { spans, kept };
}

/** Only the span's own drivers, only one-day rows, only days inside the span. */
export function rowsForSpan(rows: readonly IncomeImportRow[], span: WeekSpan): IncomeImportRow[] {
  return rows.filter(r =>
    span.keys.includes(r.external_driver_id) && r.period_start === r.period_end
    && r.period_start >= span.from && r.period_start <= span.to);
}

/** How many of the span's drivers have no day figure at all, so keep their weekly row. */
export function driversWithoutDays(rows: readonly IncomeImportRow[], span: WeekSpan): number {
  const present = new Set(rows.map(r => r.external_driver_id));
  return span.keys.filter(k => !present.has(k)).length;
}

export const sameCents = (a: Cents, b: Cents) => TYPES.every(t => a[t] === b[t]);

/** A figure the screen can read: all four integers, or the answer is no answer. */
function readCents(value: unknown): Cents | null {
  const v = (value ?? {}) as Record<string, unknown>;
  const out = {} as Cents;
  for (const t of TYPES) {
    if (typeof v[t] !== 'number' || !Number.isInteger(v[t])) return null;
    out[t] = v[t] as number;
  }
  return out;
}

/** Anything but the exact shape is a failure: "converted" is a claim. */
export function readSplitAnswer(data: unknown): SplitResult {
  const a = (data ?? {}) as { ok?: unknown; deleted?: unknown; inserted?: unknown; before?: unknown; after?: unknown };
  const before = readCents(a.before);
  const after = readCents(a.after);
  if (a.ok !== true || typeof a.deleted !== 'number' || typeof a.inserted !== 'number' || !before || !after) {
    return { ok: false, reason: 'inc.uber.err.generic' };
  }
  return { ok: true, deleted: a.deleted, inserted: a.inserted, before, after };
}

/** `Umsatz 500,00 € → 450,00 €` for each type that moved; the words are domain vocabulary. */
const FIGURE_LABEL: Record<IncomeImportType, string> = {
  umsatz: 'Umsatz', aktionen: 'Aktionen', trinkgeld: 'Trinkgeld', bargeld: 'Bargeld',
};

export function changedFiguresLabel(c: ChangedWeek, formatCents: (cents: number) => string): string {
  return TYPES.filter(t => c.before[t] !== c.after[t])
    .map(t => `${FIGURE_LABEL[t]} ${formatCents(c.before[t])} → ${formatCents(c.after[t])}`)
    .join(', ');
}
