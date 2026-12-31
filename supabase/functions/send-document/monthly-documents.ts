/**
 * send-document, kind `monthly_documents`: the Umsatzübersicht and the
 * Kassenübersicht of one completed month, as two PDFs, to the address the
 * customer names (owner, 31.12.2026). The decisions live in
 * `_shared/monthly-documents-core.ts`, which vitest runs.
 *
 * ## The one deliberate exception
 *
 * Every other kind takes no address from the request. This one does, because the
 * customer says where its accountant documents go. The caller also chooses what
 * is inside the two PDFs and, as the company's name, one string of the mail.
 * What limits it: one bare address, a fixed covering text, the name on one line
 * and capped, exactly two attachments that start with `%PDF-`, file names built
 * here, one size limit for both, and inside `monthly_document_request_claim` a
 * one-at-a-time rule, limits per company and a daily cap per recipient across
 * all companies.
 *
 * The files themselves are drawn by the browser, by the same code as the two
 * downloads, so a mailed document and a downloaded one cannot differ.
 *
 * ## Who may ask
 *
 * `index.ts` has resolved the token's user and an active profile with a company.
 * Here the database must name that company as the active one (so a view context
 * or a suspended company asks for nothing), and the role must hold `documents`
 * with edit, `income` with view and `cash-balance` (the Kassenbuch) with view.
 *
 * ## Record, send, record
 *
 * The covering mail is rendered first, so a wrong `APP_URL` takes no slot. The
 * row is written before the mail leaves. A worker stopped in between leaves it
 * `sending`, which every screen reads as unknown after a few minutes. `failed`
 * is not proof that nothing arrived: `sendMail` gives up after 10 s, and the
 * reply to a delivered mail can be the part that is lost. The owner's
 * notification runs after the response and never changes the customer's answer.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sendMail } from "../_shared/mail.ts";
import { loadMailDeliverySettings } from "../_shared/mail-template.ts";
import { logFailure } from "../_shared/otp-core.ts";
import { runAfterResponse } from "../_shared/run-after-response.ts";
import {
  CONFIRMATION_VERSION,
  isSingleMailAddress,
  type MonthlyDocumentsRequest,
  monthlyFileNames,
  parseMonthlyDocumentsRequest,
  renderMonthlyDocumentsMail,
  renderMonthlyRequestNotification,
} from "../_shared/monthly-documents-core.ts";
import type { RenderedMail } from "../_shared/otp-mail.ts";
import type { HandlerResult } from "./stundennachweis.ts";

const FN = "send-document";
const LOG_CONTEXT = { purpose: "monthly_documents" };

export interface MonthlyDocumentsContext {
  /** Service role: reads the company name and writes the request record. */
  admin: SupabaseClient;
  /** The caller's own token: asks the database what the caller may do. */
  asCaller: SupabaseClient;
  companyId: string;
  userId: string;
  userEmail: string;
  body: unknown;
  appUrl: string;
  now: Date;
}

const answer = (status: number, body: Record<string, unknown>): HandlerResult => ({ status, body });
const refuse = (status: number, reason: string): HandlerResult => answer(status, { ok: false, reason });

/** What the role must hold: the page's button, and the two documents' own pages. */
const REQUIRED_RIGHTS = [
  { p_page: "documents", p_need_edit: true },
  { p_page: "income", p_need_edit: false },
  { p_page: "cash-balance", p_need_edit: false },
];

async function refusalOfCaller(ctx: MonthlyDocumentsContext): Promise<HandlerResult | null> {
  const { data: active, error } = await ctx.asCaller.rpc("get_active_company_id");
  if (error) {
    logFailure(FN, "active_company", LOG_CONTEXT, error);
    return refuse(500, "company_state_unavailable");
  }
  if (active !== ctx.companyId) return refuse(403, "company_not_active");
  for (const right of REQUIRED_RIGHTS) {
    const permit = await ctx.asCaller.rpc("current_role_permits", right);
    if (permit.error) {
      logFailure(FN, "role_permits", LOG_CONTEXT, permit.error);
      return refuse(500, "permission_unavailable");
    }
    if (permit.data !== true) return refuse(403, "not_authorized");
  }
  return null;
}

type Claim = { id: string; notifyEmail: string | null } | { refusal: HandlerResult };

async function claimRequest(ctx: MonthlyDocumentsContext, request: MonthlyDocumentsRequest): Promise<Claim> {
  const { data, error } = await ctx.admin.rpc("monthly_document_request_claim", {
    p_company_id: ctx.companyId,
    p_requested_by: ctx.userId,
    p_month: `${request.month}-01`,
    p_recipient_email: request.recipient,
    p_confirmation_version: CONFIRMATION_VERSION,
  });
  if (error) {
    logFailure(FN, "claim", LOG_CONTEXT, error);
    return { refusal: refuse(500, "record_failed") };
  }
  if (data?.ok === true && typeof data.id === "string") {
    return { id: data.id, notifyEmail: typeof data.notify_email === "string" ? data.notify_email : null };
  }
  if (data?.reason === "already_running") return { refusal: refuse(409, "already_running") };
  if (data?.reason === "rate_limited") return { refusal: refuse(429, "rate_limited") };
  return { refusal: refuse(500, "record_failed") };
}

