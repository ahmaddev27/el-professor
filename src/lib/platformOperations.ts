/**
 * The operations read models (panel phase 2, migration 20261203120000): what
 * the platform sees of the Reidey connection, the morning Uber pull and the
 * server's Uber history rebuild.
 *
 *   platform_uber_pull_status_list   every company with a live sealed credential
 *   platform_uber_history_list       every company whose history plan is not finished
 *   platform_partner_connection_list every approved, active company, plus a summary
 *   platform_company_operations      the three rows for one company, in one call
 *
 * All four ask `business.read` (owner, support, read_only) and answer in the
 * 3.D shape `platformReadModels.ts` describes: a refusal is a return value,
 * a broken argument contract raises. Their columns are the migration's data
 * protection list — a company's id and name, dates, counts and fixed codes; no
 * person's name, no amount, no credential, no partner id — and the row types
 * below name exactly those, nothing more.
 *
 * Pure on purpose: the parsers are tested without a database, and the calls
 * live in `platformOperationsClient.ts`.
 */
import type { TranslationKey } from '../i18n';
import {
  parsePlatformReadPage,
  type PlatformReadPage,
  type PlatformReadRefusal,
} from './platformReadModels';

/** One page is all the panel asks for: `platform_read_limit` refuses more than 100. */
export const OPERATIONS_PAGE_SIZE = 100;

/** The window the morning pull is judged over, in completed operating days. */
export const OPERATIONS_PULL_DAYS = 7;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const nullableStr = (value: unknown): string | null => (typeof value === 'string' ? value : null);
/** A count the answer did not carry is unknown, never zero. */
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

// ─── The morning pull ────────────────────────────────────────────────────────

export interface UberPullStatusRow {
  company_id: string;
  company_name: string;
  /** A schedule row whose `enabled` is not true: the platform paused the pull. */
  paused: boolean;
  /** The newest operating day a daily run ended in a success, of all time. */
  last_success_day: string | null;
  /** Days of the window whose latest run failed (uber-pull-core's isFailure). */
  days_failed: number | null;
  /** Days of the window whose latest run ended imported_with_gap. */
  days_with_gap: number | null;
  /** Distinct earner names those runs could not place; a count, the names stay on the runs. */
  unlinked_count: number | null;
  /** Pending Reidey link proposals. */
  pending_links: number | null;
}

export function parseUberPullStatusRow(raw: Record<string, unknown>): UberPullStatusRow {
  return {
    company_id: str(raw.company_id),
    company_name: str(raw.company_name),
    paused: raw.paused === true,
    last_success_day: nullableStr(raw.last_success_day),
    days_failed: count(raw.days_failed),
    days_with_gap: count(raw.days_with_gap),
    unlinked_count: count(raw.unlinked_count),
    pending_links: count(raw.pending_links),
  };
}

// ─── The history rebuild ─────────────────────────────────────────────────────

/** The phases `public.uber_history_state` answers for an unfinished plan. */
export const UBER_HISTORY_STATES = ['measure', 'stage', 'wait_approval', 'apply'] as const;
export type UberHistoryState = typeof UBER_HISTORY_STATES[number];

export const UBER_HISTORY_STATE_KEYS: Record<UberHistoryState, TranslationKey> = {
  measure: 'admin.ops.history.state.measure',
  stage: 'admin.ops.history.state.stage',
  wait_approval: 'admin.ops.history.state.wait_approval',
  apply: 'admin.ops.history.state.apply',
};

/** The word for a phase, or null for a code this build does not know (shown raw). */
export function uberHistoryStateKey(state: string): TranslationKey | null {
  return (UBER_HISTORY_STATES as readonly string[]).includes(state)
    ? UBER_HISTORY_STATE_KEYS[state as UberHistoryState]
    : null;
}

export interface UberHistoryRow {
  company_id: string;
  company_name: string;
  state: string;
  /** When the rebuild began. */
  since: string | null;
  weeks_total: number | null;
  weeks_applied: number | null;
  /** Staged days Reidey refused. */
  days_incomplete: number | null;
  /** Hand-typed groups this plan has archived so far. */
  hand_copy_groups: number | null;
}

export function parseUberHistoryRow(raw: Record<string, unknown>): UberHistoryRow {
  return {
    company_id: str(raw.company_id),
    company_name: str(raw.company_name),
    state: str(raw.state),
    since: nullableStr(raw.since),
    weeks_total: count(raw.weeks_total),
    weeks_applied: count(raw.weeks_applied),
    days_incomplete: count(raw.days_incomplete),
    hand_copy_groups: count(raw.hand_copy_groups),
  };
}

// ─── The Reidey connection ───────────────────────────────────────────────────

export interface PartnerConnectionRow {
  company_id: string;
  company_name: string;
  /** A live sealed Reidey credential exists. */
  connected: boolean;
  connected_since: string | null;
  last_pull_at: string | null;
  /** The newest run's outcome code; null while it runs or after a crash. */
  last_pull_outcome: string | null;
}

export function parsePartnerConnectionRow(raw: Record<string, unknown>): PartnerConnectionRow {
  return {
    company_id: str(raw.company_id),
    company_name: str(raw.company_name),
    connected: raw.connected === true,
    connected_since: nullableStr(raw.connected_since),
    last_pull_at: nullableStr(raw.last_pull_at),
    last_pull_outcome: nullableStr(raw.last_pull_outcome),
  };
}

/** Over the whole list, not the page: the "verbunden: n / m" of the panel's figures. */
export interface PartnerConnectionSummary {
  companies: number;
  connected: number;
}

export type PartnerConnectionPage = PlatformReadPage<PartnerConnectionRow> & { summary: PartnerConnectionSummary };

/** A page with its summary; an answer without a readable summary is `malformed`, never a 0 / 0. */
export function parsePartnerConnectionPage(data: unknown): PartnerConnectionPage | PlatformReadRefusal {
  const page = parsePlatformReadPage(data, parsePartnerConnectionRow, OPERATIONS_PAGE_SIZE);
  if (!page.ok) return page;
  const summary = isRecord(data) && isRecord(data.summary) ? data.summary : null;
  const companies = summary ? count(summary.companies) : null;
  const connected = summary ? count(summary.connected) : null;
  if (companies === null || connected === null) return { ok: false, reason: 'malformed' };
  return { ...page, summary: { companies, connected } };
}

// ─── One company ─────────────────────────────────────────────────────────────

/**
 * The company page's three rows. Each is null where the company is not in that
 * list: no live credential (no pull row), no unfinished plan (no history row),
 * not approved and active (no connection row).
 */
export interface CompanyOperations {
  ok: true;
  companyId: string;
  days: number;
  uberPull: UberPullStatusRow | null;
  history: UberHistoryRow | null;
  connection: PartnerConnectionRow | null;
}

function optionalRow<T>(value: unknown, parse: (raw: Record<string, unknown>) => T): T | null {
  return isRecord(value) ? parse(value) : null;
}

export function parseCompanyOperations(data: unknown): CompanyOperations | PlatformReadRefusal {
  if (!isRecord(data)) return { ok: false, reason: 'malformed' };
  if (data.ok !== true) return { ok: false, reason: typeof data.reason === 'string' ? data.reason : 'malformed' };
  const days = count(data.days);
  if (typeof data.company_id !== 'string' || days === null) return { ok: false, reason: 'malformed' };
  return {
    ok: true,
    companyId: data.company_id,
    days,
    uberPull: optionalRow(data.uber_pull, parseUberPullStatusRow),
    history: optionalRow(data.history, parseUberHistoryRow),
    connection: optionalRow(data.connection, parsePartnerConnectionRow),
  };
}
