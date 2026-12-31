/**
 * The `stundennachweis` kind of `send-document`: what it accepts, what it
 * refuses, what the mail says. Pure — no Deno, `npm:` or `jsr:` import — so
 * vitest runs it; `send-document/stundennachweis.ts` is the I/O around it.
 *
 * ## What travels, and from where
 *
 * The request names saved Stundennachweise by id and nothing else. Which
 * company they belong to, which file is attached and who receives the mail are
 * all read on the server:
 *
 * - the rows are loaded with the service role **scoped to the caller's
 *   company**, so an id of another company is "not found", the same answer as
 *   an id that does not exist;
 * - each PDF is read from the bucket `stundennachweise-pdfs` at the row's own
 *   `pdf_storage_path`, never at a path from the body, and only when that path
 *   lies in the company's own folder (`storagePathProblem`);
 * - the recipients are the company's administrators (the company branch of
 *   `selectActivationCodeRecipients`: active `admin` profiles that are not
 *   platform staff, confirmed, not banned, not deleted). An address in the
 *   body is ignored, because there is no field to put one in.
 *
 * ## One month, one company, one message
 *
 * A request is one month of one company. Every administrator gets the same
 * single message with every sheet attached; the screen reports one result per
 * administrator. The sheets together may not exceed `MAX_TOTAL_PDF_BYTES`
 * (3 MiB, see there for the arithmetic): above it the function refuses with `too_large`, and the screen
 * offers to send the sheets one driver at a time.
 *
 * ## What the mail says
 *
 * German, fixed, for every UI language: the Stundennachweis is a statutory
 * German record and its covering note travels with it. The subject names the
 * month and the company; the body lists the drivers and how many sheets are
 * attached. **No figure** — no hour, no euro — appears in the mail itself: the
 * figures are on the sheets, and a body that repeated them could disagree with
 * the document it covers.
 */
import { escapeHtml, renderEmailHtml, renderEmailText } from './email-layout.mjs';
import { appOrigin, type RenderedMail } from './otp-mail.ts';

/** The bucket the E2 save and the Stundennachweis page upload to. */
export const STUNDENNACHWEIS_BUCKET = 'stundennachweise-pdfs';

/**
 * How far `updated_at` may run ahead of `generated_at` before a row counts as
 * changed after its PDF was made. The Monatsplanung save writes both from one
 * clock in one statement, so a fresh row holds them milliseconds apart; the
 * Stundennachweis page's save writes `updated_at` and `rows_json` but neither
 * `generated_at` nor the PDF, and that is the case this exists to catch.
 */
export const PDF_FRESHNESS_TOLERANCE_MS = 60_000;

/**
 * A sheet mailed less than this long ago is not mailed again: a double click,
 * or a request the browser retried after a slow answer, would otherwise put the
 * same PDFs into every administrator's inbox twice.
 */
export const RESEND_GUARD_MS = 120_000;

/** At most this many sheets in one request: a month of a large fleet, with room. */
export const MAX_SHEETS_PER_REQUEST = 200;

/**
 * The attached PDFs together, before base64: 3 MiB. Set by arithmetic, not by a
 * measurement of the send (review of PR #456, 06.12.2026; it was 20 MB, which
 * no figure defended):
 *
 * - **Size on the wire.** base64 is 4/3 of the bytes and `wrapBase64` adds a
 *   CRLF per 76 characters, so a message carries 4/3 × 78/76 ≈ 1.37 × the raw
 *   PDFs: 3 MiB is 4.3 MB per recipient. 20 MB was 27 MB.
 * - **Time.** `sendMail` gives the whole SMTP exchange 10 s (`SEND_TIMEOUT_MS`
 *   in `mail.ts`, shared with every one-time-code mail and not to be widened
 *   for this). Allow 4 s for the dialogue around the data: about a dozen round
 *   trips (connect, greeting, EHLO, STARTTLS, TLS, EHLO, AUTH, MAIL, RCPT,
 *   DATA, the final reply) at up to 250 ms each, plus TCP slow start. At an
 *   assumed floor of 10 Mbit/s (1.25 MB/s, a tenth of an ordinary data-centre
 *   port) 4.3 MB take 3.4 s: 7.4 s of the 10, a quarter left over. 27 MB took
 *   22 s at that floor.
 * - **Memory.** The raw files, one base64 copy and one MIME copy per send:
 *   3 + 4.2 + 2 × 4.3 ≈ 16 MB of the worker's 256 MB.
 * - **What it holds.** A full month on one sheet (31 days, three shifts each)
 *   measured 70 KB as jsPDF writes it, so 3 MiB is about 44 such sheets. Above
 *   it the screen offers to send the sheets one driver at a time.
 *
 * The floor is the assumption: the VPS's real throughput to Resend is
 * unmeasured. Measure a large month on staging, then raise it (HANDOFF.md).
 */
