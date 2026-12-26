/**
 * The only door from the browser to the income export. It reads one RPC,
 * `income_invoice_preview`, which is SECURITY INVOKER and writes nothing. The
 * register behind it (documents, rows, series, the issue and cancel functions)
 * stays in the database with no caller here: the export neither issues nor
 * numbers anything, so no write belongs in this file.
 */
import { supabase } from './supabase';
import type { DateRange, InvoicePreview, InvoiceFigures, InvoiceSegment, SplitMode } from '../utils/incomeExport/types';
import type { TranslationKey } from '../i18n';

export type FailureReason = 'not_authorized' | 'range_too_long' | 'no_response' | 'unexpected';
export type InvoiceResult<T> = { ok: true; value: T } | { ok: false; reason: FailureReason };

export const EXPORT_ERROR_KEYS: Record<FailureReason, TranslationKey> = {
  not_authorized: 'inc.invoice.error.notAuthorized',
  range_too_long: 'inc.invoice.block.rangeTooLong',
  no_response: 'inc.export.error.noResponse',
  unexpected: 'inc.invoice.error.unknown',
};

interface RpcErrorLike {
  code?: string | null;
}

type Json = Record<string, unknown>;

const isReason = (value: unknown): value is FailureReason =>
  value === 'not_authorized' || value === 'range_too_long';

function reasonOfError(error: RpcErrorLike): FailureReason {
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
  if (answer.ok === true) {
    try { return { ok: true, value: parse(answer) }; } catch { return { ok: false, reason: 'unexpected' }; }
  }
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
  };
}

export async function previewInvoice(
  from: string, to: string, split: SplitMode,
): Promise<InvoiceResult<InvoicePreview>> {
  const { data, error } = await supabase.rpc('income_invoice_preview', { p_from: from, p_to: to, p_split: split });
  return readAnswer(data, error, parsePreview);
}
