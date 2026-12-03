import { useEffect, useState, useCallback, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { useToast } from '../contexts/ToastContext';
import { fetchCompanies } from '../lib/platformDirectoryClient';
import { collectCompanyCounts, UNKNOWN_COMPANY_COUNTS, type CompanyCounts } from '../lib/platformReadModels';
import { isAfter, startOfMonth } from 'date-fns';
import { useTranslation } from '../contexts/LanguageContext';
import type { CompanyStatus } from '../contexts/AuthContext';

/*
  The panel's company list, as the home read it until panel r1 (02.12.2026):
  the types, the state, `load` and its two effects moved here unchanged, so the
  home, Freigaben and the codes page read the same list the same way. Only the
  first read on opening is a parameter: the home reads the per-company counts
  there (one audited row per page of platform_companies_list), the two pages
  that never show a count do not.
*/

// ─── Types ────────────────────────────────────────────────────────────────────

type Plan = 'basic' | 'advanced' | 'premium';
// CompanyStatus is imported from AuthContext, which reads the column on every
// load: the six values companies_status_check allows, declared once.

interface CompanyRow {
  id: string;
  name: string;
  slug: string;
  status: CompanyStatus;
  approval_status: 'pending' | 'approved' | 'rejected' | 'suspended';
  rejection_reason: string | null;
  plan: Plan;
  billing_cycle: 'monthly' | 'yearly';
  subscription_car_limit: number;
  created_at: string;
  updated_at: string;
  email: string | null;
  city: string | null;
  referral_code_used: string | null;
  user_count: number;
  driver_count: number;
  active_car_count: number;
  /**
   * Whether the three counts above were read for this company. False when the
   * counts could not be read at all, and for a company created since they were
   * last read — the counts are read on opening and on refresh, not on the
   * minute tick. Where it is false the counts are 0 and mean nothing.
   */
  counts_known: boolean;
  /**
   * The company's `company_settings.drivers_per_car_limit`, and **null where it
   * was not read**.
   *
   * `collectCompanyCounts` records the key only where the read model returned a
   * number, so a company whose settings row is missing — or whose column is null
   * — is absent from the map even on a wholly successful read. This was
   * `dpcMap[c.id] ?? 4`, which made the Fahrer column print a denominator of the
   * screen's own invention (`–/12` where the truth may be `–/6`) and decided the
   * red "limit reached" colour from it. There is no default any more.
   *
   * Since 20261026110000 **this screen prints no denominator at all**: the
   * trigger that multiplied this column by `subscription_car_limit` is dropped,
   * so the product was a cap that could not refuse. The field is kept because
   * `platform_companies_list` returns it and the type describes that answer; it
   * has no reader on this screen.
   */
  drivers_per_car_limit: number | null;
  subscription_status: string | null;
  subscription_expires_at: string | null;
  subscription_started_at: string | null;
  subscription_duration_type: string | null;
}

interface PlatformKPIs {
  totalCompanies: number;
  totalUsers: number;
  totalDrivers: number;
  /**
   * Platform-wide, and null because no read model returns it: a platform
   * account reads no company's receipts directly since 20260917140000, and this
   * screen renders for platform accounts only, so the figure is unknown here
   * rather than zero.
   */
  totalReceipts: number | null;
  /**
   * Whether the per-company counts could be read at all. False means the
   * figures are unknown and must show a dash — never a zero, which on this
   * screen would say that every customer has no users and no drivers.
   */
  countsKnown: boolean;
  activeCompanies: number;
  suspendedCompanies: number;
  inactiveCompanies: number;
  archivedCompanies: number;
  deletedCompanies: number;
  newThisMonth: number;
  basicCount: number;
  advancedCount: number;
  premiumCount: number;
}

export type { Plan, CompanyRow, PlatformKPIs };

export function usePlatformCompanies({ readCountsOnOpen }: { readCountsOnOpen: boolean }) {
  const { showToast } = useToast();
  const { t } = useTranslation();

  const [companies, setCompanies] = useState<CompanyRow[]>([]);
  /**
   * Whether the company list in state above is the platform's, or whatever was
   * left after a read that did not succeed.
   *
   * It describes the list currently held, not the request in flight, so it is
   * **not** cleared where the load starts: a silent reload must not make the
   * list on screen read as unknown while it is still the last good one. A failed
   * attempt does clear it — including a failed minute tick, because a reload
   * that failed means the list on screen may no longer be the platform's, and
   * `ReferralCodesManagement` counts its usage figures over exactly this list.
   */
  const [companiesKnown, setCompaniesKnown] = useState(false);
  const [kpis, setKpis] = useState<PlatformKPIs | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  // The per-company counts as last read. Kept between loads so the minute tick
  // and the reload after each action reuse them instead of reading them again.
  const companyCounts = useRef<CompanyCounts>(UNKNOWN_COMPANY_COUNTS);

  /**
   * `silent` keeps the page on screen while it reloads. `readCounts` reads the
   * per-company counts again, which writes one audit row per page — so only the
   * page opening and the refresh button pass it. The minute tick and the
   * reloads after an action never do: one tab left open would otherwise write
   * some 1 440 rows a day into an append-only log that keeps them all.
   */
  const load = useCallback(async (silent = false, readCounts = false) => {
    if (!silent) setLoading(true); else setRefreshing(true);
    try {
      // 1. Companies with plan + subscription data
      const { data: companiesRaw, error: cErr } = await supabase
        .from('companies')
        .select('id, name, slug, status, approval_status, rejection_reason, plan, billing_cycle, subscription_car_limit, created_at, updated_at, email, city, referral_code_used, subscription_status, subscription_expires_at, subscription_started_at, subscription_duration_type')
        .order('created_at', { ascending: false });

      if (cErr) throw cErr;
      const raw = companiesRaw ?? [];

      /*
        2-3b. Users, drivers and active vehicles per company, from the audited
        read model rather than counted here by hand.

        The three queries that stood here read user_profiles, drivers and cars
        across every company with the caller's own JWT, and none of them even
        bound `error`. Since 20260917140000 (plan 3.4) a platform account reads
        none of those three without an open context, so each returned `[]` in
        silence and this page — the panel's landing page — rendered 0 users and
        0 drivers as headline figures, `0/3` and `0/12` per company, and an
        attention list naming every customer on the platform as empty.

        platform_companies_list computes all three server-side under
        companies.read and records the read — one row per page, which is why
        they are read only when asked for (see `readCounts`). It is paged, so a
        platform with more companies than one page holds still gets every
        count. A refusal, a transport error or companies past the reachable
        pages leave them unknown, the figures show a dash, and the company table
        and approvals below still render.
      */
      if (readCounts) {
        companyCounts.current = await collectCompanyCounts(fetchCompanies);
      }
      const counts = companyCounts.current;
      const ucMap = counts.users;
      const dcMap = counts.drivers;
      const ccMap = counts.vehicles;

      /*
        4. drivers_per_car_limit, from the same audited read model.

        This was a `company_settings` select across every company. Since
        20260923100000 (plan 3.13b) a platform account reads that table only
        inside an open context — it carries the company's legal name, managing
        director, VAT and tax number, commercial register, bank name, IBAN, BIC
        and account holder, and `companies.read` is held by every staff role,
        so the panel read all of it for every customer with no context and no
        audit row. The one column the panel actually used is now a key of
        platform_companies_list, so the figure arrives with the counts and is
        recorded like them.

        Left unread here, the select returned an empty set in silence and every
        company's allowance fell back to 4 — the same failure shape as the
        counts before this page moved to the read model.

        5. The platform-wide receipt total is gone rather than wrong: a
           platform account reads no company's receipts since 20260917140000,
           so this query could only ever return 0 now, and no read model
           reports the figure. It is unknown here, and the card says so.
      */
      const dpcMap = counts.driversPerCar;

      const enriched: CompanyRow[] = raw.map(c => ({
        ...c,
        billing_cycle: (c.billing_cycle ?? 'monthly') as 'monthly' | 'yearly',
        subscription_car_limit: c.subscription_car_limit ?? 3,
        approval_status: (c.approval_status ?? 'approved') as 'pending' | 'approved' | 'rejected' | 'suspended',
        rejection_reason: c.rejection_reason ?? null,
        referral_code_used: c.referral_code_used ?? null,
        user_count: ucMap[c.id] || 0,
        driver_count: dcMap[c.id] || 0,
        active_car_count: ccMap[c.id] || 0,
        counts_known: counts.known && ucMap[c.id] !== undefined,
        drivers_per_car_limit: dpcMap[c.id] ?? null,
      }));

      setCompanies(enriched);
      setCompaniesKnown(true);

      // Compute KPIs
      const now = new Date();
      const monthStart = startOfMonth(now);

      const totalUsers = Object.values(ucMap).reduce((a, b) => a + b, 0);
      const totalDrivers = Object.values(dcMap).reduce((a, b) => a + b, 0);

      const kpiData: PlatformKPIs = {
        totalCompanies: enriched.filter(c => c.status !== 'archived' && c.status !== 'deleted').length,
        totalUsers,
        totalDrivers,
        totalReceipts: null,
        // The totals are sums over every company, so one company whose counts
        // were not read makes them unknown too.
        countsKnown: counts.known && enriched.every(c => c.counts_known),
        activeCompanies: enriched.filter(c => c.status === 'active').length,
        suspendedCompanies: enriched.filter(c => c.status === 'suspended').length,
        inactiveCompanies: enriched.filter(c => c.status === 'inactive').length,
        archivedCompanies: enriched.filter(c => c.status === 'archived').length,
        deletedCompanies: enriched.filter(c => c.status === 'deleted').length,
        newThisMonth: enriched.filter(c => isAfter(new Date(c.created_at), monthStart)).length,
        basicCount: enriched.filter(c => (c.plan ?? 'basic') === 'basic').length,
        advancedCount: enriched.filter(c => c.plan === 'advanced').length,
        premiumCount: enriched.filter(c => c.plan === 'premium').length,
      };
      setKpis(kpiData);
    } catch (err: any) {
      // The list on screen is no longer vouched for, so nothing counted over it
      // is either. `companies` is deliberately left as it was: a stale list the
      // screen marks as unconfirmed beats an empty one that claims there are no
      // customers.
      console.error(err);
      setCompaniesKnown(false);
      showToast('error', t('sa.dash.errorLoad'));
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [showToast, t]);

  // Opening the page is a deliberate read; the home reads the counts there.
  useEffect(() => { load(false, readCountsOnOpen); }, [load, readCountsOnOpen]);

  // Auto-refresh every 60s — and never the counts, which cost an
  // audit row a page.
  useEffect(() => {
    const id = setInterval(() => load(true), 60_000);
    return () => clearInterval(id);
  }, [load]);

  return { companies, companiesKnown, kpis, loading, refreshing, load };
}
