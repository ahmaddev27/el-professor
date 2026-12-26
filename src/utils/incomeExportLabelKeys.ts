/** The labels of the codes `income_invoice_documents` stores (the split a period is cut by). */
import type { TranslationKey } from '../i18n';
import type { SplitMode } from './incomeExport/types';

export const INCOME_EXPORT_SPLIT_LABEL_KEYS: Record<SplitMode, TranslationKey> = {
  weekly: 'inc.export.split.weekly',
  single: 'inc.export.split.single',
};
