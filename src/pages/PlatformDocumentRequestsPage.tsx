import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, HelpCircle, Loader2, RefreshCw, ShieldAlert,
} from 'lucide-react';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { ADMIN_BASE } from '../lib/adminGate';
import {
  DOCUMENT_STATUS_KEYS, NOTIFY_OUTCOME_KEYS, documentMonth,
  type DocumentRequestRow, type DocumentRequestStatus, type FahrtenbuchState,
} from '../lib/platformDocumentRequests';
import { fetchDocumentRequests } from '../lib/platformDocumentRequestsClient';
import {
  DIRECTORY_PAGE_SIZE, directoryHasNextPage, directoryReachablePageCount, platformReadRefusalKey,
} from '../lib/platformReadModels';
import { EMPTY_CELL, deCount, deDateTimeMinute } from '../lib/platformFormat';
import { MONTH_NAME_KEYS } from '../utils/shiftRecommendationScreens';
import FahrtenbuchStatusCell from '../components/admin/FahrtenbuchStatusCell';
import { Alert, Badge, Button, EmptyState, PageHeader } from '../components/ui';

/**
 * Dokumentanfragen: what the customers asked to have mailed, and what became of
 * it. Reads through the audited `platform_monthly_document_requests_list` only
 * (business.read); every page is one `read` row, so it loads on opening, on a
 * page turn and on the refresh button, never on a timer. A read that failed
 * says so and draws no list. The one write is the Fahrtenbuch column
 * (`FahrtenbuchStatusCell`): a note that it went out by hand.
 */

type Read =
  | { status: 'loading' }
  | { status: 'failed'; key: TranslationKey }
  | { status: 'ok'; items: DocumentRequestRow[]; total: number };

async function readRequests(pageIndex: number): Promise<Read> {
  try {
    const page = await fetchDocumentRequests(pageIndex);
    return page.ok
      ? { status: 'ok', items: page.items, total: page.total }
      : { status: 'failed', key: platformReadRefusalKey(page.reason) };
  } catch {
    return { status: 'failed', key: platformReadRefusalKey('failed') };
  }
}

function useDocumentRequests(enabled: boolean) {
  const [pageIndex, setPageIndex] = useState(0);
  const [read, setRead] = useState<Read>({ status: 'loading' });
  const load = useCallback(async () => {
    setRead({ status: 'loading' });
    setRead(await readRequests(pageIndex));
  }, [pageIndex]);
  useEffect(() => { if (enabled) void load(); }, [enabled, load]);
  const applyFahrtenbuch = useCallback((id: string, state: FahrtenbuchState) => {
    setRead(current => (current.status === 'ok'
      ? { ...current, items: current.items.map(item => (item.id === id ? { ...item, ...state } : item)) }
      : current));
  }, []);
  return { read, load, pageIndex, setPageIndex, applyFahrtenbuch };
}

const PlatformDocumentRequestsPage: React.FC = () => {
  const { platformCan } = useSuperAdmin();
  const { t } = useTranslation();
  const canRead = platformCan('business.read');
  const { read, load, pageIndex, setPageIndex, applyFahrtenbuch } = useDocumentRequests(canRead);

  if (!canRead) {
    return (
      <div className="glass-card rounded-surface">
        <EmptyState icon={ShieldAlert} title={t('admin.read.denied')} className="py-16" />
      </div>
    );
  }

  return (
    <div className="space-y-6 font-ui">
      <PageHeader
        title={t('admin.docRequests.title')}
        description={t('admin.docRequests.subtitle')}
        className="pb-0"
        actions={(
          <Button variant="secondary" disabled={read.status === 'loading'} onClick={() => void load()}>
            <RefreshCw aria-hidden size={14} className={read.status === 'loading' ? 'motion-safe:animate-spin' : ''} />
            {t('admin.common.refresh')}
          </Button>
        )}
      />
      <RequestList read={read} onFahrtenbuch={applyFahrtenbuch} />
      {read.status === 'ok' && read.total > 0 && (
        <Pager pageIndex={pageIndex} total={read.total} onPage={setPageIndex} />
      )}
    </div>
  );
};

type OnFahrtenbuch = (id: string, state: FahrtenbuchState) => void;

const RequestList: React.FC<{ read: Read; onFahrtenbuch: OnFahrtenbuch }> = ({ read, onFahrtenbuch }) => {
  const { t } = useTranslation();
  if (read.status === 'loading') {
    return (
      <div className="flex items-center justify-center py-20">
        <RefreshCw aria-hidden size={24} className="text-fg-subtle motion-safe:animate-spin" />
      </div>
    );
  }
  if (read.status === 'failed') {
    return <Alert tone="caution" title={t('admin.read.failedTitle')}>{t(read.key)}</Alert>;
  }
  if (read.items.length === 0) {
    return (
      <div className="glass-card rounded-surface">
        <EmptyState title={t('admin.docRequests.empty')} className="py-14" />
      </div>
    );
  }
  return <RequestTable rows={read.items} onFahrtenbuch={onFahrtenbuch} />;
};

