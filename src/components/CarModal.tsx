import React, { useState, useEffect } from 'react';
import { Save, RefreshCw } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';
import type { CarWithDrivers } from '../types/car';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import { updateChecked } from '../lib/writeOutcome';
import { setCarDriverAssignments, assignmentFailureKey } from '../lib/carDriverAssignmentsClient';
import { ACTIVE_DRIVER_STATUS } from '../utils/driverStatus';
import {
  Button,
  cn,
  Field,
  Input,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Skeleton,
  Tooltip,
} from './ui';

/** Ties the footer's save button, outside the scrolling body, to the form. */
const FORM_ID = 'car-form';

interface Driver {
  id: string;
  name: string;
}

interface CarModalProps {
  car: CarWithDrivers | null;
  onClose: () => void;
  onSuccess: () => void;
}

function defaultTuevDate(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() + 1);
  return d.toISOString().split('T')[0];
}

export default function CarModal({ car, onClose, onSuccess }: CarModalProps) {
  const [kennzeichen, setKennzeichen] = useState(car?.kennzeichen || '');
  const [tuevGueltigBis, setTuevGueltigBis] = useState(
    car?.tuev_gueltig_bis || defaultTuevDate()
  );
  const [letzteHu, setLetzteHu] = useState(car?.letzte_hu || '');
  const [fahrzeugtyp, setFahrzeugtyp] = useState(car?.fahrzeugtyp || '');
  const [selectedDriverIds, setSelectedDriverIds] = useState<string[]>(
    car?.drivers.map(d => d.id) || []
  );
  const [availableDrivers, setAvailableDrivers] = useState<Driver[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingDrivers, setLoadingDrivers] = useState(true);
  const { user } = useAuth();
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  const { showToast } = useToast();
  const { t } = useTranslation();

  useEffect(() => { loadDrivers(); }, []);

  const loadDrivers = async () => {
    try {
      setLoadingDrivers(true);
      const { data, error } = await supabase
        .from('drivers')
        .select('id, name, status')
        .eq('company_id', companyId)
        // A chooser: who this vehicle is assigned to from now on.
        .eq('status', ACTIVE_DRIVER_STATUS)
        .order('name');
      if (error) throw error;
      setAvailableDrivers(data || []);
    } catch (error: any) {
      showToast('error', t('fleet.driversLoadFailed', { error: error.message }));
    } finally {
      setLoadingDrivers(false);
    }
  };

  const handleDriverToggle = (driverId: string) => {
    setSelectedDriverIds(prev => {
      if (prev.includes(driverId)) return prev.filter(id => id !== driverId);
      if (prev.length >= 2) {
        showToast('error', t('fleet.maxTwoDrivers'));
        return prev;
      }
      return [...prev, driverId];
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kennzeichen.trim()) { showToast('error', t('fleet.kennzeichenRequired')); return; }
    if (!user) { showToast('error', t('fleet.mustBeSignedIn')); return; }

    // Which write is running, so a failure is named for what failed: only the
    // `cars` write can collide with a plate.
    let stage: 'car' | 'drivers' = 'car';
    try {
      setLoading(true);
      const carData = {
        kennzeichen:      kennzeichen.trim().toUpperCase(),
        tuev_gueltig_bis: tuevGueltigBis || null,
        letzte_hu:        letzteHu || null,
        fahrzeugtyp:      fahrzeugtyp.trim() || null,
      };

      if (car) {
        // An UPDATE the policy hides changes nothing and raises nothing, so the
        // result is read (lib/writeOutcome.ts). Stopping here also keeps the
        // driver assignments below from being rewritten for a refused edit.
        const outcome = await updateChecked(supabase, 'cars', carData, q => q.eq('id', car.id));
        if (outcome !== 'done') {
          showToast('error', t(outcome === 'refused' ? 'common.writeRefused' : 'common.writeAlreadyGone'));
          if (outcome === 'gone') onSuccess();
          return;
        }

        // One atomic replace: a failure leaves the car's drivers as they were.
        stage = 'drivers';
        const assigned = await setCarDriverAssignments(car.id, selectedDriverIds);
        if (!assigned.ok) { showToast('error', t(assignmentFailureKey(assigned.reason))); return; }
        showToast('success', t('fleet.carUpdated'));
      } else {
        const { data: newCar, error: carError } = await supabase
          .from('cars').insert({ ...carData, created_by: user.id, company_id: companyId }).select().single();
        if (carError) throw carError;

        if (selectedDriverIds.length > 0 && newCar) {
          stage = 'drivers';
          const assigned = await setCarDriverAssignments(newCar.id, selectedDriverIds);
          if (!assigned.ok) {
            // The car exists now: close and refresh, so a retry is an edit and
            // not a second create that would collide with its own plate.
            showToast('error', t(assignmentFailureKey(assigned.reason)));
            onSuccess();
            return;
          }
        }
        showToast('success', t('fleet.carCreated'));
      }
      onSuccess();
    } catch (error: any) {
      if (stage === 'car' && error.message.includes('duplicate key')) {
        showToast('error', t('fleet.kennzeichenExists'));
      } else if (error.message.includes('maximum 2 drivers')) {
        showToast('error', t('fleet.maxTwoDrivers'));
      } else {
        showToast('error', t('fleet.saveFailed', { error: error.message }));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleRenewTuev = () => {
    const base = tuevGueltigBis ? new Date(tuevGueltigBis) : new Date();
    base.setFullYear(base.getFullYear() + 1);
    setTuevGueltigBis(base.toISOString().split('T')[0]);
  };

  // ── Presentation (phase 5) ────────────────────────────────────────────────
  // Everything above is the form's logic and is unchanged. The one piece of it
  // that sat inside the markup — which driver rows are selected and which are
  // locked because two are already chosen — is kept below word for word.

  return (
    <Sheet
      open
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <SheetContent
        // A click beside the form must not throw away what was typed; the old
        // modal ignored it as well. Escape and the close button still close.
        onInteractOutside={event => event.preventDefault()}
      >
        <SheetHeader>
          <SheetTitle>{car ? t('fleet.editCar') : t('fleet.newCar')}</SheetTitle>
          <SheetDescription>{t('fleet.carFormDescription')}</SheetDescription>
        </SheetHeader>

        <SheetBody>
          <form id={FORM_ID} onSubmit={handleSubmit} className="grid gap-6">
            <Field label={t('werkstatt.plate')} required>
              <Input
                type="text"
                value={kennzeichen}
                onChange={(e) => setKennzeichen(e.target.value.toUpperCase())}
                placeholder={t('fleet.kennzeichenPlaceholder')}
                required
                disabled={loading}
              />
            </Field>

            <Field label={t('cars.fahrzeugtyp')} hint={t('cars.fahrzeugtypHint')}>
              <Input
                type="text"
                value={fahrzeugtyp}
                onChange={(e) => setFahrzeugtyp(e.target.value)}
                placeholder={t('cars.fahrzeugtypPlaceholder')}
                maxLength={80}
                disabled={loading}
              />
            </Field>

            <fieldset className="grid gap-4 rounded-surface border border-line px-4 pb-4 pt-1">
              <legend className="px-1 text-[13px] font-semibold text-fg">{t('fleet.tuevSection')}</legend>
              <Field label={t('fleet.tuevValidUntil')} hint={t('fleet.tuevValidUntilHint')}>
                <div className="flex gap-2">
                  <Input
                    type="date"
                    value={tuevGueltigBis}
                    onChange={(e) => setTuevGueltigBis(e.target.value)}
                    disabled={loading}
                  />
                  <Tooltip content={t('fleet.renewTuevTooltip')}>
                    <Button variant="secondary" onClick={handleRenewTuev} disabled={loading}>
                      <RefreshCw aria-hidden />
                      {t('fleet.plusOneYear')}
                    </Button>
                  </Tooltip>
                </div>
              </Field>
              <Field label={t('fleet.lastHu')} hint={t('fleet.lastHuHint')}>
                <Input
                  type="date"
                  value={letzteHu}
                  onChange={(e) => setLetzteHu(e.target.value)}
                  disabled={loading}
                />
              </Field>
            </fieldset>

            <fieldset className="grid gap-2">
              <legend className="mb-2 text-[13px] font-medium text-fg-muted">{t('fleet.assignDrivers')}</legend>
              {loadingDrivers ? (
                <div className="grid gap-2">
                  <Skeleton className="h-11" />
                  <Skeleton className="h-11" />
                  <Skeleton className="h-11" />
                  <span className="sr-only">{t('common.loading')}</span>
                </div>
              ) : availableDrivers.length === 0 ? (
                <p className="text-sm text-fg-subtle">{t('fleet.noDriversAvailable')}</p>
              ) : (
                <div className="max-h-64 divide-y divide-line overflow-y-auto rounded-surface border border-line">
                  {availableDrivers.map((driver) => {
                    const isSelected = selectedDriverIds.includes(driver.id);
                    const isDisabled = loading || (!isSelected && selectedDriverIds.length >= 2);
                    return (
                      // The whole row is the label, so the touch target is the row.
                      <label
                        key={driver.id}
                        className={cn(
                          'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-2 text-sm text-fg transition-colors hover:bg-sunken',
                          isSelected && 'bg-brand-soft hover:bg-brand-soft',
                          isDisabled && !isSelected && 'cursor-not-allowed opacity-50 hover:bg-transparent',
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => { if (!isDisabled) handleDriverToggle(driver.id); }}
                          disabled={isDisabled}
                          className="size-4 shrink-0 cursor-pointer accent-brand disabled:cursor-not-allowed"
                        />
                        <span>{driver.name}</span>
                      </label>
                    );
                  })}
                </div>
              )}
              <p className="text-xs text-fg-subtle" aria-live="polite">
                {t('fleet.driversSelected', { count: selectedDriverIds.length })}
              </p>
            </fieldset>
          </form>
        </SheetBody>

        <SheetFooter>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            {t('common.cancel')}
          </Button>
          <Button type="submit" form={FORM_ID} loading={loading}>
            {loading ? null : <Save aria-hidden />}
            {loading ? t('common.saving') : t('common.save')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
