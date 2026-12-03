import { useCallback, useEffect, useState } from 'react';
import { PencilLine } from 'lucide-react';
import { useToast } from '../../contexts/ToastContext';
import { useSuperAdmin } from '../../contexts/SuperAdminContext';
import { useAppConfig } from '../../contexts/AppConfigContext';
import { useTranslation } from '../../contexts/LanguageContext';
import { callPlatformRpc } from '../../lib/platformRpc';
import { fetchInvoiceQuotes } from '../../lib/platformBillingClient';
import type { PlatformInvoiceQuote } from '../../lib/platformBilling';
import { calcPricing, fmt as fmtPrice } from '../../utils/pricing';
import ManualSubscriptionModal from '../ManualSubscriptionModal';
import type { CompanyRow, Plan } from '../../hooks/usePlatformCompanies';
import { PLAN_LABEL_KEYS, PLAN_SELECT_CLASS, PlanBadge, planLabel } from './platformCompanyLook';
import { Button, Card, Input, LtrFigure, NativeSelect } from '../ui';

/*
  The tariff of one company: plan, billing cycle, the car allowance, what this
  month's invoice costs, and the manual subscription dialog (panel r1,
  02.12.2026). Until then they were five cells of the companies table on the
  panel's home. The handlers, the quote read and the price cell's logic moved
  here unchanged; `load` is the company page's reload.

  The page does not read the per-company counts (one audited read of
  platform_companies_list per page), so `counts_known` is false here and the
  car figure shows a dash where no quote carries it, never a number of the
  screen's own invention.
*/

