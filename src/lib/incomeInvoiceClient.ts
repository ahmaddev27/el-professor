/**
 * The only door from the browser to the Umsatzrechnung register. Every write is
 * one RPC that answers a refusal as a value; a platform context is the one
 * exception it raises. There is no browser UPDATE or DELETE on these tables, so
 * nothing here goes through `writeOutcome`: a later direct write must not be added.
 */
import { supabase } from './supabase';
import { fetchAllPaginated } from '../utils/fetchAllPaginated';
import { createRequestId } from '../utils/salaryCashReceiptFlow';
import { INVOICE_REASONS, type InvoiceReason } from '../utils/incomeInvoice/rules';
import type {
  DateRange, InvoiceFigures, InvoicePreview, InvoiceRow, InvoiceSegment, IssuedInvoice, SplitMode,
} from '../utils/incomeInvoice/types';
import type { TranslationKey } from '../i18n';

export type FailureReason = InvoiceReason | 'no_response' | 'unexpected';
export type InvoiceResult<T> = { ok: true; value: T } | { ok: false; reason: FailureReason };

export const INVOICE_ERROR_KEYS: Record<FailureReason, TranslationKey> = {
  not_authorized: 'inc.invoice.error.notAuthorized',
  platform_session_not_allowed: 'inc.invoice.error.platformSession',
  range_too_long: 'inc.invoice.block.rangeTooLong',
  invalid_request: 'inc.invoice.error.invalidRequest',
  request_id_conflict: 'inc.invoice.error.requestConflict',
  request_cancelled: 'inc.invoice.error.requestCancelled',
  period_not_over: 'inc.invoice.block.periodNotOver',
  period_in_correction_window: 'inc.invoice.error.correctionWindow',
  history_open: 'inc.invoice.block.historyOpen',
  series_not_set: 'inc.invoice.block.seriesNotSet',
  letterhead_incomplete: 'inc.invoice.block.letterheadIncomplete',
  overlapping_invoice: 'inc.invoice.error.overlap',
  multi_day_row_cut: 'inc.invoice.error.multiDayCut',
  no_uber_rows: 'inc.invoice.block.noUberRows',
  figures_changed: 'inc.invoice.error.figuresChanged',
  not_found: 'inc.invoice.error.notFound',
  series_in_use: 'inc.invoice.series.inUse',
  no_response: 'inc.invoice.error.noResponse',
  unexpected: 'inc.invoice.error.unknown',
};

interface RpcErrorLike {
  code?: string | null;
  hint?: string | null;
}

type Json = Record<string, unknown>;

const isReason = (value: unknown): value is InvoiceReason =>
  (INVOICE_REASONS as readonly unknown[]).includes(value);

function reasonOfError(error: RpcErrorLike): FailureReason {
  if (error.hint && isReason(error.hint)) return error.hint;
  if (!error.code) return 'no_response';
  return error.code === '42501' ? 'not_authorized' : 'unexpected';
}

/** Anything that is not the documented object is a failure, never a success. */
export function readAnswer<T>(
  data: unknown, error: RpcErrorLike | null, parse: (answer: Json) => T,
): InvoiceResult<T> {
  if (error) return { ok: false, reason: reasonOfError(error) };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'unexpected' };
  const answer = data as Json;
  if (answer.ok === true) return { ok: true, value: parse(answer) };
  return { ok: false, reason: isReason(answer.reason) ? answer.reason : 'unexpected' };
}

const figuresOf = (row: Json): InvoiceFigures => ({
  bargeldCents: Number(row.bargeld_cents),
  umsatzCents: Number(row.umsatz_cents),
  trinkgeldCents: Number(row.trinkgeld_cents),
  aktionenCents: Number(row.aktionen_cents),
});

const rangeOf = (row: Json): DateRange => ({ start: String(row.start), end: String(row.end) });

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function segmentOf(row: Json): InvoiceSegment {
  return {
    ...rangeOf(row),
    ...figuresOf(row),
    uberRows: Number(row.uber_rows),
    handRowsExcluded: Number(row.hand_rows_excluded),
    daysWithoutUber: Number(row.days_without_uber),
  };
}

