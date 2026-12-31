import { shownStatus, type RequestStatus } from '../../../supabase/functions/_shared/monthly-documents-core';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import type { MonthlyDocumentRequestRow } from '../../lib/monthlyDocumentsClient';
import { Badge } from '../ui';

const STATUS: Record<RequestStatus, { key: TranslationKey; tone: 'positive' | 'critical' | 'caution' | 'neutral' }> = {
  sending: { key: 'mdoc.status.sending', tone: 'neutral' },
  sent: { key: 'mdoc.status.sent', tone: 'positive' },
  failed: { key: 'mdoc.status.failed', tone: 'critical' },
  unknown: { key: 'mdoc.status.unknown', tone: 'caution' },
};

const requestedAt = (iso: string): string => new Date(iso).toLocaleString('de-DE', {
  timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
});

interface RequestHistoryProps {
  /** `undefined` while reading, null when the read failed. */
  rows: MonthlyDocumentRequestRow[] | null | undefined;
  monthLabel: (month: string) => string;
}

/** The company's last requests, so "did it go out?" is answered where it was asked. */
export default function RequestHistory({ rows, monthLabel }: RequestHistoryProps) {
  const { t } = useTranslation();
  if (rows === undefined) return null;
  if (rows === null) return <p className="text-fg-muted">{t('mdoc.history.failed')}</p>;
  if (rows.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-2">
      <p className="font-medium text-fg">{t('mdoc.history.title')}</p>
      <ul className="grid grid-cols-1 gap-1.5">
        {rows.map(row => {
          const status = STATUS[shownStatus(row.status, row.created_at, Date.now())];
          return (
            <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line px-3 py-2">
              <span className="grid min-w-0 gap-0.5">
                <span className="text-fg">{monthLabel(row.month.slice(0, 7))}</span>
                <span className="break-all text-fg-muted">
                  <bdi dir="ltr">{row.recipient_email}</bdi> · <bdi dir="ltr">{requestedAt(row.created_at)}</bdi>
                </span>
              </span>
              <Badge tone={status.tone}>{t(status.key)}</Badge>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
