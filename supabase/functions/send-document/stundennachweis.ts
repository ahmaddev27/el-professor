/**
 * send-document, kind `stundennachweis`: the saved Stundennachweise of one month
 * go to the company's administrators as PDF attachments (brief of 06.12.2026,
 * Part 2). The decisions live in `_shared/send-document-core.ts`, which vitest
 * runs; this file only reads, downloads, sends and records.
 *
 * ## Who may send, and to whom
 *
 * - **The caller** is resolved by `index.ts` exactly as for the Abrechnung: the
 *   token's own user, a `user_profiles` row with a company (a company-less
 *   platform account is refused with `no_company`, in a support or view context
 *   as much as outside one) and status `active`. This kind adds two checks the
 *   Abrechnung does not make, because it writes a record on the rows: the
 *   database's `get_active_company_id()`, asked with the caller's own token, must
 *   name that same company (so a suspended, unapproved or unsubscribed company
 *   sends nothing), and `current_role_permits('documents', true)` must hold — the
 *   right that already gates every write of `saved_stundennachweise`.
 * - **The sheets** are read by id with the service role and scoped to that
 *   company; a sheet of another company is "not found". Only the Monatsplanung
 *   save's sheets go out, and only while the row is unchanged since its PDF.
 * - **The PDFs** are read from `stundennachweise-pdfs` by each row's own
 *   `pdf_storage_path`, never by a path from the request, and the path must sit
 *   in the company's folder.
 * - **The recipients** are the company's administrators
 *   (`loadAdministratorAddresses`). No address is ever taken from the request.
 *
 * ## One mail per administrator
 *
 * `sendMail` speaks to one recipient, and one message per administrator also
 * keeps each of them from seeing the others' addresses. The mails go one after
 * another, not in parallel: each send builds its own MIME copy of every PDF, and
 * the worker has 256 MB.
 *
 * ## Claim, send, put back (review of PR #456, 06.12.2026)
 *
 * The record is claimed before the first mail, with one conditional UPDATE
 * that only takes sheets not mailed in the last `RESEND_GUARD_MS`; a request
 * that claims fewer sheets than it names sends nothing. When every
 * administrator got the mail, the claim is the record. When any did not, the
 * record each sheet held before is put back, so a partial send never reads as
 * mailed and a retry is possible at once. A claim that cannot be written sends
 * nothing (`record_failed`). The rules are `send-document-core.ts`'s, where
 * vitest runs them.
 *
 * What this cannot cover: a worker stopped between the claim and the put-back
 * (the 60 s limit, a crash). The sheets then read as mailed to every planned
 * administrator although some mails may not have gone out, and the browser's
 * answer is `unknown_outcome`. No mail is started `SEND_PHASE_BUDGET_MS` after
 * the request began, which keeps the 60 s limit out of an ordinary send.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { sendMail } from "../_shared/mail.ts";
import { loadMailDeliverySettings } from "../_shared/mail-template.ts";
import { loadAdministratorAddresses } from "../_shared/notification-delivery.ts";
import { logFailure } from "../_shared/otp-core.ts";
import {
  attachmentFileNames,
  bytesToBase64,
  checkSheets,
  exceedsAttachmentLimit,
  claimableFilter,
  type DeliveryResult,
  maskAddress,
  MAX_TOTAL_PDF_BYTES,
  mayStartAnotherSend,
  parseStundennachweisRequest,
  recentlyMailed,
  renderStundennachweisMail,
  restoreGroups,
  type SavedSheetRow,
  sendVerdict,
  STUNDENNACHWEIS_BUCKET,
} from "../_shared/send-document-core.ts";

const FN = "send-document";
const LOG_CONTEXT = { purpose: "stundennachweis" };

const SHEET_COLUMNS =
  "id, company_id, driver_id, driver_name, month, year, pdf_storage_path, generation_source, generated_at, updated_at, mailed_at, mailed_recipient_count";

export interface StundennachweisContext {
  /** Service role: reads the rows, the files and the recipients; writes the record. */
  admin: SupabaseClient;
  /** The caller's own token: asks the database what the caller may do. */
  asCaller: SupabaseClient;
  /** The caller's membership, as index.ts resolved it. */
  companyId: string;
  body: unknown;
  appUrl: string;
  now: Date;
}

