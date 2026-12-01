/**
 * The company administrator's yes to the Uber history rebuild (owner, 01.12.2026).
 *
 * The server measures and stages Uber's days by itself. When a company's plan
 * waits, `uber_history_company_report()` returns a report of what the rebuild
 * would do, and `uber_history_company_approve(fingerprint)` says yes to all of
 * it at once. The browser never computes the fingerprint: it echoes the string
 * it was given, so the yes is for exactly the report that was shown.
 *
 * An answer that does not match the contract is a failure, never a report with
 * made-up zeros.
 */
import { supabase } from './supabase';

export const APPROVE_REASONS = [
  'approved',
  'not_authorized',
  'platform_session_not_allowed',
  'not_waiting',
  'report_changed',
] as const;
export type ApproveReason = (typeof APPROVE_REASONS)[number];

export const HELD_WEEKLY_KEYS = [
  'sum_differs', 'span_not_staged', 'before_reachable', 'not_reported', 'manual_rows', 'not_linked',
] as const;
export type HeldWeeklyKey = (typeof HELD_WEEKLY_KEYS)[number];

export const HAND_HELD_KEYS = [
  'week_not_whole', 'no_uber', 'not_linked', 'name_shared', 'typed_twice',
  'differs', 'mixed_week', 'not_rebuilt', 'copy_needs_approval',
] as const;
export type HandHeldKey = (typeof HAND_HELD_KEYS)[number];

export interface RowsAndCents { rows: number; cents: number }

export interface UberHistoryWeek {
  monday: string;
  replacedWeeklyRows: number;
  heldWeeklyRows: number;
  changedDays: number;
  daysIncomplete: number;
  handCopyRows: number;
  handHeldRows: number;
}

export interface UberHistoryView {
  from: string;
  to: string;
  daysTotal: number;
  daysIncomplete: number;
  /** Weeks that moved but not as the last approval saw them: not applied, shown again for a new yes. */
  weeksChangedSinceApproval: number;
  replaced: { weeklyRows: number; rowsDeleted: number; rowsInserted: number; centsDeleted: number; centsInserted: number };
  heldWeeklyRows: Record<HeldWeeklyKey, number>;
  sumDiffers: { storedCents: number; uberCents: number };
  changedDays: { count: number; centsBefore: number; centsAfter: number; largestDropCents: number };
  keptReportedEmpty: number;
  /** Driver-days kept because Uber's day lacks a type the stored day holds with a figure. */
  keptTypeMissing: number;
  handCopies: RowsAndCents;
  handHeld: Record<HandHeldKey, RowsAndCents>;
  weeks: UberHistoryWeek[];
}

export type UberHistoryReadResult =
  | { kind: 'waiting'; fingerprint: string; view: UberHistoryView }
  | { kind: 'nothing' }
  | { kind: 'failed' };

export type UberHistoryApproveResult =
  | { kind: 'answered'; ok: boolean; reason: ApproveReason }
  | { kind: 'failed' };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
const isoDay = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);

function readInts<K extends string>(source: unknown, keys: readonly K[]): Record<K, number> | null {
  if (!isObj(source)) return null;
  const out = {} as Record<K, number>;
  for (const key of keys) {
    const value = int(source[key]);
    if (value === null) return null;
    out[key] = value;
  }
  return out;
}

function readRowsAndCents(source: unknown): RowsAndCents | null {
  const parsed = readInts(source, ['rows', 'cents'] as const);
  return parsed;
}

function readHandHeld(source: unknown): Record<HandHeldKey, RowsAndCents> | null {
  if (!isObj(source)) return null;
  const out = {} as Record<HandHeldKey, RowsAndCents>;
  for (const key of HAND_HELD_KEYS) {
    const value = readRowsAndCents(source[key]);
    if (!value) return null;
    out[key] = value;
  }
  return out;
}

function readWeek(source: unknown): UberHistoryWeek | null {
  if (!isObj(source)) return null;
  const monday = isoDay(source.monday);
  const n = readInts(source, [
    'replaced_weekly_rows', 'held_weekly_rows', 'changed_days', 'days_incomplete', 'hand_copy_rows', 'hand_held_rows',
  ] as const);
  if (!monday || !n) return null;
  return {
    monday,
    replacedWeeklyRows: n.replaced_weekly_rows,
    heldWeeklyRows: n.held_weekly_rows,
    changedDays: n.changed_days,
    daysIncomplete: n.days_incomplete,
    handCopyRows: n.hand_copy_rows,
    handHeldRows: n.hand_held_rows,
  };
}