export function parsePreview(answer: Json): InvoicePreview {
  const head = answer.letterhead as Json;
  const hand = answer.hand as Json;
  return {
    segments: (answer.segments as Json[]).map(segmentOf),
    cutRows: (answer.cut_rows as Json[]).map(rangeOf),
    hand: { ...figuresOf(hand), rows: Number(hand.rows) },
    uberRows: Number(answer.uber_rows),
    unmatchedRows: Number(answer.unmatched_rows),
    daysWithoutUber: answer.days_without_uber as string[],
    overlapping: (answer.overlapping as Json[]).map(row => ({
      number: Number(row.number), start: String(row.period_start), end: String(row.period_end),
    })),
    completedDay: String(answer.completed_day),
    latestIssuableDay: String(answer.latest_issuable_day),
    issuableFrom: String(answer.issuable_from),
    history: answer.history === 'open' || answer.history === 'waiting' ? answer.history : 'none',
    letterhead: {
      name: String(head.name ?? ''),
      streetLine: textOrNull(head.street_line),
      cityLine: textOrNull(head.city_line),
      email: textOrNull(head.email),
      vatId: textOrNull(head.vat_id),
      logoPath: textOrNull(head.logo_path),
    },
    letterheadComplete: answer.letterhead_complete === true,
    nextNumber: typeof answer.next_number === 'number' ? answer.next_number : null,
  };
}

export async function previewInvoice(
  from: string, to: string, split: SplitMode,
): Promise<InvoiceResult<InvoicePreview>> {
  const { data, error } = await supabase.rpc('income_invoice_preview', { p_from: from, p_to: to, p_split: split });
  return readAnswer(data, error, parsePreview);
}

/** What the user saw, sent back so that the database refuses figures that moved since. */
export function expectedFigures(segments: readonly InvoiceSegment[]) {
  return segments.map(s => ({
    start: s.start,
    end: s.end,
    bargeld_cents: s.bargeldCents,
    umsatz_cents: s.umsatzCents,
    trinkgeld_cents: s.trinkgeldCents,
    aktionen_cents: s.aktionenCents,
  }));
}

export interface IssueInput {
  requestId: string;
  from: string;
  to: string;
  split: SplitMode;
  segments: readonly InvoiceSegment[];
}

export async function issueInvoice(
  input: IssueInput,
): Promise<InvoiceResult<{ documentId: string; numbers: number[] }>> {
  const { data, error } = await supabase.rpc('income_invoice_issue', {
    p_request_id: input.requestId,
    p_from: input.from,
    p_to: input.to,
    p_split: input.split,
    p_expected: expectedFigures(input.segments),
  });
  return readAnswer(data, error, answer => ({
    documentId: String(answer.document_id),
    numbers: (answer.numbers as unknown[]).map(Number),
  }));
}

export async function cancelInvoices(ids: string[], reason: string): Promise<InvoiceResult<number>> {
  const { data, error } = await supabase.rpc('income_invoice_cancel', { p_invoice_ids: ids, p_reason: reason });
  return readAnswer(data, error, answer => Number(answer.cancelled));
}

export async function setStartNumber(start: number): Promise<InvoiceResult<number>> {
  const { data, error } = await supabase.rpc('income_invoice_series_set', { p_start_number: start });
  return readAnswer(data, error, answer => Number(answer.next_number));
}

// ── one request id per attempt, kept until the database answers ──────────────

type AttemptStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const attemptKey = (attempt: string) => `el-professor.income-invoice.${attempt}`;
const memory = new Map<string, string>();

