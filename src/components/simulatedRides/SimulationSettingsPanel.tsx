import { Alert } from '../ui';
import { useTranslation } from '../../contexts/LanguageContext';
import type { CompanySimulationSettings } from '../../lib/simulationSettingsClient';
import type { ShareSetting } from '../../utils/simulatedRides/monthlyRate';

/**
 * The simulator's company settings are automatic since 12.12.2026 (owner): the
 * company share is always a random 30-33 % of the month's real Uber revenue, and
 * the generated fares are calibrated so their total equals that revenue. There is
 * nothing to configure here any more, so the panel only states the two rules.
 *
 * The props are kept so the page's call site stays unchanged while the stored
 * `company_simulation_settings` row and its client remain in place; the generator
 * ignores the stored share / study-mode / return-to-base values (see
 * `calendarRun.ts`, which forces a random month-scope share and auto-calibration).
 */
export interface SimulationSettingsPanelProps {
  /** Null while the first read is out. */
  settings: CompanySimulationSettings | null;
  loadFailed: boolean;
  canEdit: boolean;
  saving: boolean;
  /** A fresh seed to offer for a random draw. */
  suggestedSeed: number;
  onSave: (values: { shareSetting: ShareSetting | null; returnToBase: boolean; studyMode: { enabled: boolean; targetUmsatzCents: number | null } }) => void;
}

export function SimulationSettingsPanel({}: SimulationSettingsPanelProps) {
  const { t } = useTranslation();
  return (
    <section aria-labelledby="simsettings-heading" className="grid min-w-0 grid-cols-1 gap-3 font-ui">
      <div className="grid grid-cols-1 gap-1">
        <h3 id="simsettings-heading" className="text-base font-semibold text-fg">{t('simrides.settings.title')}</h3>
      </div>
      <Alert tone="neutral">{t('simrides.settings.autoInfo')}</Alert>
    </section>
  );
}
