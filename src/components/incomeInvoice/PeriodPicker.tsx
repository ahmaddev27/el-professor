import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import { latestPreset, stepPreset, type PeriodKind } from '../../utils/incomeInvoice/periods';
import { INCOME_INVOICE_SPLIT_LABEL_KEYS } from '../../utils/incomeInvoiceLabelKeys';
import type { DateRange, SplitMode } from '../../utils/incomeInvoice/types';
import type { TranslationKey } from '../../i18n';
import { Button, Field, Input, LtrFigure, NativeSelect, Tabs, TabsList, TabsTrigger, formatDate } from '../ui';

export interface Period {
  kind: PeriodKind;
  range: DateRange;
  split: SplitMode;
}

interface PeriodPickerProps {
  period: Period;
  latest: string;
  disabled: boolean;
  onChange: (next: Period) => void;
}

const KINDS: { kind: PeriodKind; label: TranslationKey }[] = [
  { kind: 'week', label: 'inc.invoice.preset.week' },
  { kind: 'month', label: 'inc.invoice.preset.month' },
  { kind: 'custom', label: 'inc.invoice.preset.custom' },
];

const SPLITS: SplitMode[] = ['weekly', 'single'];

export default function PeriodPicker({ period, latest, disabled, onChange }: PeriodPickerProps) {
  const { t } = useTranslation();
  const { kind, range, split } = period;

  const chooseKind = (next: PeriodKind) =>
    onChange({ ...period, kind: next, range: next === 'custom' ? range : latestPreset(next, latest) });

  const step = (direction: -1 | 1) => {
    if (kind !== 'custom') onChange({ ...period, range: stepPreset(kind, range, direction) });
  };

  const setEnd = (side: keyof DateRange, value: string) =>
    onChange({ ...period, range: { ...range, [side]: value } });

  return (
    <div className="grid grid-cols-1 gap-3">
      <Tabs value={kind} onValueChange={value => chooseKind(value as PeriodKind)}>
        <TabsList variant="segmented">
          {KINDS.map(option => (
            <TabsTrigger key={option.kind} value={option.kind} disabled={disabled}>{t(option.label)}</TabsTrigger>
          ))}
        </TabsList>
      </Tabs>
      {kind === 'custom' ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(['start', 'end'] as const).map(side => (
            <Field key={side} label={t(side === 'start' ? 'inc.invoice.field.from' : 'inc.invoice.field.to')}>
              <Input type="date" value={range[side]} disabled={disabled} onChange={event => setEnd(side, event.target.value)} />
            </Field>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" disabled={disabled} aria-label={t('inc.invoice.preset.previous')} onClick={() => step(-1)}>
            <ChevronLeft aria-hidden className="rtl:-scale-x-100" />
          </Button>
          <LtrFigure className="text-[13.5px] font-[550] tabular-nums text-fg">
            {formatDate(range.start)} – {formatDate(range.end)}
          </LtrFigure>
          <Button variant="secondary" size="sm" disabled={disabled} aria-label={t('inc.invoice.preset.next')} onClick={() => step(1)}>
            <ChevronRight aria-hidden className="rtl:-scale-x-100" />
          </Button>
        </div>
      )}
      <Field label={t('inc.invoice.split.label')} className="sm:max-w-xs">
        <NativeSelect value={split} disabled={disabled} onChange={event => onChange({ ...period, split: event.target.value as SplitMode })}>
          {SPLITS.map(value => (
            <option key={value} value={value}>{t(INCOME_INVOICE_SPLIT_LABEL_KEYS[value])}</option>
          ))}
        </NativeSelect>
      </Field>
    </div>
  );
}