function tabStore(): AttemptStore | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** The same id for the same attempt until `forgetRequestId`, across a reload where storage allows. */
export function requestIdFor(attempt: string, store: AttemptStore | null = tabStore()): string {
  const key = attemptKey(attempt);
  let id = memory.get(key);
  try {
    id = id ?? store?.getItem(key) ?? undefined;
  } catch { /* storage refused: the id lives in memory */ }
  id = id ?? createRequestId();
  memory.set(key, id);
  try {
    store?.setItem(key, id);
  } catch { /* as above */ }
  return id;
}

/** Whether an attempt has an id the database has not yet answered for. */
export function hasRequestId(attempt: string, store: AttemptStore | null = tabStore()): boolean {
  const key = attemptKey(attempt);
  if (memory.has(key)) return true;
  try {
    return Boolean(store?.getItem(key));
  } catch {
    return false;
  }
}

export function forgetRequestId(attempt: string, store: AttemptStore | null = tabStore()): void {
  const key = attemptKey(attempt);
  memory.delete(key);
  try {
    store?.removeItem(key);
  } catch { /* as above */ }
}

// ── the register ────────────────────────────────────────────────────────────

const DOCUMENT_PAGE = 100;

const DOCUMENT_COLUMNS =
  'id, period_from, period_to, split_mode, issued_at, lh_name, lh_street_line, lh_city_line, lh_email, lh_vat_id, lh_logo_path';
const ROW_COLUMNS =
  'id, document_id, number, period_start, period_end, bargeld_cents, umsatz_cents, trinkgeld_cents, aktionen_cents, status, cancel_reason';

function rowOf(row: Json): InvoiceRow {
  return {
    ...figuresOf(row),
    id: String(row.id),
    number: Number(row.number),
    start: String(row.period_start),
    end: String(row.period_end),
    status: row.status === 'cancelled' ? 'cancelled' : 'issued',
    cancelReason: textOrNull(row.cancel_reason),
  };
}

function documentOf(doc: Json, rows: Json[]): IssuedInvoice {
  return {
    id: String(doc.id),
    periodFrom: String(doc.period_from),
    periodTo: String(doc.period_to),
    splitMode: doc.split_mode === 'single' ? 'single' : 'weekly',
    issuedAt: String(doc.issued_at),
    letterhead: {
      name: String(doc.lh_name),
      streetLine: textOrNull(doc.lh_street_line),
      cityLine: textOrNull(doc.lh_city_line),
      email: textOrNull(doc.lh_email),
      vatId: textOrNull(doc.lh_vat_id),
      logoPath: textOrNull(doc.lh_logo_path),
    },
    rows: rows.filter(row => row.document_id === doc.id).map(rowOf),
  };
}

export interface InvoicePage {
  documents: IssuedInvoice[];
  hasMore: boolean;
}

/** One page of documents, newest first, each with all its rows. Throws on a failed read. */
export async function loadInvoicePage(companyId: string, offset: number): Promise<InvoicePage> {
  const { data, error } = await supabase
    .from('income_invoice_documents')
    .select(DOCUMENT_COLUMNS)
    .eq('company_id', companyId)
    .order('issued_at', { ascending: false })
    .order('id')
    .range(offset, offset + DOCUMENT_PAGE);
  if (error) throw new Error(error.message);
  const documents = ((data ?? []) as unknown as Json[]).slice(0, DOCUMENT_PAGE);
  const rows = documents.length === 0 ? [] : await fetchAllPaginated<Json>((from, to) =>
    supabase
      .from('income_invoices')
      .select(ROW_COLUMNS)
      .eq('company_id', companyId)
      .in('document_id', documents.map(doc => String(doc.id)))
      .order('number')
      .range(from, to));
  return {
    documents: documents.map(doc => documentOf(doc, rows)),
    hasMore: (data ?? []).length > DOCUMENT_PAGE,
  };
}

export interface SeriesState {
  startNumber: number;
  nextNumber: number;
}

export async function loadSeries(companyId: string): Promise<SeriesState | null> {
  const { data, error } = await supabase
    .from('income_invoice_series')
    .select('start_number, next_number')
    .eq('company_id', companyId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? { startNumber: Number(data.start_number), nextNumber: Number(data.next_number) } : null;
}
