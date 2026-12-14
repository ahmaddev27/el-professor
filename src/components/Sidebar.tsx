import React, { useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard, FileText, Users, DollarSign, Plus,
  Menu, X, UserCog, Receipt, Wallet, LogOut, Calculator,
  StickyNote, Car, Wrench, Shield, Settings, Bell, CalendarDays, CreditCard, ArrowLeft,
  Database, ListChecks, Download, BookOpen,
  Briefcase, Banknote, Truck, SlidersHorizontal, ChevronDown,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useCompanySettings } from '../contexts/CompanySettingsContext';
import { usePlan, FeatureKey } from '../contexts/PlanContext';
import { monthlyPlanInNav } from './navVisibility';
import { moduleEnabledForRoute } from '../lib/companyModules';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { LegalLinks } from './legal/LegalLinks';
import { ADMIN_BASE } from '../lib/adminGate';
import { cn } from './ui';
import { RailTip, RailTipProvider, SidebarToggle, SHELL_SIDEBAR_ID, useSidebarRail } from './ui/sidebarRail';
import { FLEET_IMPORT_PATH } from './partner/FleetImportShortcut';

interface SidebarProps {
  isSupportAdmin: boolean;
}

type NavGroup = 'office' | 'finance' | 'fleet' | 'admin';

interface NavItem {
  path: string;
  icon: React.ElementType;
  labelKey: TranslationKey;
  feature: FeatureKey;
  // The group the item sits under. An item with no `group` is a standalone row
  // at the top of the sidebar (Übersicht, Fahrtenbuch, Monatsplanung). The
  // admin-only items (ADMIN_ITEMS) carry no `group` and are folded into the
  // `admin` heading at render time.
  group?: NavGroup;
}

// Top-to-bottom order of the company sidebar's collapsible headings (owner,
// 14.12.2026). `admin` is the heading that Benachrichtigungen and the
// administrator-only items (ADMIN_ITEMS) share; it renders only for an
// administrator or a platform session viewing the company.
const NAV_GROUPS: { group: NavGroup; labelKey: TranslationKey; icon: React.ElementType }[] = [
  { group: 'office',  labelKey: 'nav.section.office',     icon: Briefcase },
  { group: 'finance', labelKey: 'nav.section.finance',    icon: Banknote },
  { group: 'fleet',   labelKey: 'nav.section.fleet',      icon: Truck },
  { group: 'admin',   labelKey: 'nav.section.management', icon: SlidersHorizontal },
];

export const NAV_ITEMS: NavItem[] = [
  // Standalone rows (no group), top of the sidebar.
  { path: '/overview',        icon: LayoutDashboard, labelKey: 'nav.overview',    feature: 'overview'  },
  { path: '/fahrtenbuch',     icon: BookOpen,        labelKey: 'doc.fahrtenbuch', feature: 'dokumente' },
  { path: '/company-planner', icon: CalendarDays,    labelKey: 'nav.planner',     feature: 'dokumente' },
  // `/monatsplan` is listed only where it is meant to be seen — see
  // `monthlyPlanInNav`. The route is registered in every environment regardless.
  ...(monthlyPlanInNav(import.meta.env.VITE_DEPLOY_ENV, import.meta.env.DEV)
    ? [{ path: '/monatsplan', icon: ListChecks, labelKey: 'nav.monthlyPlan' as const, feature: 'dokumente' as const }]
    : []),
  // Büro
  { path: '/belege',         icon: FileText,        labelKey: 'nav.belege',         feature: 'belege',         group: 'office' },
  { path: '/notes',          icon: StickyNote,      labelKey: 'nav.notes',          feature: 'notizen',        group: 'office' },
  // Finanzen & Buchhaltung
  { path: '/umsaetze',       icon: Plus,            labelKey: 'nav.umsaetze',       feature: 'umsaetze',       group: 'finance' },
  { path: '/fixkosten',      icon: Receipt,         labelKey: 'nav.fixkosten',      feature: 'fixkosten',      group: 'finance' },
  { path: '/bargeldbestand', icon: DollarSign,      labelKey: 'nav.bargeldbestand', feature: 'bargeldbestand', group: 'finance' },
  { path: '/abrechnung',     icon: Calculator,      labelKey: 'nav.abrechnung',     feature: 'abrechnung',     group: 'finance' },
  { path: '/salaries',       icon: Wallet,          labelKey: 'nav.salaries',       feature: 'gehaelter',      group: 'finance' },
  { path: '/dokumente',      icon: FileText,        labelKey: 'nav.documents',      feature: 'dokumente',      group: 'finance' },
  // Fuhrparkmanagement
  { path: '/fahrer',         icon: Users,           labelKey: 'nav.fahrer',         feature: 'fahrer',         group: 'fleet' },
  { path: '/cars',           icon: Car,             labelKey: 'nav.cars',           feature: 'fahrzeuge',      group: 'fleet' },
  { path: '/werkstatt',      icon: Wrench,          labelKey: 'nav.werkstatt',      feature: 'werkstatt',      group: 'fleet' },
  // Verwaltung — Benachrichtigungen is the one company item here; the rest come
  // from ADMIN_ITEMS when the account is an administrator.
  { path: '/benachrichtigungen', icon: Bell,        labelKey: 'nav.notifications',  feature: 'benachrichtigungen', group: 'admin' },
];

