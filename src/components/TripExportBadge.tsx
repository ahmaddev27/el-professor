import { Badge } from './ui';
import { useTranslation } from '../contexts/LanguageContext';
import { TRIP_EXPORT_BADGE_KEYS, type TripExportState } from '../utils/tripExports';

/** Marks a trip that came from a Reidey export, and one Reidey has since withdrawn. */
export function TripExportBadge({ state }: { state: TripExportState }) {
  const { t } = useTranslation();
  return (
    <Badge tone={state === 'withdrawn' ? 'caution' : 'neutral'} className="whitespace-normal">
      {t(TRIP_EXPORT_BADGE_KEYS[state])}
    </Badge>
  );
}
