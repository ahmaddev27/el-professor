import { useEffect, useState } from 'react';
import { useTranslation } from '../contexts/LanguageContext';
import { supabase } from '../lib/supabase';
import { loadNotWrittenExports } from '../lib/tripExports';
import { TRIP_EXPORT_NOTICE_KEYS, type NotWrittenCount } from '../utils/tripExports';
import { Alert, LtrFigure } from './ui';

/**
 * The trips exported in Reidey that are not in the company's Fahrtenbuch, by
 * reason. Draws nothing when there are none; a failed read says so, because
 * silence would read as "everything arrived".
 */
export function TripExportNotice({ companyId }: { companyId: string | null | undefined }) {
  const { t } = useTranslation();
  const [counts, setCounts] = useState<NotWrittenCount[] | null>([]);

  useEffect(() => {
    let current = true;
    setCounts([]);
    if (!companyId) return;
    loadNotWrittenExports(supabase, companyId)
      .then(result => { if (current) setCounts(result); })
      .catch(() => { if (current) setCounts(null); });
    return () => { current = false; };
  }, [companyId]);

  if (counts === null) {
    return <Alert tone="caution" className="mb-4">{t('tripExport.notice.loadFailed')}</Alert>;
  }
  if (counts.length === 0) return null;
  return (
    <Alert tone="caution" className="mb-4" title={t('tripExport.notice.title')}>
      <ul className="grid gap-0.5">
        {counts.map(({ outcome, count }) => (
          <li key={outcome}>
            {t(TRIP_EXPORT_NOTICE_KEYS[outcome])}: <LtrFigure>{count}</LtrFigure>
          </li>
        ))}
      </ul>
    </Alert>
  );
}