async function senderName(ctx: MonthlyDocumentsContext): Promise<string | null> {
  const settings = await loadMailDeliverySettings(
    { rpc: (fn, args) => ctx.admin.rpc(fn, args) },
    null,
    (err) => logFailure(FN, "mail_settings", LOG_CONTEXT, err),
  );
  return settings.senderName;
}

/** Sends both files to the customer's address; false when the mail did not leave. */
async function deliver(
  ctx: MonthlyDocumentsContext,
  request: MonthlyDocumentsRequest,
  names: { income: string; cash: string },
  mail: RenderedMail,
  fromName: string | null,
): Promise<boolean> {
  try {
    await sendMail({
      to: request.recipient,
      ...mail,
      fromName,
      attachments: [
        { filename: names.income, contentType: "application/pdf", content: request.incomePdf },
        { filename: names.cash, contentType: "application/pdf", content: request.cashPdf },
      ],
    });
    return true;
  } catch (err) {
    logFailure(FN, "send", LOG_CONTEXT, err);
    return false;
  }
}

async function record(ctx: MonthlyDocumentsContext, fn: string, args: Record<string, unknown>): Promise<void> {
  const { error } = await ctx.admin.rpc(fn, args);
  if (error) logFailure(FN, fn, LOG_CONTEXT, error);
}

/** The owner's mail and its record. Never rejects: nothing waits to hear of it. */
async function notifyAndRecord(
  ctx: MonthlyDocumentsContext,
  request: MonthlyDocumentsRequest,
  id: string,
  facts: { address: string | null; companyName: string; sent: boolean; fromName: string | null },
): Promise<void> {
  try {
    const outcome = await notifyOwner(ctx, request, facts);
    await record(ctx, "monthly_document_request_notified", { p_id: id, p_outcome: outcome });
  } catch (err) {
    logFailure(FN, "notify_record", LOG_CONTEXT, err);
  }
}

async function notifyOwner(
  ctx: MonthlyDocumentsContext,
  request: MonthlyDocumentsRequest,
  facts: { address: string | null; companyName: string; sent: boolean; fromName: string | null },
): Promise<"sent" | "failed" | "not_configured"> {
  if (!isSingleMailAddress(facts.address)) return "not_configured";
  try {
    const mail = renderMonthlyRequestNotification({
      companyName: facts.companyName,
      month: request.month,
      appUrl: ctx.appUrl,
      requestedBy: ctx.userEmail,
      recipient: request.recipient,
      sent: facts.sent,
    });
    await sendMail({ to: facts.address, ...mail, fromName: facts.fromName });
    return "sent";
  } catch (err) {
    logFailure(FN, "notify", LOG_CONTEXT, err);
    return "failed";
  }
}

export async function handleMonthlyDocuments(ctx: MonthlyDocumentsContext): Promise<HandlerResult> {
  const parsed = parseMonthlyDocumentsRequest(ctx.body, ctx.now);
  if (!parsed.ok) return refuse(parsed.reason === "too_large" ? 413 : 400, parsed.reason);
  const request = parsed.value;

  const refusal = await refusalOfCaller(ctx);
  if (refusal) return refusal;

  const { data: company, error: companyError } = await ctx.admin
    .from("companies").select("name").eq("id", ctx.companyId).maybeSingle();
  if (companyError) {
    logFailure(FN, "company", LOG_CONTEXT, companyError);
    return refuse(500, "company_state_unavailable");
  }
  const companyName = (company?.name ?? "").trim();
  let mail: RenderedMail;
  try {
    mail = renderMonthlyDocumentsMail({ companyName, month: request.month, appUrl: ctx.appUrl });
  } catch (err) {
    logFailure(FN, "render_mail", LOG_CONTEXT, err);
    return refuse(500, "not_configured");
  }

  const claim = await claimRequest(ctx, request);
  if ("refusal" in claim) return claim.refusal;

  const fromName = await senderName(ctx);
  const sent = await deliver(ctx, request, monthlyFileNames(companyName, request.month), mail, fromName);
  await record(ctx, "monthly_document_request_finish", {
    p_id: claim.id,
    p_status: sent ? "sent" : "failed",
    p_failure_code: sent ? null : "send_failed",
  });
  const notice = notifyAndRecord(ctx, request, claim.id, {
    address: claim.notifyEmail, companyName, sent, fromName,
  });
  if (!runAfterResponse(notice)) await notice;

  return sent ? answer(200, { ok: true, to: request.recipient }) : refuse(502, "send_failed");
}
