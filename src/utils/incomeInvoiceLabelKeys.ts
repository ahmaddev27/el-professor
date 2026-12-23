/** The labels of the codes `income_invoices` and `income_invoice_documents` store. */
import type { TranslationKey } from '../i18n';
import type { InvoiceStatus, SplitMode } from './incomeInvoice/types';

export const INCOME_INVOICE_STATUS_LABEL_KEYS: Record<InvoiceStatus, TranslationKey> = {
  issued: 'inc.invoice.status.issued',
  cancelled: 'inc.invoice.status.cancelled',
};

export const INCOME_INVOICE_SPLIT_LABEL_KEYS: Record<SplitMode, TranslationKey> = {
  weekly: 'inc.invoice.split.weekly',
  single: 'inc.invoice.split.single',
};
