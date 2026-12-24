/**
 * The sentence a user reads when an export did not produce a file.
 *
 * Pure, with `t` passed in, so every kind of failure can be asserted without a
 * renderer. Every message says that no file was created, because that is the
 * thing the person at the button needs to know and cannot see.
 */
import type { TranslationKey, TranslationVars } from '../i18n';
import { ExportServiceError, type ExportFailureDetail, type ExportFailureKind } from './exportService';

type Translate = (key: TranslationKey, vars?: TranslationVars) => string;

const REJECTION_REASONS: ReadonlySet<string> = new Set([
  'illegal_character',
  'cell_too_long',
  'invalid_sheet_name',
  'too_many_cells',
  'too_many_rows',
  'too_many_columns',
]);

/**
 * The service could not read the request at all, and a reload is the way out
 * when the page and the service speak different contract versions. After a
 * rollback the version 1 service checks its keys before its version, so a tab
 * still on the new bundle is answered `invalid_payload`, not
 * `unsupported_version`; `fetchWorkbook` marks such a request. A current service
 * refusing a broken version 2 payload answers `invalid_payload` too, so the
 * sentence says the request could not be read and only that the page may be out
 * of date. A version 1 payload refused as `invalid_payload` keeps the general
 * reason.
 */
function unreadableRequest({ code, requestBeyondVersion1 }: ExportFailureDetail): boolean {
  return code === 'unsupported_version' || (code === 'invalid_payload' && requestBeyondVersion1 === true);
}

function reasonKey(detail: ExportFailureDetail): TranslationKey {
  if (unreadableRequest(detail)) return 'export.reason.unreadableRequest';
  const { code } = detail;
  // Every code in REJECTION_REASONS has a key of this shape in all three
  // dictionaries; exportFailureMessage.test.ts asserts it for each one.
  return `export.reason.${code && REJECTION_REASONS.has(code) ? code : 'other'}` as TranslationKey;
}

const SIMPLE_MESSAGES: Partial<Record<ExportFailureKind, TranslationKey>> = {
  unreachable: 'export.error.unreachable',
  timeout: 'export.error.timeout',
  busy: 'export.error.busy',
  unauthorized: 'export.error.unauthorized',
  too_large: 'export.error.tooLarge',
};

function rejectionMessage(error: ExportServiceError, t: Translate): string {
  const { sheet, row, column } = error.detail;
  const reason = t(reasonKey(error.detail));
  if (sheet === undefined || row === undefined || column === undefined) {
    return t('export.error.rejected', { reason });
  }
  return t('export.error.rejectedAt', { reason, sheet, row, column });
}

function rateLimitMessage(error: ExportServiceError, t: Translate): string {
  const seconds = error.detail.retryAfterSeconds;
  return seconds === undefined
    ? t('export.error.rateLimitedNoWait')
    : t('export.error.rateLimited', { seconds });
}

function serverMessage(error: ExportServiceError, t: Translate): string {
  const requestId = error.detail.requestId;
  return requestId ? t('export.error.server', { requestId }) : t('export.error.serverNoRef');
}

export function exportFailureMessage(error: Error, t: Translate): string {
  if (!(error instanceof ExportServiceError)) return t('export.error.local');
  const simple = SIMPLE_MESSAGES[error.kind];
  if (simple) return t(simple);
  if (error.kind === 'rejected') return rejectionMessage(error, t);
  if (error.kind === 'rate_limited') return rateLimitMessage(error, t);
  return serverMessage(error, t);
}
