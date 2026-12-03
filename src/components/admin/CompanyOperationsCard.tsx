/**
 * "Reidey & Uber" on the company page's Übersicht (panel phase 2, 03.12.2026).
 *
 * What the platform sees of one company's Reidey connection, its morning Uber
 * pull over the last seven completed operating days, and its Uber history
 * rebuild — counts, dates and codes, read through the audited
 * `platform_company_operations` (20261203120000). One call, one `read` row.
 *
 * It asks business.read, like the three lists on the home: owner, support and
 * read_only. A role without it (billing) is never asked for the read and the
 * card is not drawn, so the page carries no `denied` row for merely being
 * opened. A failed read says so; it never draws a dash grid that looks like a
 * company with nothing to report.
 *
 * The pause button sits in the morning-pull fact here, not on the Aktionen
 * tab, because only this card's audited read knows whether the pull is paused,
 * and a second copy of the read on Aktionen would write a second `read` row
 * every time the company page opens.
 *
 * It names no person: the earners the pull could not place are a count here,
 * and the company's own Einstellungen card is where their names are.
 */
import { useCallback, useEffect, useState } from 'react';
import { format } from 'date-fns';
import { RefreshCw } from 'lucide-react';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { fetchCompanyOperations } from '../../lib/platformOperationsClient';
import { uberHistoryStateKey, type CompanyOperations } from '../../lib/platformOperations';
import { platformReadRefusalKey } from '../../lib/platformReadModels';
import { uberPullOutcomeKey } from '../../lib/uberPullOutcomeLabels';
import type { TranslationKey } from '../../i18n';
import { Alert, Badge, Button, formatDate } from '../ui';
import UberPullPauseButton from './UberPullPauseButton';

type Read =
  | { status: 'loading' }
  | { status: 'failed'; key: TranslationKey }
  | { status: 'ok'; value: CompanyOperations };

function timestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '–' : format(date, 'dd.MM.yyyy HH:mm');
}

export default function CompanyOperationsCard({ companyId }: { companyId: string }) {
  const { platformCan } = useSuperAdmin();
  const canRead = platformCan('business.read');
  const { t } = useTranslation();
  const [read, setRead] = useState<Read>({ status: 'loading' });

  const load = useCallback(async () => {
    setRead({ status: 'loading' });
    try {
      const result = await fetchCompanyOperations(companyId);
      setRead(result.ok
        ? { status: 'ok', value: result }
        : { status: 'failed', key: platformReadRefusalKey(result.reason) });
    } catch {
      setRead({ status: 'failed', key: platformReadRefusalKey('failed') });
    }
  }, [companyId]);

  useEffect(() => { if (canRead) void load(); }, [canRead, load]);

  if (!canRead) return null;

  return (
    <section
      data-testid="company-operations"
      aria-labelledby="company-operations-title"
      aria-busy={read.status === 'loading' || undefined}
      className="glass-card space-y-3 rounded-surface p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="company-operations-title" className="text-sm font-semibold uppercase tracking-wide text-fg-subtle">
            {t('admin.ops.card.title')}
          </h3>
          <p className="mt-0.5 text-xs text-fg-muted">{t('admin.ops.card.hint')}</p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => { void load(); }}
          disabled={read.status === 'loading'}
          aria-label={t('common.update')}
          title={t('common.update')}
        >
          <RefreshCw aria-hidden className={read.status === 'loading' ? 'motion-safe:animate-spin' : ''} />
        </Button>
      </div>

      {read.status === 'failed' && (
        <Alert tone="caution" title={t('admin.read.failedTitle')}>{t(read.key)}</Alert>
      )}
      {read.status === 'ok' && <OperationsFacts value={read.value} companyId={companyId} onChanged={() => { void load(); }} />}
    </section>
  );
}

// ── Presentation ──

function OperationsFacts({ value, companyId, onChanged }: { value: CompanyOperations; companyId: string; onChanged: () => void }) {
  const { t } = useTranslation();
  const { connection, uberPull, history } = value;
  const outcomeKey = connection ? uberPullOutcomeKey(connection.last_pull_outcome) : null;
  const historyStateKey = history ? uberHistoryStateKey(history.state) : null;
  const figure = (n: number | null) => (n === null ? '–' : n);

  return (
    <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
      <Fact label={t('admin.ops.card.connection')}>
        {connection === null
          ? <span className="text-fg-muted">{t('admin.ops.card.notOperational')}</span>
          : connection.connected
            ? <Badge tone="positive">{connection.connected_since
              ? t('admin.ops.card.connectedSince', { date: timestamp(connection.connected_since) })
              : t('admin.ops.card.connected')}</Badge>
            : <Badge tone="neutral">{t('admin.ops.card.notConnected')}</Badge>}
      </Fact>

      <Fact label={t('admin.ops.card.lastPull')}>
        {connection?.last_pull_at ? (
          <span className="inline-flex flex-wrap items-center gap-2">
            <span className="tabular-nums">{timestamp(connection.last_pull_at)}</span>
            <span className="text-fg-muted">
              {connection.last_pull_outcome === null
                ? t('settings.uberPull.outcome.open')
                : outcomeKey ? t(outcomeKey) : connection.last_pull_outcome}
            </span>
          </span>
        ) : <span className="text-fg-muted">{t('admin.ops.card.noPull')}</span>}
      </Fact>

      <Fact label={t('admin.ops.card.morningPull')}>
        {uberPull === null
          ? <span className="text-fg-muted">{t('admin.ops.card.noCredential')}</span>
          : (
            <span className="inline-flex flex-wrap items-center gap-2">
              {uberPull.paused
                ? <Badge tone="caution">{t('admin.ops.card.paused')}</Badge>
                : <Badge tone="positive">{t('admin.ops.card.running')}</Badge>}
              <UberPullPauseButton companyId={companyId} paused={uberPull.paused} onChanged={onChanged} />
            </span>
          )}
      </Fact>

      {uberPull !== null && (
        <>
          <Fact label={t('admin.ops.card.lastSuccess')}>
            <span className="tabular-nums">{uberPull.last_success_day ? formatDate(uberPull.last_success_day) : '–'}</span>
          </Fact>
          <Fact label={t('admin.ops.card.days', { days: value.days })}>
            <span className="tabular-nums">
              {t('admin.ops.pullDays', { failed: figure(uberPull.days_failed), gap: figure(uberPull.days_with_gap) })}
            </span>
          </Fact>
          <Fact label={t('admin.ops.card.drivers')}>
            <span className="tabular-nums">
              {t('admin.ops.openLinks', { unlinked: figure(uberPull.unlinked_count), pending: figure(uberPull.pending_links) })}
            </span>
          </Fact>
        </>
      )}

      <Fact label={t('admin.ops.card.history')}>
        {history === null
          ? <span className="text-fg-muted">{t('admin.ops.card.historyNone')}</span>
          : (
            <span className="inline-flex flex-col gap-0.5">
              <span>
                <Badge tone={history.state === 'wait_approval' ? 'caution' : 'info'}>
                  {historyStateKey ? t(historyStateKey) : history.state}
                </Badge>
              </span>
              <span className="tabular-nums text-xs text-fg-muted">
                {t('admin.ops.card.historyValue', {
                  applied: figure(history.weeks_applied),
                  total: figure(history.weeks_total),
                  incomplete: figure(history.days_incomplete),
                  copies: figure(history.hand_copy_groups),
                })}
              </span>
            </span>
          )}
      </Fact>
    </dl>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wide text-fg-subtle">{label}</dt>
      <dd className="mt-0.5 break-words text-fg">{children}</dd>
    </div>
  );
}
