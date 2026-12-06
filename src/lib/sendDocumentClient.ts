/**
 * Mailing a document to the person it is about, from the browser.
 *
 * One call per driver, deliberately. "Send to all" is the caller looping over
 * this, not a list sent in one request — so there is one answer per driver, and
 * the screen can report *sent*, *skipped for want of an address* and *failed*
 * side by side. Partial is the normal case for a bulk send, and a single call
 * returning a list would have to invent a way to say so.
 *
 * ## What this module does not decide
 *
 * The recipient. The function reads the driver's address out of the database,
 * scoped to the caller's own company, and ignores anything a body says about it.
 * Nothing here can name an address, which is why nothing here can send one
 * driver's figures to another driver's inbox.
 */
import { supabase } from './supabase';

export interface AbrechnungFiguresPayload {
  cash: number;
  belege: number;
  difference: number;
  belegeCount: number;
  tankenquote: number | null;
}

export interface SendAbrechnungRequest {
  driverId: string;
  /** "Woche 5" / "Woche 5 - August 2026", as the screen labels it. */
  periodLabel: string;
  /** "31.08.2026 – 06.09.2026". Already German, already formatted. */
  periodRange: string;
  figures: AbrechnungFiguresPayload;
  /** The card as a PNG, base64, without a `data:` prefix. Empty sends no file. */
  imageBase64: string;
}

/**
 * Why a send did not happen, as a stable code the screen turns into a sentence.
 *
 * `driver_has_no_email` is **not a failure** — a driver without an address is
 * ordinary, and the owner asked for those drivers to be named rather than passed
 * over in silence. It is separated from the error codes for that reason.
 */
export type SendRefusal =
  | 'driver_has_no_email'
  | 'driver_not_found'
  | 'no_company'
  | 'account_not_active'
  | 'invalid_request'
  | 'invalid_figures'
  | 'image_too_large'
  | 'send_failed'
  | 'not_authenticated'
  | 'not_configured'
  | 'network';

export interface SendResult {
  ok: boolean;
  /** The driver as the function names them, for a message about one row. */
  driverName: string | null;
  reason: SendRefusal | null;
}