export const MAX_TOTAL_PDF_BYTES = 3 * 1024 * 1024;

/**
 * No further mail is started this long after the request began. The worker has
 * 60 s and each mail may take its 10 s, so the last one started ends by about
 * 50 s and the record can still be put back (`restoreGroups`) before the worker
 * is stopped. An administrator not reached in time counts as `failed`.
 */
export const SEND_PHASE_BUDGET_MS = 40_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MONTHS_DE = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
] as const;

export type StundennachweisSendMode = 'preview' | 'send';

export interface StundennachweisSendRequest {
  recordIds: string[];
  mode: StundennachweisSendMode;
}

export type ParsedRequest =
  | { ok: true; value: StundennachweisSendRequest }
  | { ok: false; reason: 'invalid_request' | 'too_many_sheets' };

/**
 * The body of a `stundennachweis` request. `mode` defaults to `preview`, so a
 * body that forgets it mails nobody. Ids are deduplicated, case-folded and
 * must be UUIDs; anything else is a broken request, not an empty one.
 */
export function parseStundennachweisRequest(body: unknown): ParsedRequest {
  if (!isRecord(body)) return { ok: false, reason: 'invalid_request' };
  const mode = body.mode === undefined ? 'preview' : body.mode;
  if (mode !== 'preview' && mode !== 'send') return { ok: false, reason: 'invalid_request' };
  const ids = body.record_ids;
  if (!Array.isArray(ids) || ids.length === 0) return { ok: false, reason: 'invalid_request' };
  const unique: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID.test(id.trim())) return { ok: false, reason: 'invalid_request' };
    const folded = id.trim().toLowerCase();
    if (!unique.includes(folded)) unique.push(folded);
  }
  if (unique.length > MAX_SHEETS_PER_REQUEST) return { ok: false, reason: 'too_many_sheets' };
  return { ok: true, value: { recordIds: unique, mode } };
}

/** One `saved_stundennachweise` row, as far as sending is concerned. */
export interface SavedSheetRow {
  id: string;
  company_id: string;
  driver_id: string;
  driver_name: string | null;
  month: number;
  year: number;
  pdf_storage_path: string | null;
  /** `monatsplanung` for the E2 save, the only writer of a PDF path. */
  generation_source: string | null;
  /** When the Monatsplanung save made the PDF. */
  generated_at: string | null;
  updated_at: string | null;
  mailed_at?: string | null;
  mailed_recipient_count?: number | null;
}

export interface CheckedSheet {
  id: string;
  driverName: string;
  storagePath: string;
}

export type SheetCheck =
  | { ok: true; month: number; year: number; sheets: CheckedSheet[]; alreadyMailed: number }
  | { ok: false; reason: 'sheet_not_found' }
  | { ok: false; reason: 'mixed_months' }
  | { ok: false; reason: 'sheet_not_from_monatsplanung'; driverNames: string[] }
  | { ok: false; reason: 'sheet_without_pdf'; driverNames: string[] }
  | { ok: false; reason: 'sheet_changed_after_pdf'; driverNames: string[] }
  | { ok: false; reason: 'pdf_path_invalid' };

/**
 * Why a stored path may not be read for this company, or null. The path came
 * from the database, not the request, but a row is only as trustworthy as its
 * last writer: a path outside the company's own folder, or one that walks
 * upwards, is refused rather than followed.
 */
