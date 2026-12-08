import { DownloadCloud } from 'lucide-react';
import { Badge } from './ui';
import { useTranslation } from '../contexts/LanguageContext';

/** Marks a Fahrtenbuch import the Uber trips pull wrote, not an upload. */
export function UberPullBadge() {
  const { t } = useTranslation();
  return (
    <Badge tone="brand" title={t('imp.pull.badge.title')}>
      <DownloadCloud aria-hidden />
      {t('imp.pull.badge')}
    </Badge>
  );
}