/** A PNG blob as the function takes it: base64, no `data:` prefix. */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  // Chunked: `String.fromCharCode(...bytes)` on a few hundred kilobytes exceeds
  // the argument limit and throws, which would read as a failed send.
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function sendAbrechnungMail(request: SendAbrechnungRequest): Promise<SendResult> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  if (!token) return { ok: false, driverName: null, reason: 'not_authenticated' };

  try {
    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-document`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          kind: 'abrechnung',
          driver_id: request.driverId,
          period_label: request.periodLabel,
          period_range: request.periodRange,
          figures: request.figures,
          image_base64: request.imageBase64,
        }),
      },
    );

    const body = await response.json().catch(() => null) as
      { ok?: boolean; reason?: string; driver_name?: string } | null;

    if (body?.ok) {
      return { ok: true, driverName: body.driver_name ?? null, reason: null };
    }
    return {
      ok: false,
      driverName: body?.driver_name ?? null,
      // An unrecognised reason reads as a failed send rather than as nothing: a
      // caller must never show "sent" for an answer it could not parse.
      reason: (body?.reason as SendRefusal | undefined) ?? 'send_failed',
    };
  } catch {
    return { ok: false, driverName: null, reason: 'network' };
  }
}

// ── Stundennachweise to the company's administrators (brief of 06.12.2026) ──

export type StundennachweisMailMode = 'preview' | 'send';

/** One administrator's mail, as the function reports it: a masked address. */
export interface StundennachweisMailDelivery {
  to: string;
  outcome: 'delivered' | 'failed';
}

/**
 * The function's answer, read strictly. `reason` is the stable code of a
 * refusal (null when `ok`). A body this build cannot read is never a sent
 * mail: on a preview it is a failure, and on a send whose answer did not come
 * back readable it is `unknown_outcome` (see `readStundennachweisMailResponse`).
 */
export interface StundennachweisMailAnswer {
  ok: boolean;
  reason: string | null;
  month: number | null;
  year: number | null;
  sheetCount: number;
  recipientCount: number;
  alreadyMailed: number;
  /** The sheets' drivers, in the order they are attached. */
  driverNames: string[];
  /** The drivers a refusal is about (no PDF, changed after its PDF, …). */
  refusedDriverNames: string[];
  delivered: number | null;
  results: StundennachweisMailDelivery[];
  /**
   * After a send that did not reach every administrator: true when the sheets'
   * record was put back (they read as not mailed and may be sent again at
   * once), false when it could not be, null when nothing was to put back.
   */
  restored: boolean | null;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

export function parseStundennachweisMailAnswer(body: unknown): StundennachweisMailAnswer {
  const b = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const ok = b.ok === true;
  const results = Array.isArray(b.results)
    ? b.results
      .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
      .map((r) => ({
        to: typeof r.to === 'string' ? r.to : '***',
        outcome: r.outcome === 'delivered' ? 'delivered' as const : 'failed' as const,
      }))
    : [];
  return {
    ok,
    reason: ok ? null : (typeof b.reason === 'string' && b.reason !== '' ? b.reason : 'send_failed'),
    month: typeof b.month === 'number' ? b.month : null,
    year: typeof b.year === 'number' ? b.year : null,
    sheetCount: count(b.sheet_count),
    recipientCount: count(b.recipient_count),
    alreadyMailed: count(b.already_mailed),
    driverNames: names(b.driver_names),
    refusedDriverNames: names(b.driverNames),
    delivered: typeof b.delivered === 'number' ? count(b.delivered) : null,
    results,
    restored: typeof b.restored === 'boolean' ? b.restored : null,
  };
}

/**
 * Whether a body is one the function wrote: `ok` a boolean, and a refusal
 * carrying its reason. A gateway's answer (Kong's `{"message": …}`, the edge
 * runtime's `{"code": "WORKER_LIMIT", …}`, an HTML error page) is not.
 */
function isFunctionAnswer(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const b = body as Record<string, unknown>;
  if (typeof b.ok !== 'boolean') return false;
  return b.ok || (typeof b.reason === 'string' && b.reason !== '');
}

/**
 * Reads one HTTP answer of the function (review of PR #456, 06.12.2026).
 * `status` is null when the request failed on the network.
 *
 * A send whose answer is not the function's own may have mailed or not: a
 * gateway timeout (502, 504) or the worker being stopped can come after the
 * mails went out. So on a send, an unreadable answer and a network failure read
 * as `unknown_outcome`, never as a failed send that invites a second one. The
 * one exception is a 4xx with no reason of ours: the router or the gateway
 * refused the request before the function ran, so nothing was sent.
 */
export function readStundennachweisMailResponse(
  mode: StundennachweisMailMode,
  status: number | null,
  body: unknown,
): StundennachweisMailAnswer {
  if (isFunctionAnswer(body)) return parseStundennachweisMailAnswer(body);
  if (mode === 'preview') {
    return parseStundennachweisMailAnswer({ ok: false, reason: status === null ? 'network' : 'send_failed' });
  }
  const refusedBeforeTheFunction = status !== null && status >= 400 && status < 500;
  return parseStundennachweisMailAnswer({
    ok: false,
    reason: refusedBeforeTheFunction ? 'send_failed' : 'unknown_outcome',
  });
}

/**
 * Asks the function about, or sends, these saved Stundennachweise. The
 * recipients are the company's administrators as the database knows them;
 * nothing here can name an address. `preview` sends nothing and answers how many
 * administrators a send would reach.
 */
export async function requestStundennachweisMail(
  recordIds: readonly string[],
  mode: StundennachweisMailMode,
): Promise<StundennachweisMailAnswer> {
  const { data: session } = await supabase.auth.getSession();
  const token = session.session?.access_token;
  if (!token) return parseStundennachweisMailAnswer({ ok: false, reason: 'not_authenticated' });

  try {
    const response = await fetch(
      `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/send-document`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ kind: 'stundennachweis', record_ids: recordIds, mode }),
      },
    );
    const body = await response.json().catch(() => null);
    return readStundennachweisMailResponse(mode, response.status, body);
  } catch {
    // The request may have left before the connection broke.
    return readStundennachweisMailResponse(mode, null, null);
  }
}

/**
 * The saved Monatsplanung sheets of one month for these drivers, as the mail
 * dialog names them: a read after a save, so the save's own write stays exactly
 * as it was. Null when the read is refused or fails.
 */
export async function loadSavedSheetsForMail(
  companyId: string,
  month: number,
  year: number,
  driverIds: readonly string[],
): Promise<Array<{ id: string; driverName: string }> | null> {
  if (driverIds.length === 0) return [];
  const { data, error } = await supabase
    .from('saved_stundennachweise')
    .select('id, driver_name')
    .eq('company_id', companyId)
    .eq('month', month)
    .eq('year', year)
    .eq('generation_source', 'monatsplanung')
    .in('driver_id', [...driverIds])
    .order('driver_name');
  if (error || !data) return null;
  return (data as Array<{ id: string; driver_name: string }>).map(row => ({ id: row.id, driverName: row.driver_name }));
}
