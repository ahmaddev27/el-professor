import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, RefreshCw, ScrollText } from 'lucide-react';
import { fetchAuditPage } from '../../lib/platformAuditClient';
import { auditRefusalKey, appendAuditRows, type AuditCursor, type AuditRow } from '../../lib/platformAuditLog';
import { platformReadRefusalKey } from '../../lib/platformReadModels';
import { ADMIN_BASE } from '../../lib/adminGate';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { AuditLogRow, AUDIT_THEAD_CELL } from '../../pages/PlatformAuditPage';
import { Alert, Button, EmptyState } from '../ui';

/*
  The company page's Protokoll tab (panel r1, 02.12.2026): platform_audit_list
  with the company as its filter, nothing more. Every call writes one audited
  `read` row, so the tab reads once when it is opened and again only when asked
  for the next page, never on a timer. A role without audit.read gets its own
  rows only, which the database decides and the answer's `scope` reports; the
  tab says so, because a short list would otherwise read as the company's whole
  history.
*/

const PAGE_SIZE = 25;

type Answer =
  | { status: 'loading' }
  | { status: 'failed'; key: TranslationKey }
  | { status: 'ok'; rows: AuditRow[]; scope: string; next: AuditCursor | null };

export default function CompanyAuditTab({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const [answer, setAnswer] = useState<Answer>({ status: 'loading' });
  const [loadingMore, setLoadingMore] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);

  const read = useCallback(async (cursor: AuditCursor | null, before: AuditRow[]) => {
    try {
      const page = await fetchAuditPage({ companyId, cursor, limit: PAGE_SIZE });
      if (!page.ok) {
        setAnswer({ status: 'failed', key: auditRefusalKey(page.reason) });
        return;
      }
      setAnswer({ status: 'ok', rows: appendAuditRows(before, page.items), scope: page.scope, next: page.nextCursor });
    } catch {
      setAnswer({ status: 'failed', key: platformReadRefusalKey('failed') });
    }
  }, [companyId]);

  useEffect(() => { void read(null, []); }, [read]);

  if (answer.status === 'loading') {
    return (
      <div className="flex items-center justify-center py-10">
        <RefreshCw aria-hidden size={18} className="text-fg-subtle motion-safe:animate-spin" />
      </div>
    );
  }
  if (answer.status === 'failed') {
    return <Alert tone="caution" title={t('admin.company.audit.failed')}>{t(answer.key)}</Alert>;
  }

  return (
    <div className="space-y-3">
      {answer.scope !== 'all' && (
        <Alert tone="neutral">{t('admin.company.audit.ownOnly')}</Alert>
      )}
      {answer.rows.length === 0 ? (
        <div className="glass-card rounded-surface">
          <EmptyState icon={ScrollText} size="sm" title={t('admin.company.audit.empty')} />
        </div>
      ) : (
        <div className="glass-card relative overflow-x-auto rounded-surface">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line bg-wash">
                {([
                  'admin.audit.col.time', 'admin.audit.col.actor', 'admin.audit.col.action',
                  'admin.audit.col.outcome', 'admin.audit.col.target', 'admin.audit.col.company',
                ] as const).map(key => (
                  <th key={key} className={AUDIT_THEAD_CELL}>{t(key)}</th>
                ))}
                <th className={AUDIT_THEAD_CELL}><span className="sr-only">{t('admin.audit.details')}</span></th>
              </tr>
            </thead>
            <tbody>
              {answer.rows.map(row => (
                <AuditLogRow
                  key={row.id}
                  row={row}
                  expanded={expanded === row.id}
                  onToggle={() => setExpanded(current => (current === row.id ? null : row.id))}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {answer.next ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={loadingMore}
            onClick={async () => {
              setLoadingMore(true);
              await read(answer.next, answer.rows);
              setLoadingMore(false);
            }}
          >
            {loadingMore && <RefreshCw aria-hidden className="motion-safe:animate-spin" />}
            {t('admin.company.audit.more')}
          </Button>
        ) : (
          <span />
        )}
        <Link
          to={`${ADMIN_BASE}/protokoll`}
          className="inline-flex items-center gap-1 text-xs font-semibold text-brand-text hover:underline [@media(pointer:coarse)]:min-h-10"
        >
          {t('admin.company.audit.openLog')}
          <ChevronRight aria-hidden size={13} className="rtl:-scale-x-100" />
        </Link>
      </div>
    </div>
  );
}
