import React, { useEffect, useState, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useToast } from '../contexts/ToastContext';
import { fetchInvoices, fetchSubscriptions } from '../lib/platformBillingClient';
import type { PlatformInvoiceRow, PlatformInvoiceSummary } from '../lib/platformBilling';
import { platformReadRefusalKey } from '../lib/platformReadModels';
import {
  awaitingApproval, overdueInvoices, subscriptionEndingSoon, withoutLiveSubscription,
  ENDING_WITHIN_DAYS, QUEUE_PREVIEW_ROWS,
} from '../lib/platformHome';
import {
  Building2, Users, Car, Truck, CheckCircle, AlertCircle, AlertTriangle, ChevronRight,
  ClipboardCheck, CalendarClock, CircleSlash, ExternalLink, Receipt, RefreshCw, Activity,
} from 'lucide-react';
import { format } from 'date-fns';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { contextRefusalMessage } from '../lib/supportSession';
import { ADMIN_BASE, TENANT_HOME } from '../lib/adminGate';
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
*/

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
  const { openCompany, platformCan } = useSuperAdmin();
  // What the platform role may do, from platform_whoami(). Actions a role lacks
  // are hidden; the database refuses them regardless.
  const canBilling = platformCan('billing.manage');
  const canOpenCompany = platformCan('business.read');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { t } = useTranslation();

  // Entering a company opens a **read** context on it (plan 3.4b): since
  // 20260917140000 the database answers a platform account with the context's
  // company and nothing else, so navigating without one renders every tenant
  // screen against rows it cannot read — and PlatformAccountGuard bounces it
  // straight back. Writing needs the support session the bar offers inside the
  // company; opening one here would ask for a justification before anyone knows
  // whether one is needed.
  //
  // Declared *after* navigate and t, deliberately: a useCallback dependency
  // array is evaluated where it is written, so naming either of them above its
  // own const is a use-before-declaration. That was four errors — the exact
  // four the ratchet caught — and a render-time ReferenceError on the panel's
  // landing page, which no type error would have described.
  const enterCompany = useCallback(async (company: any) => {
    try {
      await openCompany(company, 'view');
      navigate(TENANT_HOME);
    } catch (error) {
      showToast('error', contextRefusalMessage(error, t));
    }
  }, [openCompany, navigate, showToast, t]);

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
              onClick={() => { load(true, true); if (canBilling) void loadMoney(); }}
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
                  to={companyPage(item.company.id)}
                  name={item.companyName}
                  icon={item.severity === 'info' ? AlertCircle : AlertTriangle}
                  iconClassName={item.severity === 'info' ? 'text-fg-subtle' : 'text-caution'}
                  meta={item.reason}
                  action={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="[&[hidden]]:hidden"
                      hidden={!canOpenCompany} onClick={() => { void enterCompany(item.company as any); }}
                      title={t('sa.dash.openCompany')}
                      aria-label={t('sa.dash.openCompany')}
                    >
                      <ExternalLink aria-hidden className="rtl:-scale-x-100" />
                    </Button>
                  }
                />
              ))}
            </div>
          </QueueCard>
        </div>
      </section>

      {/* ── The platform in figures ── */}
      {kpis && (
        <section aria-labelledby="admin-home-figures" className="space-y-3">
          <h2 id="admin-home-figures" className="text-xs font-semibold uppercase tracking-wide text-fg-subtle">
            {t('admin.home.figures')}
          </h2>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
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
  testId, icon: Icon, tone, title, hint, count, failed, failedText, loading = false, emptyText, link, footer, className, children,
}: {
  testId: string;
  icon: React.ElementType;
  tone: QueueTone;
  title: string;
  hint: string;
  count: number;
  failed: boolean;
  failedText?: string;
  loading?: boolean;
  emptyText: string;
  link: { to: string; label: string };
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
          {loading ? <RefreshCw aria-hidden size={18} className="motion-safe:animate-spin" /> : known ? count : '–'}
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
        {known && count > QUEUE_PREVIEW_ROWS ? t('admin.home.showAll', { count, link: link.label }) : link.label}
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
