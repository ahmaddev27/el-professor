import { supabase } from './supabase';
import { UUID_LOOKUP_CHUNK } from '../utils/postgrestLookup';
import type { TranslationKey } from '../i18n';

/**
 * A cash salary payment in the Kassenbuch (20261207130000).
 *
 * `salary_payment_till_set` books the payment into `cash_movements` as one
 * outgoing `salary_payment` row on the payment's own date, or removes that row.
 * It answers a refusal as a value (`{ok: false, reason}`) and raises only for a
 * platform context, so the two classes are told apart here and never share a
 * message.
 */
export type TillReason =
  | 'not_authorized'
  | 'invalid_request'
  | 'not_found'
  | 'not_cash'
  | 'receipt_payment'
  | 'retained_cash'
  | 'invalid_amount'
  | 'platform_session_not_allowed'
  | 'no_response'
  | 'unexpected';

export type TillResult =
  | { ok: true; inTill: boolean }
  | { ok: false; reason: TillReason };

const KNOWN_REASONS: ReadonlySet<string> = new Set<TillReason>([
  'not_authorized', 'invalid_request', 'not_found', 'not_cash', 'receipt_payment',
  'retained_cash', 'invalid_amount', 'platform_session_not_allowed',
]);

export const TILL_REASON_KEYS: Record<TillReason, TranslationKey> = {
  not_authorized: 'salaries.payment.till.notAuthorized',
  invalid_request: 'salaries.payment.till.unexpected',
  not_found: 'salaries.payment.till.notFound',
  not_cash: 'salaries.payment.till.notCash',
  receipt_payment: 'salaries.payment.till.receiptPayment',
  retained_cash: 'salaries.payment.till.retainedCash',
  invalid_amount: 'salaries.payment.tillInvalidAmount',
  platform_session_not_allowed: 'salaries.payment.till.platformSession',
  no_response: 'salaries.payment.till.noResponse',
  unexpected: 'salaries.payment.till.unexpected',
};

interface RpcErrorLike {
  code?: string | null;
  hint?: string | null;
}

function reasonOfError(error: RpcErrorLike): TillReason {
  const hint = error.hint ?? '';
  if (KNOWN_REASONS.has(hint)) return hint as TillReason;
  if (!error.code) return 'no_response';
  return error.code === '42501' ? 'not_authorized' : 'unexpected';
}

/** Reads the RPC's answer. Anything that is not the documented object is a failure, never a success. */
export function tillResultFromRpc(data: unknown, error: RpcErrorLike | null): TillResult {
  if (error) return { ok: false, reason: reasonOfError(error) };
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'unexpected' };
  const answer = data as { ok?: unknown; reason?: unknown; in_till?: unknown };
  if (answer.ok === true && typeof answer.in_till === 'boolean') return { ok: true, inTill: answer.in_till };
  if (answer.ok === false && typeof answer.reason === 'string' && KNOWN_REASONS.has(answer.reason)) {
    return { ok: false, reason: answer.reason as TillReason };
  }
  return { ok: false, reason: 'unexpected' };
}

/** Puts a cash salary payment into the Kassenbuch (`inTill = true`) or takes it out again. */
export async function setPaymentInTill(paymentId: string, inTill: boolean): Promise<TillResult> {
  const { data, error } = await supabase.rpc('salary_payment_till_set', {
    p_payment_id: paymentId,
    p_in_till: inTill,
  });
  return tillResultFromRpc(data, error);
}

/**
 * Which of these payments are in the Kassenbuch now: the set of payment ids
 * that have a `salary_payment` row in `cash_movements`. Chunked, because the
 * ids travel in the URL.
 */
export async function loadTillPaymentIds(companyId: string, paymentIds: string[]): Promise<Set<string>> {
  const booked = new Set<string>();
  for (let i = 0; i < paymentIds.length; i += UUID_LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('cash_movements')
      .select('source_id')
      .eq('company_id', companyId)
      .eq('source_type', 'salary_payment')
      .in('source_id', paymentIds.slice(i, i + UUID_LOOKUP_CHUNK));
    if (error) throw new Error(error.message);
    for (const row of data ?? []) booked.add(row.source_id as string);
  }
  return booked;
}