export function storagePathProblem(path: string, companyId: string): string | null {
  if (path.trim() !== path || path === '') return 'blank';
  if (!path.startsWith(`${companyId}/`)) return 'other_folder';
  const segments = path.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'segment';
  if (/[\\\u0000-\u001f]/.test(path)) return 'character';
  if (!path.toLowerCase().endsWith('.pdf')) return 'not_pdf';
  return null;
}

/**
 * The rows loaded for a request, checked against it. `rows` must already be
 * scoped to `companyId` by the query; the company is compared again here so a
 * query that lost its filter cannot send another company's sheet.
 */
export function checkSheets(
  rows: readonly SavedSheetRow[],
  requestedIds: readonly string[],
  companyId: string,
): SheetCheck {
  const byId = new Map(rows
    .filter((row) => row.company_id === companyId)
    .map((row) => [row.id.toLowerCase(), row]));
  const chosen: SavedSheetRow[] = [];
  for (const id of requestedIds) {
    const row = byId.get(id.toLowerCase());
    if (!row) return { ok: false, reason: 'sheet_not_found' };
    chosen.push(row);
  }

  const { month, year } = chosen[0];
  if (chosen.some((row) => row.month !== month || row.year !== year)) {
    return { ok: false, reason: 'mixed_months' };
  }

  // Only the Monatsplanung save stores a PDF beside its rows. A sheet of the
  // Stundennachweis page is not mailed (audit P0 14-03 is open on that page).
  const notE2 = chosen.filter((row) => row.generation_source !== 'monatsplanung');
  if (notE2.length > 0) {
    return { ok: false, reason: 'sheet_not_from_monatsplanung', driverNames: namesOf(notE2) };
  }
  const withoutPdf = chosen.filter((row) => !row.pdf_storage_path);
  if (withoutPdf.length > 0) {
    return { ok: false, reason: 'sheet_without_pdf', driverNames: namesOf(withoutPdf) };
  }
  const stale = chosen.filter((row) => !pdfIsCurrent(row));
  if (stale.length > 0) {
    return { ok: false, reason: 'sheet_changed_after_pdf', driverNames: namesOf(stale) };
  }
  if (chosen.some((row) => storagePathProblem(row.pdf_storage_path as string, companyId) !== null)) {
    return { ok: false, reason: 'pdf_path_invalid' };
  }

  const sheets = chosen
    .map((row) => ({ id: row.id, driverName: displayName(row.driver_name), storagePath: row.pdf_storage_path as string }))
    .sort((a, b) => a.driverName.localeCompare(b.driverName, 'de') || a.id.localeCompare(b.id));
  return { ok: true, month, year, sheets, alreadyMailed: chosen.filter(mailedSinceSaved).length };
}

/**
 * Whether the stored PDF is the one the row's current content was saved with:
 * the row was not written again after the Monatsplanung save made it.
 */
export function pdfIsCurrent(row: Pick<SavedSheetRow, 'generated_at' | 'updated_at'>): boolean {
  const generated = timeOf(row.generated_at);
  const updated = timeOf(row.updated_at);
  if (generated === null || updated === null) return false;
  return updated - generated <= PDF_FRESHNESS_TOLERANCE_MS;
}

/** Whether this version of the sheet was already mailed (a mail older than the save does not count). */
export function mailedSinceSaved(row: Pick<SavedSheetRow, 'generated_at' | 'mailed_at'>): boolean {
  const mailed = timeOf(row.mailed_at ?? null);
  const generated = timeOf(row.generated_at);
  return mailed !== null && generated !== null && mailed >= generated;
}

