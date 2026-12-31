/**
 * The decisions of send-document's kind `monthly_documents`: which month may be
 * requested, what a request must carry, what the two mails say. Pure — no Deno,
 * `npm:` or `jsr:` import — so vitest runs it and the browser imports the same
 * rules for its dialog.
 *
 * This kind is the one deliberate exception to send-document's rule that no
 * address is taken from the request (owner, 31.12.2026): the customer names the
 * address its accountant documents go to. What limits it: one bare address, a
 * fixed covering text with nothing typed by the caller, exactly two attachments
 * that start with `%PDF-`, file names built on the server, a size limit, and a
 * rate limit in the database (`monthly_document_request_claim`).
 */
import { addDays, berlinParts } from './abrechnung-schedule-core.ts';
import { isAsciiMailAddress } from './smtp-core.ts';
import { fileSafe, monthLabelDe } from './send-document-core.ts';
import { escapeHtml, renderEmailHtml, renderEmailText } from './email-layout.mjs';
import { appOrigin, type RenderedMail } from './otp-mail.ts';

/** The declaration the customer ticks; a changed sentence gets a new version. */
export const CONFIRMATION_VERSION = 'notes-complete-v1';

/** How many completed months may be chosen. */
export const REQUESTABLE_MONTHS = 12;

/** A `sending` row older than this is a worker that died: unknown, and no bar to a retry. */
export const STALE_SENDING_MS = 5 * 60_000;

/** Per file. Both travel in one mail that sendMail must hand over in 10 s. */
export const MAX_PDF_BYTES = 3 * 1024 * 1024;

const OPERATING_DAY_START_MINUTES = 4 * 60;

export type RequestStatus = 'sending' | 'sent' | 'failed' | 'unknown';

/** The status a screen may claim: a stale `sending` is unknown, never sent. */
export function shownStatus(status: string, createdAt: string, nowMs: number): RequestStatus {
  if (status === 'sent' || status === 'failed') return status;
  if (status !== 'sending') return 'unknown';
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && nowMs - created < STALE_SENDING_MS ? 'sending' : 'unknown';
}

/** `completedDay` of the income export (`src/utils/incomeExport/period.ts`); a test holds the two together. */
function lastCompletedDay(now: Date): string {
  const parts = berlinParts(now);
  const running = parts.minutes < OPERATING_DAY_START_MINUTES ? addDays(parts.day, -1) : parts.day;
  return addDays(running, -1);
}

/** The completed months, `YYYY-MM`, newest first. */
export function requestableMonths(now: Date): string[] {
  const completed = lastCompletedDay(now);
  // A month is complete when the day after the last completed one lies outside it.
  let day = addDays(completed, 1).slice(0, 7) === completed.slice(0, 7)
    ? addDays(`${completed.slice(0, 7)}-01`, -1)
    : completed;
  return Array.from({ length: REQUESTABLE_MONTHS }, () => {
    const month = day.slice(0, 7);
    day = addDays(`${month}-01`, -1);
    return month;
  });
}

/** One bare address: no display name, no list, no line break. */
export function isSingleMailAddress(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && isAsciiMailAddress(value);
}

export interface MonthlyDocumentsRequest {
  /** `YYYY-MM`. */
  month: string;
  recipient: string;
  /** Base64, checked to start with `%PDF-`. */
  incomePdf: string;
  cashPdf: string;
}

export type MonthlyDocumentsRefusal =
  | 'invalid_request' | 'invalid_month' | 'not_confirmed' | 'invalid_recipient' | 'invalid_file' | 'too_large';

export type ParsedMonthlyDocuments =
  | { ok: true; value: MonthlyDocumentsRequest }
  | { ok: false; reason: MonthlyDocumentsRefusal };

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function pdfProblem(content: unknown): 'invalid_file' | 'too_large' | null {
  if (typeof content !== 'string' || content.length % 4 !== 0) return 'invalid_file';
  // Sized before it is scanned: the limit is what keeps the scan cheap.
  if (content.length > Math.ceil(MAX_PDF_BYTES / 3) * 4) return 'too_large';
  if (!BASE64.test(content)) return 'invalid_file';
  return atob(content.slice(0, 8)).startsWith('%PDF-') ? null : 'invalid_file';
}

