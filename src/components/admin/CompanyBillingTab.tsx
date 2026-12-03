import { useCallback, useEffect, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Receipt, RefreshCw } from 'lucide-react';
import { format } from 'date-fns';
import { fetchInvoices, fetchSubscriptions, type InvoicePage, type SubscriptionPage } from '../../lib/platformBillingClient';
import { BILLING_PAGE_SIZE } from '../../lib/platformBilling';
import { platformReadRefusalKey } from '../../lib/platformReadModels';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { BILLING_STATUS_BADGE, BILLING_STATUS_LABEL_KEYS, monthLabel } from '../../pages/SubscriptionBillingPage';
import { Alert, Badge, Button, Card, EmptyState, LtrFigure, formatEuro, ltrFigureText } from '../ui';

/*
  One company's subscriptions and invoices, on the company page (panel r1,
  02.12.2026), read through the same two audited read models the billing page
  uses, platform_subscriptions_list and platform_invoices_list, with the
  company as their filter. Both ask billing.manage (owner, billing; decision
  D14), so a role without it is never asked and is told why instead of being
  shown an empty table, which would be a claim.

  The answer's summary carries two kinds of figure, and only one of them is
  this company's: open, overdue and paid-this-month count every invoice of the
  platform (20260924110000 computes them before the filter), so this tab prints
  only the two sums over the filtered set.
*/

type Read<T> = { status: 'loading' } | { status: 'failed'; key: TranslationKey } | { status: 'ok'; page: T };

const TH = 'whitespace-nowrap px-4 py-3 text-start text-[11px] font-semibold uppercase tracking-wide text-fg-subtle';
const TD = 'px-4 py-3';

function shortDate(value: string, pattern: string): string {
  try { return format(new Date(value), pattern); } catch { return '–'; }
}

export default function CompanyBillingTab({ companyId }: { companyId: string }) {
  const { platformCan } = useSuperAdmin();
  const { t } = useTranslation();
  const canBilling = platformCan('billing.manage');

  if (!canBilling) {
    return (
      <Alert tone="neutral" title={t('admin.company.billing.noAccess')}>
        {t('admin.company.billing.noAccessBody')}
      </Alert>
    );
  }
  return <CompanyBillingReads companyId={companyId} />;
}