// `feature: 'overview'` is this file's existing spelling for "on every plan":
// `overview` is `basic`, the lowest rank, so `can()` is true for every plan. The
// Basic plan is sold with a backup, so Datensicherung is listed on those terms
// beside /billing and /settings rather than behind `rollen_nutzer`, which is
// `advanced` and used to hide it from the very customers who had paid for it.
export const ADMIN_ITEMS: NavItem[] = [
  { path: '/users',          icon: UserCog,    labelKey: 'nav.users',         feature: 'rollen_nutzer' },
  { path: '/roles',          icon: Shield,     labelKey: 'nav.roles',         feature: 'rollen_nutzer' },
  { path: FLEET_IMPORT_PATH, icon: Download,   labelKey: 'import.title',      feature: 'overview' },
  { path: '/datensicherung', icon: Database,   labelKey: 'bill.backup.title', feature: 'overview' },
  { path: '/billing',        icon: CreditCard, labelKey: 'nav.billing',       feature: 'overview' },
  { path: '/settings',       icon: Settings,   labelKey: 'nav.settings',      feature: 'overview' },
];

// The expanded/collapsed state of the company sidebar's groups, remembered per
// browser under its own key — separate from `ya-shell-collapsed`, which is the
// rail's single shared choice (ui/sidebarRail.tsx). The value is the set of
// collapsed group ids, so the default (no entry) is "all expanded".
const SIDEBAR_GROUPS_STORAGE_KEY = 'ya-sidebar-groups';

const readCollapsedGroups = (): Set<string> => {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(SIDEBAR_GROUPS_STORAGE_KEY) : null;
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((value): value is string => typeof value === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
};

const writeCollapsedGroups = (groups: Set<string>): void => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(SIDEBAR_GROUPS_STORAGE_KEY, JSON.stringify([...groups]));
    }
  } catch {
    /* a browser that refuses storage keeps the session's choice in memory only */
  }
};