export function parseMonthlyDocumentsRequest(body: unknown, now: Date): ParsedMonthlyDocuments {
  const refuse = (reason: MonthlyDocumentsRefusal): ParsedMonthlyDocuments => ({ ok: false, reason });
  if (typeof body !== 'object' || body === null) return refuse('invalid_request');
  const b = body as Record<string, unknown>;
  if (typeof b.month !== 'string' || !requestableMonths(now).includes(b.month)) return refuse('invalid_month');
  if (b.confirmed !== true || b.confirmation_version !== CONFIRMATION_VERSION) return refuse('not_confirmed');
  if (!isSingleMailAddress(b.recipient_email)) return refuse('invalid_recipient');
  const problem = pdfProblem(b.income_pdf) ?? pdfProblem(b.cash_pdf);
  if (problem) return refuse(problem);
  return {
    ok: true,
    value: {
      month: b.month, recipient: b.recipient_email,
      incomePdf: b.income_pdf as string, cashPdf: b.cash_pdf as string,
    },
  };
}

/** `Umsatzuebersicht_<Firma>_2026-11.pdf` and its Kassen twin, ASCII whatever the company is called. */
export function monthlyFileNames(companyName: string, month: string): { income: string; cash: string } {
  const tail = `${fileSafe(companyName) || 'Unternehmen'}_${month}.pdf`;
  return { income: `Umsatzuebersicht_${tail}`, cash: `Kassenuebersicht_${tail}` };
}

export interface MonthlyMailInput {
  companyName: string;
  /** `YYYY-MM`. */
  month: string;
  appUrl: string;
}

export interface NotificationMailInput extends MonthlyMailInput {
  requestedBy: string;
  recipient: string;
  sent: boolean;
}

const oneLine = (value: string): string =>
  value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

const periodOf = (month: string): string => monthLabelDe(Number(month.slice(5, 7)), Number(month.slice(0, 4)));

const NOTE = 'Diese E-Mail wurde automatisch versendet.';

function germanMail(appUrl: string, company: string, subject: string, heading: string, lines: string[]): RenderedMail {
  const bodyText = lines.join('\n\n');
  return {
    subject,
    html: renderEmailHtml({
      logoUrl: `${appOrigin(appUrl)}/email-templates/logo.png`,
      eyebrow: company,
      heading,
      preheader: heading,
      bodyHtml: lines.map(line => `<p style="margin:0 0 12px 0;">${escapeHtml(line)}</p>`).join(''),
      noteHtml: escapeHtml(NOTE),
    }),
    text: renderEmailText({ heading, bodyText, noteText: NOTE }),
  };
}

export function renderMonthlyDocumentsMail(input: MonthlyMailInput): RenderedMail {
  const company = oneLine(input.companyName) || 'Ihr Unternehmen';
  const period = periodOf(input.month);
  const heading = `Monatsdokumente ${period}`;
  return germanMail(input.appUrl, company, `${heading} – ${company}`, heading, [
    'Guten Tag,',
    `im Anhang erhalten Sie die Umsatzübersicht und die Kassenübersicht von ${company} für ${period}, je als PDF.`,
  ]);
}

/** To the platform's owner; no attachment goes with it. */
export function renderMonthlyRequestNotification(input: NotificationMailInput): RenderedMail {
  const company = oneLine(input.companyName) || 'Unbenanntes Unternehmen';
  const period = periodOf(input.month);
  const result = input.sent ? 'versendet' : 'fehlgeschlagen';
  const heading = `Dokumentanfrage ${result}`;
  return germanMail(input.appUrl, company, `${heading}: ${company}, ${period}`, heading, [
    `Unternehmen: ${company}`,
    `Monat: ${period}`,
    `Angefordert von: ${oneLine(input.requestedBy) || 'unbekannt'}`,
    `Empfänger: ${input.recipient}`,
    `Ergebnis: ${result}`,
  ]);
}
