import { useEffect, useState } from 'react';
import { Button, Field, Input } from '../ui';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import type { CalendarForm, CalendarFormField } from '../../utils/simulatedRides/calendarForm';

/**
 * The calendar-month settings: the cancellation fee, and under "advanced" the zone, the
 * operating-day start, the shifts per vehicle and the safety margin on every
 * empty drive. Presentation only; `calendarForm.ts` reads what is typed here.
 */
const checkboxClass = 'mt-1 size-4 shrink-0 cursor-pointer accent-brand disabled:cursor-not-allowed';

const FIELD_ERROR_KEYS: Partial<Record<CalendarFormField, TranslationKey>> = {
  timeZone: 'simrides.cal.error.timeZone',
  operatingDayStartHour: 'simrides.cal.error.dayStart',
  shiftsPerVehicleDay: 'simrides.cal.error.shifts',
  cancellationFee: 'simrides.cal.error.fee',
  marginSeconds: 'simrides.cal.error.marginSeconds',
  marginPercent: 'simrides.cal.error.marginPercent',
};

interface Props {
  form: CalendarForm;
  onChange: (patch: Partial<CalendarForm>) => void;
  disabled: boolean;
  errorField: CalendarFormField | null;
  drivers: readonly { id: string; name: string }[];
}

function Check({ checked, onChange, disabled, label, hint }: {
  checked: boolean; onChange: (value: boolean) => void; disabled: boolean; label: string; hint?: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-3 text-sm text-fg">
      <input type="checkbox" className={checkboxClass} checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span>
        {label}
        {hint ? <span className="block text-xs text-fg-subtle">{hint}</span> : null}
      </span>
    </label>
  );
}

export function CalendarSettings({ form, onChange, disabled, errorField, drivers }: Props) {
  const { t } = useTranslation();
  const [drafts, setDrafts] = useState<Record<string, string>>(form.monthlyHoursByDriver);
  useEffect(() => setDrafts(current => ({ ...current, ...form.monthlyHoursByDriver })), [form.monthlyHoursByDriver]);
  const error = (field: CalendarFormField) => {
    const key = FIELD_ERROR_KEYS[field];
    return errorField === field && key ? t(key) : undefined;
  };
  return (
    <div className="grid grid-cols-1 gap-4">
      <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0" disabled={disabled}>
        <legend className="mb-1 text-[13px] font-medium text-fg-muted">Stunden je Fahrer</legend>
        <p className="text-xs text-fg-subtle">Optional: Diese Monatsstunden ersetzen für den ausgewählten Fahrer die Gehalts-Spanne. Der Stundenlohn bleibt der vorhandene Stundenlohn des Fahrers.</p>
        <div className="grid grid-cols-1 gap-2">
          {drivers.map(driver => (
            <div key={driver.id} className="flex flex-wrap items-end gap-2 rounded border border-line p-2">
              <div className="min-w-[12rem] flex-1"><Field label={driver.name}><Input inputMode="decimal" placeholder="z. B. 160" value={drafts[driver.id] ?? ''} onChange={e => setDrafts(current => ({ ...current, [driver.id]: e.target.value }))} /></Field></div>
              <Button type="button" variant="secondary" disabled={disabled} onClick={() => onChange({ monthlyHoursByDriver: { ...form.monthlyHoursByDriver, [driver.id]: drafts[driver.id] ?? '' } })}>Speichern</Button>
            </div>
          ))}
        </div>
      </fieldset>
      <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0" disabled={disabled}>
        <legend className="mb-1 text-[13px] font-medium text-fg-muted">{t('simrides.cal.cancellation.title')}</legend>
        <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
          <Check checked={form.cancellationFeeEnabled} disabled={disabled} label={t('simrides.cal.cancellation.enabled')}
            hint={t('simrides.cal.cancellation.hint')}
            onChange={cancellationFeeEnabled => onChange({ cancellationFeeEnabled })} />
          <div className="min-w-0 max-w-xs">
            <Field label={t('simrides.cal.cancellation.fee')} hint={t('simrides.cal.cancellation.feeHint')} error={error('cancellationFee')}>
              <Input inputMode="decimal" value={form.cancellationFee} onChange={e => onChange({ cancellationFee: e.target.value })}
                disabled={disabled || !form.cancellationFeeEnabled} />
            </Field>
          </div>
        </div>
      </fieldset>
      <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0" disabled={disabled}>
        <legend className="mb-1 text-[13px] font-medium text-fg-muted">Optionale Monatsstunden</legend>
        <p className="text-xs text-fg-subtle">Die Eingaben sind Zuschlagsstunden. Der Zuschlag wird nach dem bestehenden Lohnart-Satz vom Gehaltsziel abgezogen; Nacht-, Sonntag- und Feiertagsstunden werden nicht als rohe Stunden addiert.</p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <Field label="Nacht 23–00 und 04–06 (Std.)"><Input inputMode="decimal" placeholder="optional" value={form.night23To00And04To06Hours} onChange={e => onChange({ night23To00And04To06Hours: e.target.value })} /></Field>
          <Field label="Nacht 00–04 (Std.)"><Input inputMode="decimal" placeholder="optional" value={form.night00To04Hours} onChange={e => onChange({ night00To04Hours: e.target.value })} /></Field>
          <Field label="Sonntag (Std.)"><Input inputMode="decimal" placeholder="optional" value={form.sundayHours} onChange={e => onChange({ sundayHours: e.target.value })} /></Field>
          <Field label="Feiertag (Std.)"><Input inputMode="decimal" placeholder="optional" value={form.holidayHours} onChange={e => onChange({ holidayHours: e.target.value })} /></Field>
        </div>
      </fieldset>
    </div>
  );
}
