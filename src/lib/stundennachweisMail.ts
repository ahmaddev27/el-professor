/**
 * The screen's half of mailing saved Stundennachweise (brief of 06.12.2026):
 * which sentence a refusal reads as, and which refusals leave the sheets
 * sendable one by one. Pure, so the mapping is tested without a renderer.
 *
 * The function's own reasons are in `supabase/functions/send-document/` and
 * `_shared/send-document-core.ts`; a reason this build does not know reads as
 * the generic failure, never as success and never as its raw code.
 */
import type { TranslationKey } from '../i18n';

// A Map, not an object: `toString` or `constructor` must not read as a reason.
const REASON_KEYS = new Map<string, TranslationKey>(Object.entries({
  invalid_request: 'stn.mail.reason.invalidRequest',
  unknown_kind: 'stn.mail.reason.invalidRequest',
  too_many_sheets: 'stn.mail.reason.tooManySheets',
  no_company: 'stn.mail.reason.noCompany',
  account_not_active: 'stn.mail.reason.accountNotActive',
  company_not_active: 'stn.mail.reason.companyNotActive',
  not_authorized: 'stn.mail.reason.notAuthorized',
  not_authenticated: 'stn.mail.reason.notAuthenticated',
  sheet_not_found: 'stn.mail.reason.sheetNotFound',
  mixed_months: 'stn.mail.reason.mixedMonths',
  sheet_not_from_monatsplanung: 'stn.mail.reason.notFromPlanning',
  sheet_without_pdf: 'stn.mail.reason.withoutPdf',
  sheet_changed_after_pdf: 'stn.mail.reason.changedAfterPdf',
  pdf_path_invalid: 'stn.mail.reason.pdfPathInvalid',
  pdf_missing: 'stn.mail.reason.pdfMissing',
  no_recipients: 'stn.mail.reason.noRecipients',
  recently_mailed: 'stn.mail.reason.recentlyMailed',
  too_large: 'stn.mail.reason.tooLarge',
  send_failed: 'stn.mail.reason.sendFailed',
  partial_delivery: 'stn.mail.reason.partialDelivery',
  record_failed: 'stn.mail.reason.recordFailed',
  unknown_outcome: 'stn.mail.reason.unknownOutcome',
  not_configured: 'stn.mail.reason.notConfigured',
  network: 'stn.mail.reason.network',
  company_state_unavailable: 'stn.mail.reason.unavailable',
  permission_unavailable: 'stn.mail.reason.unavailable',
  sheets_unavailable: 'stn.mail.reason.unavailable',
  recipients_unavailable: 'stn.mail.reason.unavailable',
} satisfies Record<string, TranslationKey>));

/** The sentence for a refusal; `{names}` in it is the drivers the refusal names. */
export function stundennachweisMailReasonKey(reason: string | null): TranslationKey {
  return (reason !== null && REASON_KEYS.get(reason)) || 'stn.mail.reason.generic';
}

/**
 * Refusals about the month as one mail, where each sheet may still go on its
 * own: too large together, or some sheets not sendable. The others (a role, a
 * company state, no recipient) refuse every sheet alike.
 */
const PER_SHEET_REASONS = new Set([
  'too_large',
  'sheet_changed_after_pdf',
  'sheet_without_pdf',
  'sheet_not_from_monatsplanung',
  'pdf_missing',
  'mixed_months',
]);

export function stundennachweisMailOffersPerSheet(reason: string | null, sheetCount: number): boolean {
  return sheetCount > 1 && reason !== null && PER_SHEET_REASONS.has(reason);
}

/** A saved sheet as the archive holds it, enough to tell whether it is sendable. */
export interface MailableSheetFields {
  generation_source?: string | null;
  pdf_storage_path?: string | null;
}

/** Only a Monatsplanung sheet with a stored PDF can be mailed; the function checks again. */
export function isMailableSheet(sheet: MailableSheetFields): boolean {
  return sheet.generation_source === 'monatsplanung'
    && typeof sheet.pdf_storage_path === 'string'
    && sheet.pdf_storage_path !== '';
}

/**
 * Whether the record of a send is about the sheet as it now stands: the send
 * came at or after the PDF it carried. A sheet saved again after its mail reads
 * as not sent, because the mailed PDF is not the current one. The function's
 * `mailedSinceSaved` (`_shared/send-document-core.ts`) is the same rule, and
 * `stundennachweisMail.test.ts` holds the two to the same answers.
 */
export function mailedCurrentSheet(mailedAt: string | null | undefined, generatedAt: string | null | undefined): boolean {
  const mailed = timeOf(mailedAt);
  const generated = timeOf(generatedAt);
  return mailed !== null && generated !== null && mailed >= generated;
}

function timeOf(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
