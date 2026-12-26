import type { ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import { latestPreset, stepPreset, type PeriodKind } from '../../utils/periodExport/periods';
import type { DateRange } from '../../utils/periodExport/types';
import type { TranslationKey } from '../../i18n';
import { Button, Field, Input, LtrFigure, Tabs, TabsList, TabsTrigger, formatDate } from '../ui';

/** What the picker chooses; a dialog adds its own fields (the income export's split). */
export interface PeriodChoice {
  kind: PeriodKind;
  range: DateRange;
}

interface PeriodPickerProps<P extends PeriodChoice> {
  period: P;
  /** The newest day a preset may end on: a preset is the newest whole week or month up to it. */
  latest: string;
  /** Stepping forward stops at the week or month holding this day (default: `latest`). */
  stepLimit?: string;
  disabled: boolean;
  onChange: (next: P) => void;
  /** A field of the dialog's own, drawn under the period. */
  extra?: ReactNode;
}

const KINDS: { kind: PeriodKind; label: TranslationKey }[] = [
  { kind: 'week', label: 'inc.invoice.preset.week' },
  { kind: 'month', label: 'inc.invoice.preset.month' },
  { kind: 'custom', label: 'inc.invoice.preset.custom' },
];

export default function PeriodPicker<P extends PeriodChoice>(
  { period, latest, stepLimit = latest, disabled, onChange, extra }: PeriodPickerProps<P>,
) {
  const { t } = useTranslation();
  const { kind, range } = period;
  const canStepForward = stepPreset(kind === 'custom' ? 'week' : kind, range, 1).start <= stepLimit;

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
          <Button variant="secondary" size="sm" disabled={disabled || !canStepForward} aria-label={t('inc.invoice.preset.next')} onClick={() => step(1)}>
            <ChevronRight aria-hidden className="rtl:-scale-x-100" />
          </Button>
        </div>
      )}
      {extra}
    </div>
  );
}