const Sidebar: React.FC<SidebarProps> = ({ isSupportAdmin }) => {
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const { signOut, isSuperAdmin } = useAuth();
  const { settings } = useCompanySettings();
  const { isViewingAsCompany, activeCompany, exitCompany } = useSuperAdmin();
  const { can, companyModules } = usePlan();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  const handleLogout = async () => {
    await signOut();
    setIsMobileMenuOpen(false);
  };

  // ── Presentation ──────────────────────────────────────────────────────────
  //
  // `renderNavItem` keeps its permission gate — `can(item.feature)` and the
  // early return — where it was; only the drawing below it moved. The active
  // row rides on the aria-current="page" NavLink sets.
  //
  // The groups are collapsible (owner, 14.12.2026): a group header is a button
  // with the group icon, its name and a disclosure chevron; the group holding
  // the active route is always open; the rest remember their last state per
  // browser. The disclosure is only for the expanded pane and the drawer — in
  // the rail a group stays a hairline with its items flat beneath it, exactly
  // as before, so every rail behaviour is untouched.

  // The collapsible rail (owner, 27.11.2026): `rail` is true only on a wide
  // screen with the sidebar collapsed. Every item then hides its label and
  // keeps its name as an aria-label and a tooltip; see ui/sidebarRail.tsx.
  const { collapsed, rail, toggle: toggleCollapsed } = useSidebarRail();
  const railItemClass = rail ? 'justify-center px-0' : '';

  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(readCollapsedGroups);
  const toggleGroup = (group: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      writeCollapsedGroups(next);
      return next;
    });
  };

  const matchesPath = (routePath: string) => pathname === routePath || pathname.startsWith(`${routePath}/`);
  const isGroupActive = (group: NavGroup) => {
    const paths = NAV_ITEMS.filter(item => item.group === group).map(item => item.path);
    if (group === 'admin') paths.push(...ADMIN_ITEMS.map(item => item.path));
    return paths.some(matchesPath);
  };

  const navItemClass = 'group flex h-9 w-full items-center gap-3 rounded-control border border-transparent px-2.5 text-[13.5px] font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus [@media(pointer:coarse)]:h-11';

  const sectionLabelClass = 'px-2.5 pb-1 pt-3 text-xs font-medium text-fg-subtle';

  // In the rail a group's name becomes a hairline, as in the spec; a screen
  // reader still hears it.
  const sectionLabel = (text: string) => rail ? (
    <>
      <p className="sr-only">{text}</p>
      <div aria-hidden className="px-3 py-2"><div className="h-px bg-line" /></div>
    </>
  ) : (
    <p className={sectionLabelClass}>{text}</p>
  );

  const renderNavItem = (item: NavItem) => {
    const Icon = item.icon;
    /*
      Two gates, as a plain AND — the plan, and the per-company module a
      platform operator may have switched off (`public.company_modules`,
      migration 20261025120000). There is no precedence and no override: the
      toggle may only narrow, so a module the plan forbids stays hidden however
      the toggle is set, and `plan_features` never becomes advisory. A module
      with no stored decision is on, and so is every module when the read failed
      (`src/lib/companyModules.ts` says why fail-open).

      The module term applies to a support session too. `can()` answers true for
      a platform account whatever the plan says — deliberately, so reading the
      customer's real plan cannot lock support out of a screen — but a switched-
      off module is a configuration the operator made themselves and can undo in
      the panel in one click, and a support session that showed a module the
      customer cannot see would have the operator describing a screen that is
      not there. The map is the opened company's, because this provider keys on
      `effectiveCompanyId`.
    */
    const allowed = can(item.feature) && moduleEnabledForRoute(companyModules, item.path);

    // Slice 1 hides the link only. The plan half of this condition is also
    // enforced at the route by `PlanGate`; the module half is not yet — slice 2
    // adds a `ModuleGate` and a page of its own, so until then a switched-off
    // module's route is still reachable by address, exactly as `/monatsplan` is
    // when `navVisibility` hides it.
    if (!allowed) return null;

    return (
      <RailTip key={item.path} rail={rail} label={t(item.labelKey)}>
      <NavLink
        to={item.path}
        onClick={() => setIsMobileMenuOpen(false)}
        aria-label={rail ? t(item.labelKey) : undefined}
        // A string, not NavLink's className function: the tooltip trigger
        // joins class names as strings and would print the function. The
        // active state rides on the aria-current="page" NavLink sets.
        className={cn(navItemClass, railItemClass, 'text-fg-muted hover:bg-raised hover:text-fg aria-[current=page]:border-edge aria-[current=page]:bg-raised aria-[current=page]:text-fg aria-[current=page]:shadow-raised')}
      >
        <Icon size={18} className="shrink-0 group-aria-[current=page]:text-brand" />
        <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t(item.labelKey)}</span>
      </NavLink>
      </RailTip>
    );
  };

  const renderGroup = ({ group, labelKey, icon: GroupIcon }: typeof NAV_GROUPS[number]) => {
    const rendered = NAV_ITEMS.filter(item => item.group === group).map(renderNavItem);
    // The administrator-only items share the `admin` heading with Benachrichtigungen.
    if (group === 'admin' && (isSupportAdmin || isViewingAsCompany)) {
      rendered.push(...ADMIN_ITEMS.map(renderNavItem));
    }
    // A heading with every entry hidden is dropped, as the panel's sidebar does.
    if (rendered.every(node => node === null)) return null;

    // The rail keeps the old flat shape: a hairline, then the items.
    if (rail) {
      return (
        <React.Fragment key={group}>
          {sectionLabel(t(labelKey))}
          {rendered}
        </React.Fragment>
      );
    }

    const regionId = `nav-group-${group}`;
    // The group holding the active route is always open, whatever was stored.
    const open = isGroupActive(group) || !collapsedGroups.has(group);
    return (
      <div key={group} className="pt-1">
        <button
          type="button"
          onClick={() => toggleGroup(group)}
          aria-expanded={open}
          aria-controls={regionId}
          className="group/section flex w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-xs font-medium text-fg-subtle transition-colors hover:text-fg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus [@media(pointer:coarse)]:py-2.5"
        >
          <GroupIcon size={15} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-start">{t(labelKey)}</span>
          <ChevronDown size={15} className={cn('shrink-0 transition-transform duration-200', !open && '-rotate-90 rtl:rotate-90')} />
        </button>
        <div id={regionId} role="region" aria-label={t(labelKey)} hidden={!open} className="space-y-0.5 pt-0.5">
          {rendered}
        </div>
      </div>
    );
  };

  const sidebarContent = (
    <div className={cn('flex h-full flex-col pb-[10px] pt-[14px] lg:motion-safe:transition-[padding] lg:motion-safe:duration-[280ms] lg:motion-safe:ease-glass', rail ? 'px-2' : 'px-[10px]')}>
      {/* Logo. Below `lg` the menu button is fixed over this row's left edge —
          it covered the mark whenever the drawer was open — so the lockup
          starts clear of it there and keeps its old inset on a desktop. */}
      <div className={rail ? 'flex flex-col items-center gap-2 pb-1.5 pt-1.5' : 'flex items-center gap-3 pb-3 ps-[46px] pe-2 lg:ps-1.5'}>
        {/* The dark-background glyph in both themes: the tile is dark either way. */}
        <div className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-mark shadow-mark">
          <img src="/brand/mark-on-dark.png" alt="" className="h-6 w-6 object-contain" />
        </div>
        <div className={rail ? 'hidden' : 'min-w-0 flex-1'}>
          <p className="truncate text-base font-[650] tracking-[-0.02em] text-fg">
            {isViewingAsCompany ? activeCompany?.name : (settings?.company_name || 'El-Professor')}
          </p>
          <p className={cn('text-[10px]', isViewingAsCompany ? 'text-caution' : 'text-fg-subtle')}>
            {isViewingAsCompany ? t('shell.superAdminView') : t('shell.systemName')}
          </p>
        </div>
        <SidebarToggle collapsed={collapsed} onToggle={toggleCollapsed} />
      </div>

      {/* Nav */}
      <nav className={cn('flex-1 space-y-0.5 overflow-y-auto py-2', rail && '[scrollbar-width:none]')}>
        {/* Standalone rows (Übersicht, Fahrtenbuch, Monatsplanung), top of the sidebar. */}
        {NAV_ITEMS.filter(item => !item.group).map(renderNavItem)}

        {/* The collapsible groups, in order. */}
        {NAV_GROUPS.map(renderGroup)}

        {/* Platform administration lives in its own shell at /admin and is
            deliberately absent from this sidebar. While a super admin is viewing a
            company, this is the way back. (It said /super-admin until slice
            3.13b; that path is now only a redirect for old bookmarks.) */}
        {isSuperAdmin && isViewingAsCompany && (
          <>
            {sectionLabel(t('nav.section.superAdmin'))}
            <RailTip rail={rail} label={t('nav.backToAdmin')}>
            <button
              onClick={() => { exitCompany(); setIsMobileMenuOpen(false); navigate(ADMIN_BASE); }}
              aria-label={rail ? t('nav.backToAdmin') : undefined}
              className={cn(navItemClass, railItemClass, 'text-caution hover:bg-caution-soft')}
            >
              <ArrowLeft size={18} className="shrink-0 rtl:-scale-x-100" />
              <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t('nav.backToAdmin')}</span>
            </button>
            </RailTip>
          </>
        )}
      </nav>

      {/* Logout */}
      <div className="border-t border-line pt-2">
        <RailTip rail={rail} label={t('common.logout')}>
        <button
          onClick={handleLogout}
          aria-label={rail ? t('common.logout') : undefined}
          className={cn(navItemClass, railItemClass, 'text-critical hover:bg-critical-soft')}
        >
          <LogOut size={18} className="shrink-0 rtl:-scale-x-100" />
          <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t('common.logout')}</span>
        </button>
        </RailTip>
        {/* Impressum and Datenschutz, owed from every page; a new tab, so
            nothing typed on the current screen is lost. The rail draws them
            as two named icons rather than dropping them. */}
        {rail ? <LegalLinks variant="rail" className="pt-2" /> : <LegalLinks className="px-3 pb-1 pt-2" />}
      </div>
    </div>
  );

  return (
    <>
      {/* Mobile button */}
      <button
        onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
        aria-label={isMobileMenuOpen ? t('ui.shell.closeNavigation') : t('ui.shell.openNavigation')}
        aria-expanded={isMobileMenuOpen}
        aria-controls={SHELL_SIDEBAR_ID}
        className="fixed start-4 top-3 z-50 rounded-control border border-line bg-raised p-2 text-fg-muted shadow-raised transition-colors hover:bg-sunken hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus lg:hidden"
      >
        {isMobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
      </button>

      {/* Mobile overlay — the design system's scrim, as Dialog paints it. */}
      {isMobileMenuOpen && (
        <div
          className="fixed inset-0 z-30 glass-scrim motion-safe:animate-ui-fade-in lg:hidden"
          onClick={() => setIsMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar */}
      {/* `lg:m-[10px]` is the spec's shell gutter: 10 px all round the pane,
          so 10 px between it and the sheet too (the sheet's column pads only
          its other three sides, as the spec's `.main` does). The width and
          padding move over .28 s; the drawer below `lg` slides over .32 s. */}
      <aside
        id={SHELL_SIDEBAR_ID}
        className={cn(
          'glass-drawer fixed start-0 top-0 z-40 h-full w-[286px] transform rounded-none border-y-0 border-s-0 max-lg:motion-safe:transition-transform max-lg:motion-safe:duration-[320ms] max-lg:motion-safe:ease-glass lg:sticky lg:top-[10px] lg:m-[10px] lg:h-[calc(100dvh-20px)] lg:shrink-0 lg:translate-x-0 lg:overflow-x-hidden lg:rounded-pane lg:border lg:bg-sheet lg:shadow-raised lg:motion-safe:transition-[width] lg:motion-safe:duration-[280ms] lg:motion-safe:ease-glass',
          rail ? 'lg:w-[68px]' : 'lg:w-[254px]',
          isMobileMenuOpen ? 'translate-x-0' : 'max-lg:-translate-x-full max-lg:rtl:translate-x-full',
        )}
      >
        <RailTipProvider>{sidebarContent}</RailTipProvider>
      </aside>
    </>
  );
};

export default Sidebar;
