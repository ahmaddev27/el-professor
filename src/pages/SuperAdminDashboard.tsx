import React, { useEffect, useState, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { fetchInvoices, fetchSubscriptions } from '../lib/platformBillingClient';
import type { PlatformInvoiceRow, PlatformInvoiceSummary } from '../lib/platformBilling';
import { platformReadRefusalKey, type PlatformReadPage, type PlatformReadRefusal } from '../lib/platformReadModels';
import { fetchPartnerConnections, fetchUberHistory, fetchUberPullStatus } from '../lib/platformOperationsClient';
import type { PartnerConnectionPage, UberHistoryRow, UberPullStatusRow } from '../lib/platformOperations';
import {
  awaitingApproval, overdueInvoices, subscriptionEndingSoon, withoutLiveSubscription,
  historyAwaitingApproval, notConnected, pageHoldsEverySelected, pullRowHasProblem, uberPullWithGaps, unlinkedDrivers,
  ENDING_WITHIN_DAYS, QUEUE_PREVIEW_ROWS,
} from '../lib/platformHome';
import { fetchDocumentRequests } from '../lib/platformDocumentRequestsClient';
import {
  DOCUMENT_STATUS_KEYS, documentMonth, unresolvedRequests, type DocumentRequestRow,
} from '../lib/platformDocumentRequests';
import { MONTH_NAME_KEYS } from '../utils/shiftRecommendationScreens';
import {
  Building2, Users, Car, Truck, CheckCircle, AlertCircle, AlertTriangle, ChevronRight,
  ClipboardCheck, CalendarClock, CircleSlash, Receipt, RefreshCw, Activity,
  CloudOff, History, Plug, Unlink, FileText,
} from 'lucide-react';
import { format } from 'date-fns';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { ADMIN_BASE } from '../lib/adminGate';
import { useTranslation } from '../contexts/LanguageContext';
import { usePlatformCompanies, type CompanyRow, type Plan } from '../hooks/usePlatformCompanies';
import { COMPANY_LINK_CLASS, PLAN_LABEL, PLAN_TONE, STATUS_CFG } from '../components/admin/platformCompanyLook';
import { Alert, Badge, Button, KpiCard, LtrFigure, PageHeader, cn, formatDate, formatEuro } from '../components/ui';
import type { TranslationKey } from '../i18n';

/*
  The panel's home, /admin (panel r1, 02.12.2026): what needs someone today.

  Until this release it was a statistics page with five tabs — an overview, the
  company list a second time, the approvals, and the code screens mounted
  inside it. The approvals moved to /admin/freigaben, the codes to /admin/codes,
  the per-company controls to the company page, and the list stays on
  /admin/companies alone. What is left here is a queue of cards, each a count,
  the first rows and a link to the page that handles them, then a strip of
  platform figures.

  Every card is a read the panel already makes, nothing new: the company list
  (`companies`, readable by companies.read, decision D14) through
  usePlatformCompanies, and for a role holding billing.manage the two audited
  billing read models. A card over a read that failed says so; it never shows
  a zero, because "0 waiting" is a claim about the platform.

  Panel phase 2 (03.12.2026) added the operations: four cards over the
  Reidey connection, the morning Uber pull and the Uber history rebuild, read
  through the three operations read models, which ask business.read. A role
  without it (billing) never asks and sees none of them. Each read writes one
  audited `read` row, so like the money they run on opening and on the
  refresh button, never on the minute tick.

  The document requests card (31.12.2026) reads the newest page of the
  customers' requests on business.read, the same way: the failed and unknown
  ones no later request made good.

  Entering a company happens on the company page alone (panel r2): a row here
  links to that page and opens nothing.
*/

/** One audited read: loading, refused or failed with its sentence, or the page. */
type Read<T> =
  | { status: 'loading' }
  | { status: 'failed'; key: TranslationKey }
  | { status: 'ok'; page: T };

async function settleRead<T extends { ok: true }>(read: () => Promise<T | PlatformReadRefusal>): Promise<Read<T>> {
  try {
    const page = await read();
    return page.ok ? { status: 'ok', page } : { status: 'failed', key: platformReadRefusalKey(page.reason) };
  } catch {
    return { status: 'failed', key: platformReadRefusalKey('failed') };
  }
}

// ─── Attention Item ───────────────────────────────────────────────────────────

interface AttentionItem {
  id: string;
  companyName: string;
  reason: string;
  severity: 'critical' | 'warning' | 'info';
  company: CompanyRow;
}

// ─── Main Dashboard ───────────────────────────────────────────────────────────

export default function SuperAdminDashboard() {
  const { platformCan } = useSuperAdmin();
  // What the platform role may do, from platform_whoami(). Actions a role lacks
  // are hidden; the database refuses them regardless.
  const canBilling = platformCan('billing.manage');
  const canReadOperations = platformCan('business.read');
  const { t } = useTranslation();

  // The company list, the KPIs and their minute tick, as the home read them
  // until panel r1; opening the home reads the per-company counts.
  const { companies, companiesKnown, kpis, loading, refreshing, load } = usePlatformCompanies({ readCountsOnOpen: true });

  // Compute attention items
  const attentionItems: AttentionItem[] = [];
  const pendingCompanies = companies.filter(c => c.approval_status === 'pending');
  if (companies.length > 0) {
    // Pending approvals are first in attention
    for (const c of pendingCompanies) {
      attentionItems.push({ id: `${c.id}-pending`, companyName: c.name, reason: t('sa.dash.attention.pending'), severity: 'warning', company: c });
    }
    for (const c of companies) {
      // Skip archived/deleted companies from attention items
      if (c.status === 'archived' || c.status === 'deleted') continue;
      // Both flags read 0 as "none", so they may only be raised where this
      // company's counts were actually read. Unread, a count is 0 and means
      // "unknown": every company would look empty, and the list would name
      // every customer on the platform.
      if (c.counts_known && c.user_count === 0) {
        attentionItems.push({ id: `${c.id}-nousers`, companyName: c.name, reason: t('sa.dash.attention.noUsers'), severity: 'info', company: c });
      }
      if (c.counts_known && c.driver_count === 0 && c.status !== 'inactive') {
        attentionItems.push({ id: `${c.id}-nodrivers`, companyName: c.name, reason: t('sa.dash.attention.noDrivers'), severity: 'info', company: c });
      }
      if (c.status === 'suspended') {
        attentionItems.push({ id: `${c.id}-suspended`, companyName: c.name, reason: t('sa.dash.attention.suspended'), severity: 'warning', company: c });
      }
    }
    // Sort: critical first
    attentionItems.sort((a, b) => {
      const rank = { critical: 0, warning: 1, info: 2 };
      return rank[a.severity] - rank[b.severity];
    });
  }

  /*
    The money card (billing.manage only). Three audited reads, each writing one
    `read` row, so they run on opening and on the refresh button and never on
    the minute tick: the open invoices for the overdue rows, this month's page
    for the billing page's figures, and the subscription summary for the
    active count. A role without billing.manage is never asked — the database
    would refuse and write a `denied` row — and the card is not drawn.

    The summary's open, overdue and paid-this-month counts are platform-wide
    whatever the filter (20260924110000), so they are read off this month's
    page as the billing page reads them; expected and collected are this
    month's.
  */
  type MoneyRead =
    | { status: 'loading' }
    | { status: 'failed'; key: TranslationKey }
    | { status: 'ok'; overdue: PlatformInvoiceRow[]; month: PlatformInvoiceSummary; activeSubscriptions: number };
  const [money, setMoney] = useState<MoneyRead>({ status: 'loading' });
  const loadMoney = useCallback(async () => {
    setMoney({ status: 'loading' });
    const now = new Date();
    try {
      const [open, month, subscriptions] = await Promise.all([
        fetchInvoices({ companyId: null, month: 0, year: 0, status: 'open', search: '', pageIndex: 0 }),
        fetchInvoices({ companyId: null, month: now.getMonth() + 1, year: now.getFullYear(), status: 'all', search: '', pageIndex: 0 }),
        fetchSubscriptions({ companyId: null, status: null, pageIndex: 0 }),
      ]);
      if (!open.ok) { setMoney({ status: 'failed', key: platformReadRefusalKey(open.reason) }); return; }
      if (!month.ok) { setMoney({ status: 'failed', key: platformReadRefusalKey(month.reason) }); return; }
      if (!subscriptions.ok) { setMoney({ status: 'failed', key: platformReadRefusalKey(subscriptions.reason) }); return; }
      setMoney({
        status: 'ok',
        overdue: overdueInvoices(open.items, now),
        month: month.summary,
        activeSubscriptions: subscriptions.summary.activeCount,
      });
    } catch {
      setMoney({ status: 'failed', key: platformReadRefusalKey('failed') });
    }
  }, []);
  useEffect(() => { if (canBilling) void loadMoney(); }, [canBilling, loadMoney]);

  // The operations (business.read only), three audited reads side by side: one
  // that fails takes only its own cards down.
  const [pullRead, setPullRead] = useState<Read<PlatformReadPage<UberPullStatusRow>>>({ status: 'loading' });
  const [historyRead, setHistoryRead] = useState<Read<PlatformReadPage<UberHistoryRow>>>({ status: 'loading' });
  const [connectionRead, setConnectionRead] = useState<Read<PartnerConnectionPage>>({ status: 'loading' });
  const [documentRead, setDocumentRead] = useState<Read<PlatformReadPage<DocumentRequestRow>>>({ status: 'loading' });
  const loadOperations = useCallback(async () => {
    setDocumentRead({ status: 'loading' });
    setPullRead({ status: 'loading' });
    setHistoryRead({ status: 'loading' });
    setConnectionRead({ status: 'loading' });
    await Promise.all([
      settleRead(fetchUberPullStatus).then(setPullRead),
      settleRead(fetchUberHistory).then(setHistoryRead),
      settleRead(fetchPartnerConnections).then(setConnectionRead),
      settleRead(() => fetchDocumentRequests(0)).then(setDocumentRead),
    ]);
  }, []);
  useEffect(() => { if (canReadOperations) void loadOperations(); }, [canReadOperations, loadOperations]);

  // ── Presentation (panel r1) ──
  const now = new Date();
  const approvals = awaitingApproval(companies);
  const ending = subscriptionEndingSoon(companies, now);
  const unsubscribed = withoutLiveSubscription(companies, now);
  // The approvals have a card of their own, so the hints card lists the rest.
  const hints = attentionItems.filter(item => item.id !== `${item.company.id}-pending`);
  const companyPage = (id: string, tab?: string) => `${ADMIN_BASE}/companies/${id}${tab ? `?tab=${tab}` : ''}`;
  const companiesLink = { to: `${ADMIN_BASE}/companies`, label: t('admin.home.companiesLink') };
  const billingLink = { to: `${ADMIN_BASE}/billing`, label: t('admin.home.billingLink') };
  const timestampDate = (value: string) => {
    try { return format(new Date(value), 'dd.MM.yyyy'); } catch { return '–'; }
  };
  const totalCars = kpis?.countsKnown ? companies.reduce((sum, c) => sum + c.active_car_count, 0) : null;
  const pullRows = pullRead.status === 'ok' ? pullRead.page.items : [];
  const pullComplete = pullRead.status === 'ok'
    && pageHoldsEverySelected(pullRead.page.items, pullRead.page.total, pullRowHasProblem);
  const withGaps = uberPullWithGaps(pullRows);
  const unlinked = unlinkedDrivers(pullRows);
  const waitingHistory = historyAwaitingApproval(historyRead.status === 'ok' ? historyRead.page.items : []);
  const historyComplete = historyRead.status === 'ok'
    && pageHoldsEverySelected(historyRead.page.items, historyRead.page.total, row => row.state === 'wait_approval');
  const unconnected = notConnected(connectionRead.status === 'ok' ? connectionRead.page.items : []);
  // The summary counts every company, so this count is whole even past one page.
  const unconnectedCount = connectionRead.status === 'ok'
    ? connectionRead.page.summary.companies - connectionRead.page.summary.connected
    : 0;
  const openRequests = unresolvedRequests(documentRead.status === 'ok' ? documentRead.page.items : []);
  const requestMeta = (row: DocumentRequestRow) => {
    const month = documentMonth(row.month);
    const label = month ? `${t(MONTH_NAME_KEYS[month.index])} ${month.year}` : '–';
    return `${label} · ${t(DOCUMENT_STATUS_KEYS[row.status])}`;
  };
  const readFailedText = (read: Read<unknown>) => (read.status === 'failed' ? t(read.key) : undefined);

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <RefreshCw aria-hidden size={24} className="text-fg-subtle motion-safe:animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6 pb-10 font-ui">
      <PageHeader
        className="pb-0"
        title={t('admin.home.title')}
        description={t('admin.home.subtitle')}
        actions={
          <>
            {/* The one reload besides opening the page that reads the counts again. */}
            <Button
              variant="secondary"
              onClick={() => { load(true, true); if (canBilling) void loadMoney(); if (canReadOperations) void loadOperations(); }}
              disabled={refreshing}
            >
              <RefreshCw aria-hidden className={refreshing ? 'motion-safe:animate-spin' : ''} />
              {t('common.update')}
            </Button>
            <Button asChild>
              <Link to={`${ADMIN_BASE}/companies`}>
                <Building2 aria-hidden />
                {t('sa.dash.allCompanies')}
              </Link>
            </Button>
          </>
        }
      />

      {/*
        The company list was not read, so no card counted over it is a fact.
        Each of those cards says so itself as well; this line says why.
      */}
      {!companiesKnown && (
        <Alert tone="caution" title={t('admin.read.failedTitle')}>
          {t('admin.read.failed')}
        </Alert>
      )}

      {/* ── The queue ── */}
      <section aria-labelledby="admin-home-queue" className="space-y-3">
        <h2 id="admin-home-queue" className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
          {t('admin.home.queue')}
        </h2>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <QueueCard
            testId="queue-approvals"
            icon={ClipboardCheck}
            tone="caution"
            title={t('admin.home.approvals.title')}
            hint={t('admin.home.approvals.hint')}
            failed={!companiesKnown}
            count={approvals.length}
            emptyText={t('admin.home.approvals.empty')}
            link={{ to: `${ADMIN_BASE}/freigaben`, label: t('admin.home.approvals.link') }}
          >
            {approvals.slice(0, QUEUE_PREVIEW_ROWS).map(c => (
              <QueueRow key={c.id} to={companyPage(c.id)} name={c.name}
                meta={t('admin.home.requestedOn', { date: timestampDate(c.created_at) })} />
            ))}
          </QueueCard>

          {canBilling && (
            <QueueCard
              testId="queue-overdue"
              icon={Receipt}
              tone="critical"
              title={t('admin.home.overdue.title')}
              hint={t('admin.home.overdue.hint')}
              loading={money.status === 'loading'}
              failed={money.status === 'failed'}
              failedText={money.status === 'failed' ? t(money.key) : undefined}
              count={money.status === 'ok' ? money.month.overdueCount : 0}
              emptyText={t('admin.home.overdue.empty')}
              link={billingLink}
              footer={money.status === 'ok' && (
                <div className="space-y-2 border-t border-line pt-3">
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">{t('admin.home.money.title')}</p>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
                    {([
                      ['sa.subs.kpi.activeSubs', String(money.activeSubscriptions)],
                      ['sa.subs.kpi.openInvoices', String(money.month.openCount)],
                      ['sa.subs.kpi.paidThisMonth', String(money.month.paidThisMonthCount)],
                      ['sa.subs.invoiceStatus.overdue', String(money.month.overdueCount)],
                      ['sa.subs.kpi.expected', formatEuro(money.month.filteredAmount)],
                      ['sa.subs.kpi.collected', formatEuro(money.month.filteredCollected)],
                    ] as const).map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="truncate text-xs text-fg-muted">{t(label)}</dt>
                        <dd className="text-sm font-semibold tabular-nums text-fg"><LtrFigure>{value}</LtrFigure></dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            >
              {money.status === 'ok' && money.overdue.length === 0 && (
                <p className="py-2 text-xs text-fg-muted">{t('admin.home.overdue.notOnPage')}</p>
              )}
              {money.status === 'ok' && money.overdue.slice(0, QUEUE_PREVIEW_ROWS).map(inv => (
                <QueueRow key={inv.id} to={companyPage(inv.company_id, 'billing')} name={inv.company_name || '–'}
                  meta={<><LtrFigure className="font-semibold tabular-nums text-fg">{formatEuro(inv.amount)}</LtrFigure> · {t('admin.home.overdue.due', { date: formatDate(inv.due_date) })}</>} />
              ))}
            </QueueCard>
          )}

          <QueueCard
            testId="queue-ending"
            icon={CalendarClock}
            tone="info"
            title={t('admin.home.ending.title')}
            hint={t('admin.home.ending.hint', { days: ENDING_WITHIN_DAYS })}
            failed={!companiesKnown}
            count={ending.length}
            emptyText={t('admin.home.ending.empty')}
            link={canBilling ? billingLink : companiesLink}
          >
            {ending.slice(0, QUEUE_PREVIEW_ROWS).map(c => (
              <QueueRow key={c.id} to={companyPage(c.id, 'billing')} name={c.name}
                meta={t('admin.home.ending.until', { date: timestampDate(c.subscription_expires_at ?? '') })} />
            ))}
          </QueueCard>

          <QueueCard
            testId="queue-unsubscribed"
            icon={CircleSlash}
            tone="neutral"
            title={t('admin.home.noSubscription.title')}
            hint={t('admin.home.noSubscription.hint')}
            failed={!companiesKnown}
            count={unsubscribed.length}
            emptyText={t('admin.home.noSubscription.empty')}
            link={companiesLink}
          >
            {unsubscribed.slice(0, QUEUE_PREVIEW_ROWS).map(c => (
              <QueueRow key={c.id} to={companyPage(c.id, 'billing')} name={c.name}
                meta={c.subscription_expires_at
                  ? t('admin.home.noSubscription.ended', { date: timestampDate(c.subscription_expires_at) })
                  : t('admin.home.noSubscription.never')} />
            ))}
          </QueueCard>

          {canReadOperations && (
            <QueueCard
              testId="queue-doc-requests"
              icon={FileText}
              tone="critical"
              title={t('admin.home.docRequests.title')}
              hint={t('admin.home.docRequests.hint')}
              loading={documentRead.status === 'loading'}
              failed={documentRead.status === 'failed'}
              failedText={readFailedText(documentRead)}
              count={openRequests.length}
              emptyText={t('admin.home.docRequests.empty')}
              link={{ to: `${ADMIN_BASE}/dokumentanfragen`, label: t('admin.home.docRequests.link') }}
              linkShowsRows={false}
            >
              {openRequests.slice(0, QUEUE_PREVIEW_ROWS).map(row => (
                <QueueRow key={row.id} to={companyPage(row.company_id)} name={row.company_name} meta={requestMeta(row)} />
              ))}
            </QueueCard>
          )}

          <QueueCard
            testId="queue-hints"
            icon={AlertTriangle}
            tone="brand"
            title={t('admin.home.hints.title')}
            hint={t('admin.home.hints.hint')}
            failed={!companiesKnown}
            count={hints.length}
            emptyText={t('admin.home.hints.empty')}
            link={companiesLink}
            className="lg:col-span-2"
          >
            <div className="grid grid-cols-1 gap-x-6 lg:grid-cols-2">
              {hints.slice(0, QUEUE_PREVIEW_ROWS * 2).map(item => (
                <QueueRow
                  key={item.id}
                  to={companyPage(item.company.id, 'overview')}
                  name={item.companyName}
                  icon={item.severity === 'info' ? AlertCircle : AlertTriangle}
                  iconClassName={item.severity === 'info' ? 'text-fg-subtle' : 'text-caution'}
                  meta={item.reason}
                />
              ))}
            </div>
          </QueueCard>
        </div>
      </section>

      {/* ── Reidey & Uber (business.read only) ── */}
      {canReadOperations && (
        <section aria-labelledby="admin-home-operations" className="space-y-3">
          <h2 id="admin-home-operations" className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
            {t('admin.home.ops.heading')}
          </h2>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <QueueCard
              testId="queue-uber-pull"
              icon={CloudOff}
              tone="critical"
              title={t('admin.home.ops.pull.title')}
              hint={t('admin.home.ops.pull.hint')}
              loading={pullRead.status === 'loading'}
              failed={pullRead.status === 'failed'}
              failedText={readFailedText(pullRead)}
              count={withGaps.length}
              countIsFloor={!pullComplete}
              emptyText={t('admin.home.ops.pull.empty')}
              link={companiesLink}
              linkShowsRows={false}
              footer={pullRead.status === 'ok' && (
                <p className="text-xs text-fg-subtle">{t('admin.home.ops.pull.openRunNote')}</p>
              )}
            >
              {withGaps.slice(0, QUEUE_PREVIEW_ROWS).map(row => (
                <QueueRow key={row.company_id} to={companyPage(row.company_id, 'overview')} name={row.company_name}
                  meta={t('admin.ops.pullDays', { failed: row.days_failed ?? 0, gap: row.days_with_gap ?? 0 })} />
              ))}
            </QueueCard>

            <QueueCard
              testId="queue-unlinked"
              icon={Unlink}
              tone="caution"
              title={t('admin.home.ops.unlinked.title')}
              hint={t('admin.home.ops.unlinked.hint')}
              loading={pullRead.status === 'loading'}
              failed={pullRead.status === 'failed'}
              failedText={readFailedText(pullRead)}
              count={unlinked.length}
              countIsFloor={!pullComplete}
              emptyText={t('admin.home.ops.unlinked.empty')}
              link={companiesLink}
              linkShowsRows={false}
            >
              {unlinked.slice(0, QUEUE_PREVIEW_ROWS).map(row => (
                <QueueRow key={row.company_id} to={companyPage(row.company_id, 'overview')} name={row.company_name}
                  meta={t('admin.ops.openLinks', { unlinked: row.unlinked_count ?? 0, pending: row.pending_links ?? 0 })} />
              ))}
            </QueueCard>

            <QueueCard
              testId="queue-uber-history"
              icon={History}
              tone="info"
              title={t('admin.home.ops.history.title')}
              hint={t('admin.home.ops.history.hint')}
              loading={historyRead.status === 'loading'}
              failed={historyRead.status === 'failed'}
              failedText={readFailedText(historyRead)}
              count={waitingHistory.length}
              countIsFloor={!historyComplete}
              emptyText={t('admin.home.ops.history.empty')}
              link={companiesLink}
              linkShowsRows={false}
            >
              {waitingHistory.slice(0, QUEUE_PREVIEW_ROWS).map(row => (
                <QueueRow key={row.company_id} to={companyPage(row.company_id, 'overview')} name={row.company_name}
                  meta={t('admin.home.ops.history.meta', {
                    date: row.since ? timestampDate(row.since) : '–',
                    applied: row.weeks_applied ?? 0,
                    total: row.weeks_total ?? 0,
                  })} />
              ))}
            </QueueCard>

            <QueueCard
              testId="queue-not-connected"
              icon={Plug}
              tone="neutral"
              title={t('admin.home.ops.connection.title')}
              hint={t('admin.home.ops.connection.hint')}
              loading={connectionRead.status === 'loading'}
              failed={connectionRead.status === 'failed'}
              failedText={readFailedText(connectionRead)}
              count={unconnectedCount}
              emptyText={t('admin.home.ops.connection.empty')}
              link={companiesLink}
              linkShowsRows={false}
            >
              {unconnected.slice(0, QUEUE_PREVIEW_ROWS).map(row => (
                <QueueRow key={row.company_id} to={companyPage(row.company_id, 'overview')} name={row.company_name}
                  meta={row.last_pull_at
                    ? t('admin.home.ops.connection.lastPull', { date: timestampDate(row.last_pull_at) })
                    : t('admin.home.ops.connection.never')} />
              ))}
            </QueueCard>
          </div>
        </section>
      )}

      {/* ── The platform in figures ── */}
      {kpis && (
        <section aria-labelledby="admin-home-figures" className="space-y-3">
          <h2 id="admin-home-figures" className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
            {t('admin.home.figures')}
          </h2>
          <div className={cn('grid grid-cols-2 gap-3 sm:grid-cols-3', canReadOperations ? 'xl:grid-cols-6' : 'xl:grid-cols-5')}>
            <KpiCard
              label={t('sa.dash.kpi.companies')}
              value={kpis.totalCompanies}
              icon={Building2}
              caption={t('sa.dash.kpi.newThisMonth', { count: kpis.newThisMonth })}
            />
            <KpiCard label={t('sa.status.active')} value={kpis.activeCompanies} icon={Activity} />
            {/* Summed from the audited read model; one company whose counts
                were not read makes every total unknown, a dash and not a zero. */}
            <KpiCard label={t('sa.dash.kpi.users')} value={kpis.countsKnown ? kpis.totalUsers : '–'} icon={Users} />
            <KpiCard label={t('sa.dash.kpi.drivers')} value={kpis.countsKnown ? kpis.totalDrivers : '–'} icon={Car} />
            <KpiCard label={t('admin.home.kpi.cars')} value={totalCars ?? '–'} icon={Truck} />
            {/* Over every approved, active company, from the connection model's
                summary; a dash while it loads or when it failed, never 0 / 0. */}
            {canReadOperations && (
              <KpiCard
                label={t('admin.home.kpi.reidey')}
                value={connectionRead.status === 'ok'
                  ? t('admin.home.kpi.reideyValue', {
                    connected: connectionRead.page.summary.connected,
                    companies: connectionRead.page.summary.companies,
                  })
                  : '–'}
                icon={Plug}
              />
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
            {([
              ['suspended', kpis.suspendedCompanies],
              ['inactive', kpis.inactiveCompanies],
              ['archived', kpis.archivedCompanies],
              ['deleted', kpis.deletedCompanies],
            ] as const).filter(([, count]) => count > 0).map(([status, count]) => (
              <Badge key={status} tone={STATUS_CFG[status].tone}>
                {t(STATUS_CFG[status].label)} · <span className="tabular-nums">{count}</span>
              </Badge>
            ))}
            <span className="ms-1">{t('admin.home.plans')}</span>
            {([
              ['basic', kpis.basicCount],
              ['advanced', kpis.advancedCount],
              ['premium', kpis.premiumCount],
            ] as const).map(([plan, count]) => (
              <Badge key={plan} tone={PLAN_TONE[plan as Plan]}>
                {PLAN_LABEL[plan as Plan]} · <span className="tabular-nums">{count}</span>
              </Badge>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

// ── Presentation helpers ──────────────────────────────────────────────────────

type QueueTone = 'caution' | 'critical' | 'info' | 'neutral' | 'brand';

const QUEUE_CHIP_CLASS: Record<QueueTone, string> = {
  caution: 'bg-caution-soft text-caution',
  critical: 'bg-critical-soft text-critical',
  info: 'bg-info-soft text-info',
  neutral: 'bg-neutral-soft text-neutral',
  brand: 'bg-brand-soft text-brand-text',
};

const QUEUE_COUNT_CLASS: Record<QueueTone, string> = {
  caution: 'text-caution',
  critical: 'text-critical',
  info: 'text-info',
  neutral: 'text-fg',
  brand: 'text-brand-text',
};

/**
 * One card of the queue: a count, the first rows, a link to the page that
 * handles them. A failed read shows its sentence and no count; a count of zero
 * after a successful read says so in words, so the card never looks broken.
 */
function QueueCard({
  testId, icon: Icon, tone, title, hint, count, countIsFloor = false, failed, failedText, loading = false, emptyText, link,
  linkShowsRows = true, footer, className, children,
}: {
  testId: string;
  icon: React.ElementType;
  tone: QueueTone;
  title: string;
  hint: string;
  count: number;
  /** The read held one page and the rule may select rows past it: the count is a floor, drawn as "n+". */
  countIsFloor?: boolean;
  failed: boolean;
  failedText?: string;
  loading?: boolean;
  emptyText: string;
  link: { to: string; label: string };
  /**
   * The link's page lists the rows this card selects, so past the preview it
   * may say "show all n". False where it does not: the company list cannot
   * filter by a pull, a history or a connection rule.
   */
  linkShowsRows?: boolean;
  footer?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const { t } = useTranslation();
  const known = !failed && !loading;
  return (
    <article data-testid={testId} aria-busy={loading || undefined} className={cn('glass-card flex min-w-0 flex-col gap-4 rounded-surface p-5', className)}>
      <header className="flex items-start gap-3">
        <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-tile', QUEUE_CHIP_CLASS[tone])}>
          <Icon aria-hidden size={18} />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-fg">{title}</h3>
          <p className="mt-0.5 text-xs text-fg-muted">{hint}</p>
        </div>
        <p
          className={cn('shrink-0 text-3xl font-bold leading-none tabular-nums', known && count > 0 ? QUEUE_COUNT_CLASS[tone] : 'text-fg-subtle')}
          aria-label={failed ? t('admin.read.failedTitle') : undefined}
        >
          {loading ? <RefreshCw aria-hidden size={18} className="motion-safe:animate-spin" /> : known ? (countIsFloor ? <span dir="ltr">{count}+</span> : count) : '–'}
        </p>
      </header>

      {failed ? (
        <Alert tone="caution" title={t('admin.read.failedTitle')}>{failedText ?? t('admin.read.failed')}</Alert>
      ) : loading ? null : count === 0 ? (
        <p className="flex items-center gap-2 text-sm text-fg-muted">
          <CheckCircle aria-hidden size={15} className="text-positive" />
          {emptyText}
        </p>
      ) : (
        <div className="divide-y divide-line">{children}</div>
      )}

      {footer}

      <Link
        to={link.to}
        className="mt-auto inline-flex items-center gap-1 self-start rounded-chip text-xs font-semibold text-brand-text hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [@media(pointer:coarse)]:min-h-10"
      >
        {linkShowsRows && known && count > QUEUE_PREVIEW_ROWS ? t('admin.home.showAll', { count, link: link.label }) : link.label}
        <ChevronRight aria-hidden size={13} className="rtl:-scale-x-100" />
      </Link>
    </article>
  );
}

function QueueRow({ to, name, meta, icon: Icon, iconClassName, action }: {
  to: string;
  name: string;
  meta: React.ReactNode;
  icon?: React.ElementType;
  iconClassName?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 py-2.5">
      {Icon && <Icon aria-hidden size={14} className={cn('shrink-0', iconClassName)} />}
      <div className="min-w-0 flex-1">
        <Link to={to} className={cn('block truncate text-sm font-medium text-fg', COMPANY_LINK_CLASS)}>{name}</Link>
        <p className="truncate text-xs text-fg-muted">{meta}</p>
      </div>
      {action}
    </div>
  );
}