function CompanyBillingReads({ companyId }: { companyId: string }) {
  const { t } = useTranslation();
  const [subscriptions, setSubscriptions] = useState<Read<Extract<SubscriptionPage, { ok: true }>>>({ status: 'loading' });
  const [invoices, setInvoices] = useState<Read<Extract<InvoicePage, { ok: true }>>>({ status: 'loading' });
  const [pageIndex, setPageIndex] = useState(0);

  useEffect(() => {
    let live = true;
    fetchSubscriptions({ companyId, status: null, pageIndex: 0 })
      .then(page => {
        if (!live) return;
        setSubscriptions(page.ok ? { status: 'ok', page } : { status: 'failed', key: platformReadRefusalKey(page.reason) });
      })
      .catch(() => { if (live) setSubscriptions({ status: 'failed', key: platformReadRefusalKey('failed') }); });
    return () => { live = false; };
  }, [companyId]);

  const readInvoices = useCallback(async (index: number) => {
    setInvoices({ status: 'loading' });
    try {
      const page = await fetchInvoices({ companyId, month: 0, year: 0, status: 'all', search: '', pageIndex: index });
      setInvoices(page.ok ? { status: 'ok', page } : { status: 'failed', key: platformReadRefusalKey(page.reason) });
    } catch {
      setInvoices({ status: 'failed', key: platformReadRefusalKey('failed') });
    }
  }, [companyId]);

  useEffect(() => { void readInvoices(pageIndex); }, [readInvoices, pageIndex]);

  const badge = (status: string, dueDate?: string) => {
    // The billing page's rule: an open invoice past its due date reads as overdue.
    const display = status === 'open' && dueDate && new Date(dueDate) < new Date() ? 'overdue' : status;
    const look = BILLING_STATUS_BADGE[display];
    const labelKey = BILLING_STATUS_LABEL_KEYS[display];
    if (!look || !labelKey) return <Badge tone="neutral">{status}</Badge>;
    const Icon = look.icon;
    return <Badge tone={look.tone}><Icon aria-hidden />{t(labelKey)}</Badge>;
  };

  return (
    <div className="space-y-5">
      {/* ── Subscriptions ── */}
      <Card className="overflow-hidden">
        <div className="flex items-center gap-2 border-b border-line px-5 py-4">
          <CalendarDays aria-hidden size={16} className="text-brand-text" />
          <h3 className="text-sm font-semibold text-fg">{t('admin.company.billing.subscriptions')}</h3>
        </div>
        {subscriptions.status === 'loading' ? (
          <Spinner />
        ) : subscriptions.status === 'failed' ? (
          <div className="p-5"><Alert tone="caution" title={t('admin.company.billing.failed')}>{t(subscriptions.key)}</Alert></div>
        ) : subscriptions.page.items.length === 0 ? (
          <EmptyState icon={CalendarDays} size="sm" title={t('sa.subs.noSubscriptions')} />
        ) : (
          <div className="relative overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-line bg-wash">
                  {(['sa.subs.col.plan', 'sa.subs.col.pricePerMonth', 'common.status', 'sa.subs.col.start', 'sa.subs.col.billingDay'] as const)
                    .map(h => <th key={h} className={TH}>{t(h)}</th>)}
                </tr>
              </thead>
              <tbody>
                {subscriptions.page.items.map(sub => (
                  <tr key={sub.id} className="border-b border-line last:border-b-0">
                    <td className={`${TD} font-medium text-fg`}>{sub.plan_name || '–'}</td>
                    <td className={`${TD} whitespace-nowrap font-semibold tabular-nums text-fg`}><LtrFigure>{formatEuro(sub.monthly_price)}</LtrFigure></td>
                    <td className={TD}>{badge(sub.status)}</td>
                    <td className={`${TD} whitespace-nowrap tabular-nums text-fg-muted`}>{shortDate(sub.starts_at, 'dd.MM.yyyy')}</td>
                    <td className={`${TD} text-fg-muted`}>{t('sa.subs.dayOfMonth', { day: sub.billing_day })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ── Invoices ── */}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div className="flex items-center gap-2">
            <Receipt aria-hidden size={16} className="text-brand-text" />
            <h3 className="text-sm font-semibold text-fg">{t('admin.company.billing.invoices')}</h3>
          </div>
          {invoices.status === 'ok' && invoices.page.total > 0 && (
            <p className="text-xs tabular-nums text-fg-muted">
              {t('admin.company.billing.sums', {
                amount: ltrFigureText(formatEuro(invoices.page.summary.filteredAmount)),
                collected: ltrFigureText(formatEuro(invoices.page.summary.filteredCollected)),
              })}
            </p>
          )}
        </div>
        {invoices.status === 'loading' ? (
          <Spinner />
        ) : invoices.status === 'failed' ? (
          <div className="p-5"><Alert tone="caution" title={t('admin.company.billing.failed')}>{t(invoices.key)}</Alert></div>
        ) : invoices.page.items.length === 0 ? (
          <EmptyState icon={Receipt} size="sm" title={t('sa.subs.noInvoices')} />
        ) : (
          <>
            <div className="relative overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-line bg-wash">
                    {(['sa.subs.col.number', 'sa.subs.col.monthYear', 'common.amount', 'common.status', 'sa.subs.col.due', 'sa.subs.col.paidOn'] as const)
                      .map(h => <th key={h} className={TH}>{t(h)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {invoices.page.items.map(inv => (
                    <tr key={inv.id} className="border-b border-line last:border-b-0">
                      <td className={`${TD} whitespace-nowrap font-mono text-xs text-fg-subtle`}>{inv.invoice_number}</td>
                      <td className={`${TD} whitespace-nowrap text-fg-muted`}>{monthLabel(t, inv.invoice_month)} {inv.invoice_year}</td>
                      <td className={`${TD} whitespace-nowrap font-semibold tabular-nums text-fg`}><LtrFigure>{formatEuro(inv.amount)}</LtrFigure></td>
                      <td className={TD}>{badge(inv.status, inv.due_date)}</td>
                      <td className={`${TD} whitespace-nowrap tabular-nums text-fg-muted`}>{shortDate(inv.due_date, 'dd.MM.yy')}</td>
                      <td className={`${TD} whitespace-nowrap tabular-nums text-fg-muted`}>{inv.paid_at ? shortDate(inv.paid_at, 'dd.MM.yy HH:mm') : '–'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {invoices.page.total > BILLING_PAGE_SIZE && (
              <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-3">
                <span className="me-auto text-xs tabular-nums text-fg-subtle">
                  {t('admin.company.billing.page', { page: pageIndex + 1, pages: Math.ceil(invoices.page.total / BILLING_PAGE_SIZE) })}
                </span>
                <Button variant="ghost" size="icon-sm" disabled={pageIndex === 0} onClick={() => setPageIndex(i => i - 1)}
                  title={t('admin.company.billing.previous')} aria-label={t('admin.company.billing.previous')}>
                  <ChevronLeft aria-hidden className="rtl:-scale-x-100" />
                </Button>
                <Button variant="ghost" size="icon-sm" disabled={(pageIndex + 1) * BILLING_PAGE_SIZE >= invoices.page.total} onClick={() => setPageIndex(i => i + 1)}
                  title={t('admin.company.billing.next')} aria-label={t('admin.company.billing.next')}>
                  <ChevronRight aria-hidden className="rtl:-scale-x-100" />
                </Button>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}

function Spinner() {
  return (
    <div className="flex items-center justify-center py-10">
      <RefreshCw aria-hidden size={18} className="text-fg-subtle motion-safe:animate-spin" />
    </div>
  );
}
