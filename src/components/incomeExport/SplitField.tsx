import { useTranslation } from '../../contexts/LanguageContext';
import { INCOME_INVOICE_SPLIT_LABEL_KEYS } from '../../utils/incomeInvoiceLabelKeys';
import type { SplitMode } from '../../utils/incomeInvoice/types';
import { Field, NativeSelect } from '../ui';

const SPLITS: SplitMode[] = ['weekly', 'single'];

interface SplitFieldProps {
  value: SplitMode;
  disabled: boolean;
  onChange: (next: SplitMode) => void;
}

/** Weekly rows or one sum: the income export's own field of the period picker. */
export default function SplitField({ value, disabled, onChange }: SplitFieldProps) {
  const { t } = useTranslation();
  return (
    <Field label={t('inc.invoice.split.label')} className="sm:max-w-xs">
      <NativeSelect value={value} disabled={disabled} onChange={event => onChange(event.target.value as SplitMode)}>
        {SPLITS.map(option => (
          <option key={option} value={option}>{t(INCOME_INVOICE_SPLIT_LABEL_KEYS[option])}</option>
        ))}
      </NativeSelect>
    </Field>
  );
}