function readWeeks(source: unknown): UberHistoryWeek[] | null {
  if (!Array.isArray(source)) return null;
  const weeks = source.map(readWeek);
  return weeks.every((w): w is UberHistoryWeek => w !== null) ? weeks : null;
}

export function parseUberHistoryView(source: unknown): UberHistoryView | null {
  if (!isObj(source)) return null;
  const from = isoDay(source.from);
  const to = isoDay(source.to);
  const days = readInts(source, [
    'days_total', 'days_incomplete', 'kept_reported_empty', 'kept_type_missing', 'weeks_changed_since_approval',
  ] as const);
  const replaced = readInts(source.replaced, ['weekly_rows', 'rows_deleted', 'rows_inserted', 'cents_deleted', 'cents_inserted'] as const);
  const held = readInts(source.held_weekly_rows, HELD_WEEKLY_KEYS);
  const sums = readInts(source.sum_differs, ['stored_cents', 'uber_cents'] as const);
  const changed = readInts(source.changed_days, ['count', 'cents_before', 'cents_after', 'largest_drop_cents'] as const);
  const copies = readRowsAndCents(source.hand_copies);
  const handHeld = readHandHeld(source.hand_held);
  const weeks = readWeeks(source.weeks);
  if (!from || !to || !days || !replaced || !held || !sums || !changed || !copies || !handHeld || !weeks) return null;
  return {
    from, to,
    daysTotal: days.days_total,
    daysIncomplete: days.days_incomplete,
    weeksChangedSinceApproval: days.weeks_changed_since_approval,
    replaced: {
      weeklyRows: replaced.weekly_rows, rowsDeleted: replaced.rows_deleted, rowsInserted: replaced.rows_inserted,
      centsDeleted: replaced.cents_deleted, centsInserted: replaced.cents_inserted,
    },
    heldWeeklyRows: held,
    sumDiffers: { storedCents: sums.stored_cents, uberCents: sums.uber_cents },
    changedDays: {
      count: changed.count, centsBefore: changed.cents_before, centsAfter: changed.cents_after,
      largestDropCents: changed.largest_drop_cents,
    },
    keptReportedEmpty: days.kept_reported_empty,
    keptTypeMissing: days.kept_type_missing,
    handCopies: copies,
    handHeld,
    weeks,
  };
}

/** Only a waiting plan with a view and a 64-hex fingerprint is a report; a plan in any other state is nothing to show. */
export function parseUberHistoryReport(answer: unknown): UberHistoryReadResult {
  if (!isObj(answer) || answer.ok !== true) return { kind: 'failed' };
  if (answer.planned !== true) return { kind: 'nothing' };
  if (answer.phase !== 'wait_approval') return { kind: 'nothing' };
  const fingerprint = answer.fingerprint;
  const view = parseUberHistoryView(answer.view);
  if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint) || !view) return { kind: 'failed' };
  return { kind: 'waiting', fingerprint, view };
}

export function parseApproveAnswer(answer: unknown): UberHistoryApproveResult {
  if (!isObj(answer) || typeof answer.ok !== 'boolean') return { kind: 'failed' };
  const reason = (APPROVE_REASONS as readonly unknown[]).includes(answer.reason) ? (answer.reason as ApproveReason) : null;
  if (!reason || (reason === 'approved') !== answer.ok) return { kind: 'failed' };
  return { kind: 'answered', ok: answer.ok, reason };
}

export async function fetchUberHistoryCompanyReport(): Promise<UberHistoryReadResult> {
  try {
    const { data, error } = await supabase.rpc('uber_history_company_report');
    if (error) return { kind: 'failed' };
    return parseUberHistoryReport(data);
  } catch {
    return { kind: 'failed' };
  }
}

export async function approveUberHistory(fingerprint: string): Promise<UberHistoryApproveResult> {
  try {
    const { data, error } = await supabase.rpc('uber_history_company_approve', { p_report_fingerprint: fingerprint });
    if (error) return { kind: 'failed' };
    return parseApproveAnswer(data);
  } catch {
    return { kind: 'failed' };
  }
}
