/**
 * The panel's read of the monthly document requests (20261231120000):
 * `platform_monthly_document_requests_list`, on `business.read`, newest first,
 * in the 3.D answer shape `platformReadModels.ts` describes. Pure: the call is
 * in `platformDocumentRequestsClient.ts`.
 */
import type { TranslationKey } from '../i18n';

export const DOCUMENT_REQUEST_STATUSES = ['sending', 'sent', 'failed', 'unknown'] as const;
export type DocumentRequestStatus = typeof DOCUMENT_REQUEST_STATUSES[number];

export const NOTIFY_OUTCOMES = ['sent', 'failed', 'not_configured'] as const;
export type NotifyOutcome = typeof NOTIFY_OUTCOMES[number];

/** Whether the platform sent the customer the Fahrtenbuch, set by hand (20261231140000). */
export const FAHRTENBUCH_STATUSES = ['open', 'in_progress', 'sent'] as const;
export type FahrtenbuchStatus = typeof FAHRTENBUCH_STATUSES[number];

export interface FahrtenbuchState {
  /** null when the answer cannot be read, which is not "open". */
  fahrtenbuch_status: FahrtenbuchStatus | null;
  fahrtenbuch_changed_at: string | null;
}

export interface DocumentRequestRow extends FahrtenbuchState {
  id: string;
  company_id: string;
  company_name: string;
  /** The first day of the requested month, `YYYY-MM-DD`. */
  month: string;
  recipient_email: string;
  status: DocumentRequestStatus;
  requested_at: string | null;
  sent_at: string | null;
  failure_code: string | null;
  /** The owner's notification; null while nothing is recorded. */
  notify_outcome: NotifyOutcome | null;
}

export const DOCUMENT_STATUS_KEYS: Record<DocumentRequestStatus, TranslationKey> = {
  sending: 'admin.docRequests.status.sending',
  sent: 'admin.docRequests.status.sent',
  failed: 'admin.docRequests.status.failed',
  unknown: 'admin.docRequests.status.unknown',
};

export const NOTIFY_OUTCOME_KEYS: Record<NotifyOutcome, TranslationKey> = {
  sent: 'admin.docRequests.notify.sent',
  failed: 'admin.docRequests.notify.failed',
  not_configured: 'admin.docRequests.notify.notConfigured',
};

export const FAHRTENBUCH_STATUS_KEYS: Record<FahrtenbuchStatus, TranslationKey> = {
  open: 'admin.docRequests.fahrtenbuch.open',
  in_progress: 'admin.docRequests.fahrtenbuch.inProgress',
  sent: 'admin.docRequests.fahrtenbuch.sent',
};

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const nullableStr = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const oneOf = <T extends string>(list: readonly T[], value: unknown): T | null =>
  list.find(entry => entry === value) ?? null;

export function parseFahrtenbuchState(raw: Record<string, unknown>): FahrtenbuchState {
  return {
    fahrtenbuch_status: oneOf(FAHRTENBUCH_STATUSES, raw.fahrtenbuch_status),
    fahrtenbuch_changed_at: nullableStr(raw.fahrtenbuch_changed_at),
  };
}

export function parseDocumentRequestRow(raw: Record<string, unknown>): DocumentRequestRow {
  return {
    id: str(raw.id),
    company_id: str(raw.company_id),
    company_name: str(raw.company_name),
    month: str(raw.month),
    recipient_email: str(raw.recipient_email),
    status: oneOf(DOCUMENT_REQUEST_STATUSES, raw.status) ?? 'unknown',
    requested_at: nullableStr(raw.requested_at),
    sent_at: nullableStr(raw.sent_at),
    failure_code: nullableStr(raw.failure_code),
    notify_outcome: oneOf(NOTIFY_OUTCOMES, raw.notify_outcome),
    ...parseFahrtenbuchState(raw),
  };
}

/** `2026-11-01` as year and zero-based month, or null when it is no month. */
export function documentMonth(month: string): { year: number; index: number } | null {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(month);
  if (!match) return null;
  const index = Number(match[2]) - 1;
  return index >= 0 && index <= 11 ? { year: Number(match[1]), index } : null;
}

/**
 * The failed and unknown requests still open: one that a newer request of the
 * same company and month got sent needs nobody. `rows` are newest first, as the
 * model answers them.
 */
export function unresolvedRequests(rows: readonly DocumentRequestRow[]): DocumentRequestRow[] {
  const sent = new Set<string>();
  const open: DocumentRequestRow[] = [];
  for (const row of rows) {
    const key = `${row.company_id}|${row.month}`;
    if (row.status === 'sent') sent.add(key);
    else if (row.status !== 'sending' && !sent.has(key)) open.push(row);
  }
  return open;
}
