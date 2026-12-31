/**
 * The browser's half of requesting a month's two accountant PDFs by mail: who sees the button, how
 * the two files are made, and which sentence a refusal reads as. Pure, so it is tested without a
 * renderer. What the function accepts is `_shared/monthly-documents-core.ts`.
 */
import { exceedsMonthlyTotal } from '../../supabase/functions/_shared/monthly-documents-core';
import type { TranslationKey } from '../i18n';
import { previewBlocks } from '../utils/incomeExport/previewState';
import type { InvoicePreview } from '../utils/incomeExport/types';
import type { PdfFile } from '../utils/periodExport/types';
import type { CompanyScopeKind } from './companyScope';

export interface MonthlyDocumentsAccess {
  /** A platform context cannot request: the declaration is the customer's own. */
  scopeKind: CompanyScopeKind;
  can: (page: 'documents' | 'income' | 'cash-balance', action: 'view' | 'edit') => boolean;
  /** Without the salary payouts the Kassenübersicht would be wrong. */
  ledgerInScope: boolean;
}

export function mayRequestMonthlyDocuments({ scopeKind, can, ledgerInScope }: MonthlyDocumentsAccess): boolean {
  return scopeKind === 'own' && ledgerInScope
    && can('documents', 'edit') && can('income', 'view') && can('cash-balance', 'view');
}

export interface MonthlyFilesDeps<CashDocument> {
  ledgerInScope: boolean;
  /** Read at the send, not when the dialog opened: both files must show the same moment. Null when it failed. */
  readIncome: () => Promise<InvoicePreview | null>;
  drawIncome: (preview: InvoicePreview) => Promise<PdfFile>;
  readCashBook: () => Promise<CashDocument>;
  drawCashBook: (document: CashDocument) => Promise<PdfFile>;
}

export type MonthlyFilesProblem =
  | 'ledger_out_of_scope' | 'income_read_failed' | 'no_uber_rows' | 'cash_read_failed' | 'file_failed' | 'too_large';

export type MonthlyFiles =
  | { ok: true; income: Blob; cash: Blob; logoMissing: boolean }
  | { ok: false; reason: MonthlyFilesProblem };

async function drawBoth<CashDocument>(
  deps: MonthlyFilesDeps<CashDocument>, preview: InvoicePreview, ledger: CashDocument,
): Promise<MonthlyFiles> {
  const income = await deps.drawIncome(preview);
  const cash = await deps.drawCashBook(ledger);
  if (exceedsMonthlyTotal(income.blob.size, cash.blob.size)) return { ok: false, reason: 'too_large' };
  return { ok: true, income: income.blob, cash: cash.blob, logoMissing: income.logoMissing || cash.logoMissing };
}

/** Both files or neither: one that cannot be made means nothing is sent. */
export async function prepareMonthlyFiles<CashDocument>(deps: MonthlyFilesDeps<CashDocument>): Promise<MonthlyFiles> {
  if (!deps.ledgerInScope) return { ok: false, reason: 'ledger_out_of_scope' };
  const preview = await deps.readIncome();
  if (!preview) return { ok: false, reason: 'income_read_failed' };
  if (previewBlocks(preview).length > 0) return { ok: false, reason: 'no_uber_rows' };
  let ledger: CashDocument;
  try {
    ledger = await deps.readCashBook();
  } catch (error) {
    console.error('Could not read the Kassenbuch:', error);
    return { ok: false, reason: 'cash_read_failed' };
  }
  try {
    return await drawBoth(deps, preview, ledger);
  } catch (error) {
    console.error('Could not draw the monthly documents:', error);
    return { ok: false, reason: 'file_failed' };
  }
}

// A Map, not an object: `toString` or `constructor` must not read as a reason.
const REASON_KEYS = new Map<string, TranslationKey>(Object.entries({
  ledger_out_of_scope: 'bargeld.ledgerUnavailable',
  no_uber_rows: 'mdoc.reason.noUberRows',
  income_read_failed: 'mdoc.reason.unavailable',
  refused: 'mdoc.reason.unavailable',
  cash_read_failed: 'mdoc.reason.cashReadFailed',
  file_failed: 'mdoc.reason.fileFailed',
  too_large: 'mdoc.reason.tooLarge',
  invalid_request: 'mdoc.reason.invalidRequest',
  unknown_kind: 'mdoc.reason.invalidRequest',
  method_not_allowed: 'mdoc.reason.invalidRequest',
  invalid_file: 'mdoc.reason.fileFailed',
  invalid_month: 'mdoc.reason.invalidMonth',
  not_confirmed: 'mdoc.reason.notConfirmed',
  invalid_recipient: 'mdoc.reason.invalidRecipient',
  no_company: 'mdoc.reason.notAuthorized',
  not_authorized: 'mdoc.reason.notAuthorized',
  account_not_active: 'mdoc.reason.accountNotActive',
  company_not_active: 'mdoc.reason.companyNotActive',
  not_authenticated: 'mdoc.reason.notAuthenticated',
  already_running: 'mdoc.reason.alreadyRunning',
  rate_limited: 'mdoc.reason.rateLimited',
  record_failed: 'mdoc.reason.unavailable',
  profile_unavailable: 'mdoc.reason.unavailable',
  company_state_unavailable: 'mdoc.reason.unavailable',
  permission_unavailable: 'mdoc.reason.unavailable',
  not_configured: 'mdoc.reason.notConfigured',
  send_failed: 'mdoc.reason.sendFailed',
  unknown_outcome: 'mdoc.reason.unknownOutcome',
} satisfies Record<string, TranslationKey>));

/** A reason this build does not know reads as the generic failure, never as success. */
export function monthlyDocumentsReasonKey(reason: string): TranslationKey {
  return REASON_KEYS.get(reason) ?? 'mdoc.reason.sendFailed';
}

// A mail server may have taken the mail although the answer says otherwise: the send hints warn before a second request.
const HINT_KEYS = new Map<string, TranslationKey>([
  ['rate_limited', 'mdoc.hint.rateLimitAddress'],
  ['send_failed', 'mdoc.hint.mayArriveCheck'],
  ['unknown_outcome', 'mdoc.hint.mayArrive'],
]);

/** The second sentence of a refusal, or null when the first says it all. */
export function monthlyDocumentsHintKey(reason: string): TranslationKey | null {
  return HINT_KEYS.get(reason) ?? null;
}