function timeOf(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function namesOf(rows: readonly SavedSheetRow[]): string[] {
  return rows.map((row) => displayName(row.driver_name));
}

/**
 * Whether the files read so far still fit. Asked after each download, so a
 * request over the limit stops reading as soon as it is known to be over.
 */
export function exceedsAttachmentLimit(totalBytes: number): boolean {
  return totalBytes > MAX_TOTAL_PDF_BYTES;
}

/** "November 2026". */
export function monthLabelDe(month: number, year: number): string {
  const name = MONTHS_DE[month - 1];
  if (!name || !Number.isInteger(year)) throw new Error('send-document: month out of range');
  return `${name} ${year}`;
}

/**
 * A file name a mail client shows and a file system accepts:
 * `Stundennachweis_2026-11_Testfahrer_Eins.pdf`. German letters are spelled
 * out, everything else outside `[A-Za-z0-9-]` becomes `_`. Two drivers whose
 * names fold to the same text get `_2`, `_3` in the order given.
 */
export function attachmentFileNames(driverNames: readonly string[], month: number, year: number): string[] {
  const period = `${year}-${String(month).padStart(2, '0')}`;
  const seen = new Map<string, number>();
  return driverNames.map((name) => {
    const base = `Stundennachweis_${period}_${fileSafe(name) || 'Fahrer'}`;
    const count = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), count);
    return `${count === 1 ? base : `${base}_${count}`}.pdf`;
  });
}

export function fileSafe(name: string): string {
  return name
    .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

/** Base64 of raw bytes, chunked so a large file does not exceed the argument limit. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export interface StundennachweisMailInput {
  companyName: string;
  month: number;
  year: number;
  /** In the order the sheets are attached. */
  driverNames: readonly string[];
  appUrl: string;
}

const NOTE = 'Diese E-Mail wurde von El-Professor im Auftrag Ihres Unternehmens versendet. '
  + 'Die Stundennachweise im Anhang sind die gespeicherten Dokumente; maßgeblich sind die Angaben darin.';

/**
 * The covering mail. Fixed German; no hour and no amount anywhere in it.
 * Names are collapsed to one line each, so a stored name cannot add a line to
 * the subject or the list.
 */
export function renderStundennachweisMail(input: StundennachweisMailInput): RenderedMail {
  const origin = appOrigin(input.appUrl);
  const company = oneLine(input.companyName) || 'Ihr Unternehmen';
  const period = monthLabelDe(input.month, input.year);
  const names = input.driverNames.map((name) => oneLine(name) || 'Fahrer');
  const count = names.length;
  const sheets = count === 1 ? '1 Stundennachweis' : `${count} Stundennachweise`;
  const heading = `Stundennachweise ${period}`;
  const intro = `im Anhang erhalten Sie ${sheets} für ${period} von ${company}, je ein PDF pro Fahrer:`;

  const bodyText = ['Guten Tag,', '', intro, '', ...names.map((name) => `- ${name}`)].join('\n');
  const bodyHtml = [
    '<p style="margin:0 0 12px 0;">Guten Tag,</p>',
    `<p style="margin:0 0 12px 0;">${escapeHtml(intro)}</p>`,
    `<ul style="margin:0 0 12px 0;padding-left:20px;">${names.map((name) => `<li>${escapeHtml(name)}</li>`).join('')}</ul>`,
  ].join('');

  return {
    subject: `Stundennachweise ${period} – ${company}`,
    html: renderEmailHtml({
      logoUrl: `${origin}/email-templates/logo.png`,
      eyebrow: company,
      heading,
      preheader: `${sheets} im Anhang`,
      bodyHtml,
      noteHtml: escapeHtml(NOTE),
    }),
    text: renderEmailText({ heading, bodyText, noteText: NOTE }),
  };
}