const COLUMNS: readonly TranslationKey[] = [
  'admin.dir.col.company', 'common.month', 'admin.docRequests.col.recipient',
  'admin.docRequests.col.requestedAt', 'admin.dir.col.status',
  'admin.docRequests.col.sentAt', 'admin.docRequests.col.notify',
  'admin.docRequests.col.fahrtenbuch',
];

const RequestTable: React.FC<{ rows: DocumentRequestRow[]; onFahrtenbuch: OnFahrtenbuch }> = ({ rows, onFahrtenbuch }) => {
  const { t } = useTranslation();
  return (
    <div className="glass-card relative overflow-x-auto rounded-surface">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-line bg-wash">
            {COLUMNS.map(key => (
              <th key={key} className="whitespace-nowrap px-5 py-3.5 text-start text-[11px] font-semibold uppercase tracking-[0.06em] text-fg-subtle">
                {t(key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(row => <RequestRow key={row.id} row={row} onFahrtenbuch={onFahrtenbuch} />)}
        </tbody>
      </table>
    </div>
  );
};

const DATE_CELL = 'whitespace-nowrap px-5 py-4 text-xs tabular-nums text-fg-subtle';

const RequestRow: React.FC<{ row: DocumentRequestRow; onFahrtenbuch: OnFahrtenbuch }> = ({ row, onFahrtenbuch }) => {
  const { t } = useTranslation();
  const month = documentMonth(row.month);
  return (
    <tr className="border-b border-line last:border-b-0">
      <td className="px-5 py-4">
        <Link to={`${ADMIN_BASE}/companies/${row.company_id}`} className="font-medium text-fg hover:underline">
          {row.company_name || EMPTY_CELL}
        </Link>
      </td>
      <td className="whitespace-nowrap px-5 py-4 text-fg-muted">
        {month ? `${t(MONTH_NAME_KEYS[month.index])} ${month.year}` : EMPTY_CELL}
      </td>
      <td className="px-5 py-4 text-fg-muted"><span dir="ltr">{row.recipient_email || EMPTY_CELL}</span></td>
      <td className={DATE_CELL}>{deDateTimeMinute(row.requested_at)}</td>
      <td className="whitespace-nowrap px-5 py-4"><StatusBadge status={row.status} /></td>
      <td className={DATE_CELL}>{deDateTimeMinute(row.sent_at)}</td>
      <td className="px-5 py-4 text-xs text-fg-muted">
        {t(row.notify_outcome ? NOTIFY_OUTCOME_KEYS[row.notify_outcome] : 'admin.docRequests.notify.none')}
      </td>
      <td className="px-5 py-3">
        <FahrtenbuchStatusCell row={row} onChanged={state => onFahrtenbuch(row.id, state)} />
      </td>
    </tr>
  );
};

const STATUS_LOOK = {
  sending: { tone: 'info', icon: Loader2 },
  sent: { tone: 'positive', icon: CheckCircle2 },
  failed: { tone: 'critical', icon: AlertTriangle },
  unknown: { tone: 'caution', icon: HelpCircle },
} as const;

const StatusBadge: React.FC<{ status: DocumentRequestStatus }> = ({ status }) => {
  const { t } = useTranslation();
  const { tone, icon: Icon } = STATUS_LOOK[status];
  return (
    <Badge tone={tone}>
      <Icon aria-hidden />
      {t(DOCUMENT_STATUS_KEYS[status])}
    </Badge>
  );
};

const Pager: React.FC<{ pageIndex: number; total: number; onPage: (index: number) => void }> = (
  { pageIndex, total, onPage },
) => {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs tabular-nums text-fg-subtle">
        {t('admin.common.totalRows', { total: deCount(total), size: deCount(DIRECTORY_PAGE_SIZE) })}
      </p>
      <div className="flex items-center gap-2">
        <Button variant="secondary" disabled={pageIndex === 0} onClick={() => onPage(pageIndex - 1)}>
          <ChevronLeft aria-hidden size={14} className="rtl:-scale-x-100" />{t('admin.common.prev')}
        </Button>
        <span className="whitespace-nowrap text-xs tabular-nums text-fg-muted">
          {t('admin.common.pageOf', { page: deCount(pageIndex + 1), pages: deCount(directoryReachablePageCount(total)) })}
        </span>
        <Button variant="secondary" disabled={!directoryHasNextPage(pageIndex, total)} onClick={() => onPage(pageIndex + 1)}>
          {t('admin.common.next')}<ChevronRight aria-hidden size={14} className="rtl:-scale-x-100" />
        </Button>
      </div>
    </div>
  );
};

export default PlatformDocumentRequestsPage;
