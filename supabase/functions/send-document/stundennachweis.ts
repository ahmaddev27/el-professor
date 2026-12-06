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
  maskAddress,
  MAX_TOTAL_PDF_BYTES,
  parseStundennachweisRequest,
  recentlyMailed,
  renderStundennachweisMail,
  type SavedSheetRow,
  STUNDENNACHWEIS_BUCKET,
} from "../_shared/send-document-core.ts";

const FN = "send-document";
const LOG_CONTEXT = { purpose: "stundennachweis" };

const SHEET_COLUMNS =
  "id, company_id, driver_id, driver_name, month, year, pdf_storage_path, generation_source, generated_at, updated_at, mailed_at";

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

  const results: { to: string; ok: boolean }[] = [];
  for (const to of recipients) {
    try {
      await sendMail({ to, ...mail, fromName: settings.senderName, attachments });
      results.push({ to: maskAddress(to), ok: true });
    } catch (err) {
      logFailure(FN, "send_mail", LOG_CONTEXT, err);
      results.push({ to: maskAddress(to), ok: false });
    }
  }
  const delivered = results.filter((result) => result.ok).length;
  if (delivered === 0) return answer(502, { ok: false, reason: "send_failed", results, ...summary });

  // The record of the send, on exactly the rows that went out.
  const { error: recordError } = await admin
    .from("saved_stundennachweise")
    .update({ mailed_at: now.toISOString(), mailed_recipient_count: delivered })
    .in("id", check.sheets.map((sheet) => sheet.id))
    .eq("company_id", companyId);
  if (recordError) logFailure(FN, "record_send", LOG_CONTEXT, recordError);

  return answer(200, {
    ok: delivered === recipients.length,
    mode,
    ...summary,
    delivered,
    results,
    recorded: !recordError,
    total_bytes: totalBytes,
  });
}