export default function CompanyTariffCard({ company: c, load }: { company: CompanyRow; load: (silent?: boolean) => void }) {
  // The prices this screen shows come from the same price book the database
  // charges from (plan 3.9), so a changed price shows here without a release.
  const { priceBook } = useAppConfig();
  const { platformCan } = useSuperAdmin();
  const canBilling = platformCan('billing.manage');
  const { showToast } = useToast();
  const { t } = useTranslation();
  const [manualSubModal, setManualSubModal] = useState<CompanyRow | null>(null);

  /*
    What this month's invoice costs per company, from platform_invoice_quotes —
    the same figure GenerateInvoicesModal inserts (a company's first invoice is
    a flat price, later ones the price book per car). Keyed by company here; the
    RPC keys by subscription. 'unavailable' covers a refusal and a failed read
    alike and prints a dash, never a computed guess. One audited read row per
    call, so it is read on opening and on the refresh button, never on the tick.
  */
  type QuoteState = { status: 'loading' } | { status: 'unavailable' }
    | { status: 'ok'; byCompany: Map<string, PlatformInvoiceQuote> };
  const [quotes, setQuotes] = useState<QuoteState>({ status: 'loading' });
  const loadQuotes = useCallback(async () => {
    const now = new Date();
    const result = await fetchInvoiceQuotes(now.getMonth() + 1, now.getFullYear()).catch(() => null);
    if (!result) { setQuotes({ status: 'unavailable' }); return; }
    const byCompany = new Map<string, PlatformInvoiceQuote>();
    result.forEach(q => byCompany.set(q.companyId, q));
    setQuotes({ status: 'ok', byCompany });
  }, []);

  // Only a role holding billing.manage may read the quotes; the others are
  // never asked (the database would refuse and write a `denied` row).
  useEffect(() => {
    if (canBilling) loadQuotes(); else setQuotes({ status: 'unavailable' });
  }, [canBilling, loadQuotes]);

  const handlePlanChange = async (company: CompanyRow, plan: Plan) => {
    try {
      await callPlatformRpc('platform_company_set_plan', { p_company_id: company.id, p_plan: plan });
      showToast('success', t('sa.dash.toast.planChanged', { name: company.name, plan: planLabel(t, plan) }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    }
  };

  const handleBillingCycleChange = async (company: CompanyRow, billing_cycle: 'monthly' | 'yearly') => {
    try {
      await callPlatformRpc('platform_company_set_plan', { p_company_id: company.id, p_billing_cycle: billing_cycle });
      showToast('success', t('common.transition', { from: company.name, to: t(billing_cycle === 'yearly' ? 'sa.dash.cycle.yearly' : 'sa.dash.cycle.monthly') }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    }
  };

  const handleCarLimitChange = async (company: CompanyRow, limit: number) => {
    if (limit < 1 || limit > 200) return;
    try {
      await callPlatformRpc('platform_company_set_plan', { p_company_id: company.id, p_car_limit: limit });
      showToast('success', t('sa.dash.toast.carLimitChanged', { name: company.name, limit }));
      load(true);
    } catch (err: any) {
      showToast('error', err.message || t('common.error'));
    }
  };

  // ── Presentation (panel r1) ──
  // Panel r2: a role without billing.manage reads the tariff as words, not as
  // three greyed controls it may not use (hide, don't disable). The car figure
  // is the number the company stated, plainly: since 20261026110000 no plan has
  // a vehicle limit (the invoice is quoted on the real fleet), so the old
  // "Kontingent (kein Limit)" label and its "–/9" quota pair named a limit that
  // does not exist, with a dash this page always drew (it reads no counts).
  return (
    <Card className="p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-fg">{t('admin.company.tariff.title')}</h3>
        <Button
          variant="secondary"
          size="sm"
          className="[&[hidden]]:hidden"
          hidden={!canBilling}
          onClick={() => setManualSubModal(c)}
        >
          <PencilLine aria-hidden />
          {t('sa.dash.editSubscriptionManually')}
        </Button>
      </div>
      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* Tarif */}
        <div className="min-w-0 space-y-1.5">
          <dt className="text-xs font-medium text-fg-subtle">{t('sa.dash.col.tariff')}</dt>
          <dd>
            {canBilling ? (
            <NativeSelect
              value={c.plan ?? 'basic'}
              onChange={e => handlePlanChange(c, e.target.value as Plan)}
              containerClassName="w-full"
              className={`text-sm font-semibold ${PLAN_SELECT_CLASS[c.plan ?? 'basic']}`}
              title={t('sa.dash.changeTariff')}
              aria-label={t('sa.dash.changeTariff')}
            >
              {/* `value` is the stored companies.plan; only the word is translated. */}
              {(Object.keys(PLAN_LABEL_KEYS) as Plan[]).map(plan => (
                <option key={plan} value={plan}>{t(PLAN_LABEL_KEYS[plan])}</option>
              ))}
            </NativeSelect>
            ) : (
              <PlanBadge plan={c.plan ?? 'basic'} />
            )}
          </dd>
        </div>

        {/* Abrechnung */}
        <div className="min-w-0 space-y-1.5">
          <dt className="text-xs font-medium text-fg-subtle">{t('sa.dash.col.billing')}</dt>
          <dd>
            {canBilling ? (
            <NativeSelect
              value={c.billing_cycle}
              onChange={e => handleBillingCycleChange(c, e.target.value as 'monthly' | 'yearly')}
              containerClassName="w-full"
              className="text-sm"
              title={t('sa.dash.changeBilling')}
              aria-label={t('sa.dash.changeBilling')}
            >
              <option value="monthly">{t('sa.dash.cycle.monthly')}</option>
              <option value="yearly">{t('sa.dash.cycle.yearly')}</option>
            </NativeSelect>
            ) : (
              <p className="text-sm text-fg">{t(c.billing_cycle === 'yearly' ? 'sa.dash.cycle.yearly' : 'sa.dash.cycle.monthly')}</p>
            )}
          </dd>
        </div>

        {/* Fahrzeuge: the number the company stated */}
        <div className="min-w-0 space-y-1.5">
          <dt className="text-xs font-medium text-fg-subtle">{t('sa.dash.col.cars')}</dt>
          <dd>
            {canBilling ? (
            <Input
              type="number"
              min={1}
              max={200}
              defaultValue={c.subscription_car_limit}
              onBlur={e => {
                const v = parseInt(e.target.value);
                if (!isNaN(v) && v !== c.subscription_car_limit) handleCarLimitChange(c, v);
              }}
              className="w-24 shrink-0 text-center font-semibold"
              title={t('sa.dash.carsCount', { count: c.subscription_car_limit })}
              aria-label={t('sa.dash.col.cars')}
            />
            ) : (
              <p className="text-sm tabular-nums text-fg">{t('sa.dash.carsCount', { count: c.subscription_car_limit })}</p>
            )}
          </dd>
        </div>

        {/* Calculated price */}
        <div className="min-w-0 space-y-1.5">
          <dt className="text-xs font-medium text-fg-subtle">{t('sa.dash.col.price')}</dt>
          <dd>
            {(() => {
              // No quote for a company means no active subscription, so
              // nothing is invoiced and the list price stands. Only once
              // the quotes are known — otherwise a dash, not a guess.
              if (quotes.status !== 'ok') {
                return (
                  <p className="text-sm text-fg-subtle"
                     title={quotes.status === 'loading' ? undefined : t('sa.dash.billedUnavailable')}>
                    –
                  </p>
                );
              }
              const quote = quotes.byCompany.get(c.id);
              /*
                The car count the invoice is priced on since
                20261026110000 — the FLEET, not
                `companies.subscription_car_limit`. The quote carries the
                count it used; a company with no active subscription has no
                quote, and then the read model's own `active_car_count` is
                the same measurement. If neither is available the price is
                NOT rendered: a dash, never a plausible number.
              */
              const cars = quote?.activeCars ?? (c.counts_known ? c.active_car_count : null);
              if (cars === null) {
                return (
                  <p className="text-sm text-fg-subtle" title={t('sa.dash.billedUnavailable')}>–</p>
                );
              }
              const bp = calcPricing(priceBook, c.plan ?? 'basic', cars, c.billing_cycle);
              const monthly = quote ? quote.amountCents / 100 : bp.monthlyEquivalent;
              return (
                <div>
                  <p className="whitespace-nowrap text-sm font-semibold tabular-nums text-fg">
                    <LtrFigure>{fmtPrice(monthly)} €</LtrFigure><span className="font-normal text-fg-subtle">{t('sa.dash.perMonthShort')}</span>
                  </p>
                  {quote?.firstInvoice && (
                    <p className="text-xs text-fg-subtle">
                      {t('sa.dash.firstInvoice')}
                    </p>
                  )}
                  {c.billing_cycle === 'yearly' && (
                    <p className="whitespace-nowrap text-xs tabular-nums text-fg-subtle">
                      <LtrFigure>{fmtPrice(bp.finalTotal)} €</LtrFigure>{t('sa.dash.perYearShort')}
                    </p>
                  )}
                </div>
              );
            })()}
          </dd>
        </div>
      </dl>

      {/* ── Manual Subscription Modal ────────────────────────────────────────── */}
      {manualSubModal && (
        <ManualSubscriptionModal
          company={manualSubModal}
          onClose={() => setManualSubModal(null)}
          onSaved={() => load(true)}
        />
      )}
    </Card>
  );
}