export interface HandlerResult {
  status: number;
  body: Record<string, unknown>;
}

const answer = (status: number, body: Record<string, unknown>): HandlerResult => ({ status, body });

export async function handleStundennachweis(ctx: StundennachweisContext): Promise<HandlerResult> {
  const { admin, asCaller, companyId, now } = ctx;

  const parsed = parseStundennachweisRequest(ctx.body);
  if (!parsed.ok) return answer(400, { ok: false, reason: parsed.reason });
  const { recordIds, mode } = parsed.value;

  // The company's state and the caller's right, both as the database answers them.
  const { data: active, error: activeError } = await asCaller.rpc("get_active_company_id");
  if (activeError) {
    logFailure(FN, "active_company", LOG_CONTEXT, activeError);
    return answer(500, { ok: false, reason: "company_state_unavailable" });
  }
  if (active !== companyId) return answer(403, { ok: false, reason: "company_not_active" });

  const { data: mayEdit, error: permitError } = await asCaller.rpc("current_role_permits", {
    p_page: "documents",
    p_need_edit: true,
  });
  if (permitError) {
    logFailure(FN, "role_permits", LOG_CONTEXT, permitError);
    return answer(500, { ok: false, reason: "permission_unavailable" });
  }
  if (mayEdit !== true) return answer(403, { ok: false, reason: "not_authorized" });

  const { data: rows, error: rowsError } = await admin
    .from("saved_stundennachweise")
    .select(SHEET_COLUMNS)
    .in("id", recordIds)
    .eq("company_id", companyId);
  if (rowsError) {
    logFailure(FN, "load_sheets", LOG_CONTEXT, rowsError);
    return answer(500, { ok: false, reason: "sheets_unavailable" });
  }
  const sheetRows = (rows ?? []) as SavedSheetRow[];

  const check = checkSheets(sheetRows, recordIds, companyId);
  if (!check.ok) {
    const status = check.reason === "sheet_not_found" ? 404 : 409;
    return answer(status, { ...check });
  }

  let recipients: string[];
  try {
    recipients = await loadAdministratorAddresses(admin, companyId, now);
  } catch (err) {
    logFailure(FN, "recipients", LOG_CONTEXT, err);
    return answer(500, { ok: false, reason: "recipients_unavailable" });
  }

  const summary = {
    month: check.month,
    year: check.year,
    sheet_count: check.sheets.length,
    recipient_count: recipients.length,
    already_mailed: check.alreadyMailed,
    driver_names: check.sheets.map((sheet) => sheet.driverName),
    limit_bytes: MAX_TOTAL_PDF_BYTES,
  };

  if (mode === "preview") return answer(200, { ok: true, mode, ...summary });

  if (recipients.length === 0) return answer(409, { ok: false, reason: "no_recipients", ...summary });
  // A cheap first refusal before anything is downloaded. The claim below is the
  // check that holds against a second request running at the same time.
  if (recentlyMailed(sheetRows, now.getTime())) {
    return answer(409, { ok: false, reason: "recently_mailed", ...summary });
  }

  // The covering mail first: it is cheap, and a missing APP_URL should stop the
  // send before anything is downloaded.
  const { data: company } = await admin.from("companies").select("name").eq("id", companyId).maybeSingle();
  let mail;
  try {
    mail = renderStundennachweisMail({
      companyName: (company?.name ?? "").trim(),
      month: check.month,
      year: check.year,
      driverNames: check.sheets.map((sheet) => sheet.driverName),
      appUrl: ctx.appUrl,
    });
  } catch (err) {
    logFailure(FN, "render_mail", LOG_CONTEXT, err);
    return answer(500, { ok: false, reason: "not_configured" });
  }

  // The PDFs, one at a time, stopping as soon as the total passes the limit.
  const files: Uint8Array[] = [];
  let totalBytes = 0;
  for (const sheet of check.sheets) {
    const { data: blob, error: fileError } = await admin.storage
      .from(STUNDENNACHWEIS_BUCKET)
      .download(sheet.storagePath);
    if (fileError || !blob) {
      logFailure(FN, "download_pdf", LOG_CONTEXT, fileError ?? new Error("empty download"));
      return answer(409, { ok: false, reason: "pdf_missing", driverNames: [sheet.driverName], ...summary });
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    totalBytes += bytes.byteLength;
    if (exceedsAttachmentLimit(totalBytes)) {
      return answer(413, { ok: false, reason: "too_large", ...summary });
    }
    files.push(bytes);
  }

  const names = attachmentFileNames(check.sheets.map((sheet) => sheet.driverName), check.month, check.year);
  const attachments = files.map((bytes, i) => ({
    filename: names[i],
    contentType: "application/pdf",
    content: bytesToBase64(bytes),
  }));
  files.length = 0;

  const settings = await loadMailDeliverySettings(
    { rpc: (fn: string, args: Record<string, unknown>) => admin.rpc(fn, args) },
    null,
    (err) => logFailure(FN, "mail_settings", LOG_CONTEXT, err),
  );

  // The claim: one conditional write, before any mail. The time is the
  // request's start, which is before the rows were read.
  const sheetIds = check.sheets.map((sheet) => sheet.id);
  const claimedAt = now.toISOString();
  const { data: claimed, error: claimError } = await admin
    .from("saved_stundennachweise")
    .update({ mailed_at: claimedAt, mailed_recipient_count: recipients.length })
    .in("id", sheetIds)
    .eq("company_id", companyId)
    .or(claimableFilter(now.getTime()))
    .select("id");
  if (claimError) {
    logFailure(FN, "claim_send", LOG_CONTEXT, claimError);
    // The statement is atomic, so normally nothing was written; a reply lost
    // after the commit is the case this put-back covers.
    await putBack(admin, companyId, sheetRows, sheetIds, claimedAt);
    return answer(500, { ok: false, reason: "record_failed", ...summary });
  }
  const claimedIds = (claimed ?? []).map((row: { id: string }) => row.id);
  if (claimedIds.length !== sheetIds.length) {
    // Another request claimed some of them first; nothing has been sent.
    await putBack(admin, companyId, sheetRows, claimedIds, claimedAt);
    return answer(409, { ok: false, reason: "recently_mailed", ...summary });
  }

  const requestStartMs = now.getTime();
  const results: DeliveryResult[] = [];
  for (const to of recipients) {
    if (!mayStartAnotherSend(requestStartMs, Date.now())) {
      results.push({ to: maskAddress(to), outcome: "failed" });
      continue;
    }
    try {
      await sendMail({ to, ...mail, fromName: settings.senderName, attachments });
      results.push({ to: maskAddress(to), outcome: "delivered" });
    } catch (err) {
      logFailure(FN, "send_mail", LOG_CONTEXT, err);
      results.push({ to: maskAddress(to), outcome: "failed" });
    }
  }
  const delivered = results.filter((result) => result.outcome === "delivered").length;
  const verdict = sendVerdict(results);

  if (verdict.ok) {
    return answer(200, { ok: true, mode, ...summary, delivered, results, total_bytes: totalBytes });
  }

  // Not every administrator got it: the record goes back to what it was.
  const restored = await putBack(admin, companyId, sheetRows, sheetIds, claimedAt);
  return answer(verdict.status, {
    ok: false,
    reason: verdict.reason,
    mode,
    ...summary,
    delivered,
    results,
    restored,
    total_bytes: totalBytes,
  });
}

/**
 * Puts each claimed sheet's record back to what was read before the claim, one
 * UPDATE per group, and only where the row still holds this request's claim.
 * True when every group was written.
 */
async function putBack(
  admin: SupabaseClient,
  companyId: string,
  before: readonly SavedSheetRow[],
  claimedIds: readonly string[],
  claimedAt: string,
): Promise<boolean> {
  let ok = true;
  for (const group of restoreGroups(before, claimedIds)) {
    const { error } = await admin
      .from("saved_stundennachweise")
      .update({ mailed_at: group.mailedAt, mailed_recipient_count: group.recipientCount })
      .in("id", group.ids)
      .eq("company_id", companyId)
      .eq("mailed_at", claimedAt);
    if (error) {
      logFailure(FN, "restore_record", LOG_CONTEXT, error);
      ok = false;
    }
  }
  return ok;
}