function oneLine(value: string | null | undefined): string {
  return (value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function displayName(name: string | null): string {
  return oneLine(name) || 'Fahrer';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether any of these sheets was mailed within `RESEND_GUARD_MS` before `nowMs`. */
export function recentlyMailed(rows: readonly Pick<SavedSheetRow, 'mailed_at'>[], nowMs: number): boolean {
  return rows.some((row) => {
    const mailed = timeOf(row.mailed_at ?? null);
    return mailed !== null && nowMs - mailed >= 0 && nowMs - mailed < RESEND_GUARD_MS;
  });
}

/**
 * An administrator's address as the screen may show it in a result line: the
 * first character of the local part and the domain. The caller learns which
 * mail failed without the function handing out every administrator's address.
 */
export function maskAddress(address: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '***';
  return `${address[0]}***${address.slice(at)}`;
}

/**
 * ## Claim before send (review of PR #456, 06.12.2026)
 *
 * A send claims its sheets with ONE conditional UPDATE before the first mail:
 * `mailed_at` = the request's start, `mailed_recipient_count` = the recipients
 * it is about to mail, on exactly the sheets that were never mailed or were
 * mailed at least `RESEND_GUARD_MS` before. When fewer rows come back than were
 * asked for, another request got there first: the claimed ones are put back and
 * nothing is sent (`recently_mailed`). Two requests can no longer both pass the
 * check and both mail everyone.
 *
 * After the sends the claim IS the record when every administrator got the
 * mail. When any did not, each sheet's previous `mailed_at` and count are put
 * back (`restoreGroups`), so a partial send never reads as mailed and never
 * blocks a retry; the answer lists who got it and who did not.
 *
 * `mailed_at` is the time the request began, which is before the rows were
 * read: a re-save landing while the PDFs download or the mails go out then
 * reads as "saved again after mailing" (`mailedSinceSaved`), never the other
 * way round.
 */

/**
 * The claim's PostgREST `or` filter: never mailed, or mailed at least
 * `RESEND_GUARD_MS` before `nowMs`. The time is quoted, because a logic tree
 * reserves the `.` and `:` an ISO timestamp holds.
 */
export function claimableFilter(nowMs: number): string {
  const cutoff = new Date(nowMs - RESEND_GUARD_MS).toISOString();
  return `mailed_at.is.null,mailed_at.lt."${cutoff}"`;
}

/** One group of sheets whose record goes back to the same pair of values. */
export interface RestoreGroup {
  mailedAt: string | null;
  recipientCount: number | null;
  ids: string[];
}

/**
 * The claimed sheets grouped by the record they held before the claim, as
 * read before it, so each group is one UPDATE. A claimed id with no row read
 * before is left out: its claim stays, which errs towards "mailed" rather than
 * towards a second copy in every inbox (it cannot happen: the claim only names
 * rows that were read).
 */
export function restoreGroups(
  before: readonly Pick<SavedSheetRow, 'id' | 'mailed_at' | 'mailed_recipient_count'>[],
  claimedIds: readonly string[],
): RestoreGroup[] {
  const claimed = new Set(claimedIds);
  const groups = new Map<string, RestoreGroup>();
  for (const row of before) {
    if (!claimed.has(row.id)) continue;
    const mailedAt = row.mailed_at ?? null;
    const recipientCount = row.mailed_recipient_count ?? null;
    const key = JSON.stringify([mailedAt, recipientCount]);
    const group = groups.get(key) ?? { mailedAt, recipientCount, ids: [] };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Whether another mail may still be started, `SEND_PHASE_BUDGET_MS` after the request began. */
export function mayStartAnotherSend(requestStartMs: number, nowMs: number): boolean {
  return nowMs - requestStartMs < SEND_PHASE_BUDGET_MS;
}

export type DeliveryOutcome = 'delivered' | 'failed';

/** One administrator's result, as the screen may show it. */
export interface DeliveryResult {
  /** `maskAddress` of the recipient. */
  to: string;
  outcome: DeliveryOutcome;
}

export type SendVerdict =
  | { ok: true; status: 200 }
  | { ok: false; status: 200; reason: 'partial_delivery' }
  | { ok: false; status: 502; reason: 'send_failed' };

/**
 * What a send ended as. Only every administrator reached is a success; none
 * reached is a failed send (502); some reached is `partial_delivery` (200, the
 * function did its work and the answer is the per-recipient list). Both
 * failures put the record back.
 */
export function sendVerdict(results: readonly DeliveryResult[]): SendVerdict {
  const delivered = results.filter((result) => result.outcome === 'delivered').length;
  if (results.length > 0 && delivered === results.length) return { ok: true, status: 200 };
  if (delivered === 0) return { ok: false, status: 502, reason: 'send_failed' };
  return { ok: false, status: 200, reason: 'partial_delivery' };
}
