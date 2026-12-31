/**
 * Asks `send-document` to mail a month's two PDFs, and reads the company's earlier requests.
 *
 * The one kind whose recipient comes from the browser (owner, 31.12.2026): the customer names the
 * address its accountant documents go to. The function's limits are in its own header.
 */
import { CONFIRMATION_VERSION } from '../../supabase/functions/_shared/monthly-documents-core';
import { blobToBase64 } from './sendDocumentClient';
import { supabase } from './supabase';

export interface MonthlyDocumentsSend {
  /** `YYYY-MM`. */
  month: string;
  recipient: string;
  confirmed: boolean;
  income: Blob;
  cash: Blob;
}

export type MonthlyDocumentsAnswer = { ok: true } | { ok: false; reason: string };

export interface MonthlyDocumentRequestRow {
  id: string;
  /** `YYYY-MM-01`. */
  month: string;
  recipient_email: string;
  status: string;
  created_at: string;
}

const HISTORY_LENGTH = 5;

/**
 * A body that is not the function's own may come after the mail left (a gateway timeout, a stopped
 * worker), so it reads as unknown rather than as a failure that invites a second send. A 4xx without
 * our reason was refused before the function ran.
 */
export function readMonthlyDocumentsResponse(status: number | null, body: unknown): MonthlyDocumentsAnswer {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (b.ok === true) return { ok: true };
  if (b.ok === false && typeof b.reason === 'string' && b.reason !== '') return { ok: false, reason: b.reason };
  if (status === 401) return { ok: false, reason: 'not_authenticated' };
  if (status === 413) return { ok: false, reason: 'too_large' };
  const refusedBeforeTheFunction = status !== null && status >= 400 && status < 500;
  return { ok: false, reason: refusedBeforeTheFunction ? 'refused' : 'unknown_outcome' };
}

async function bodyOf(send: MonthlyDocumentsSend): Promise<string> {
  return JSON.stringify({
    kind: 'monthly_documents',
    month: send.month,
    recipient_email: send.recipient,
    confirmed: send.confirmed,
    confirmation_version: CONFIRMATION_VERSION,
    income_pdf: await blobToBase64(send.income),
    cash_pdf: await blobToBase64(send.cash),
  });
}

export async function requestMonthlyDocuments(send: MonthlyDocumentsSend): Promise<MonthlyDocumentsAnswer> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  if (!token) return { ok: false, reason: 'not_authenticated' };

  const body = await bodyOf(send);
  try {
    const response = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-document`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    });
    return readMonthlyDocumentsResponse(response.status, await response.json().catch(() => null));
  } catch {
    // The request may have left before the connection broke.
    return readMonthlyDocumentsResponse(null, null);
  }
}

/** The company's newest requests; null when they could not be read, which is not "none". */
export async function loadMonthlyDocumentRequests(companyId: string): Promise<MonthlyDocumentRequestRow[] | null> {
  const { data, error } = await supabase
    .from('monthly_document_requests')
    .select('id, month, recipient_email, status, created_at')
    .eq('company_id', companyId)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LENGTH);
  return error || !data ? null : (data as MonthlyDocumentRequestRow[]);
}
