import React, { useState } from 'react';
import { NavLink } from 'react-router-dom';
import {
  Building2, Receipt, Stethoscope,
  Menu, X, LogOut, UserCog,
  Library, ScrollText, SlidersHorizontal, Users, Layers,
  ClipboardCheck, Inbox, KeyRound, FileText,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useTranslation } from '../contexts/LanguageContext';
import type { TranslationKey } from '../i18n';
import { PLATFORM_ROLE_LABEL_KEYS, type PlatformCapability } from '../lib/platformAccess';
import { cn } from './ui';
import { RailTip, RailTipProvider, SidebarToggle, SHELL_SIDEBAR_ID, useSidebarRail } from './ui/sidebarRail';

/** The four headings the panel's destinations sit under (panel r1, 02.12.2026). */
export type AdminNavGroup = 'customers' | 'money' | 'operations' | 'platform';

export const ADMIN_NAV_GROUPS: readonly { id: AdminNavGroup; labelKey: TranslationKey }[] = [
  { id: 'customers',  labelKey: 'admin.nav.group.customers' },
  { id: 'money',      labelKey: 'admin.nav.group.money' },
  { id: 'operations', labelKey: 'admin.nav.group.operations' },
  { id: 'platform',   labelKey: 'admin.nav.group.platform' },
];

interface AdminNavItem {
  path: string;
  icon: React.ElementType;
  labelKey: TranslationKey;
  /** Hidden for a role without it; the pages and the database check again. */
  requires: PlatformCapability;
  end?: boolean;
  /** The heading it is drawn under; the home has none and leads the list. */
  group?: AdminNavGroup;
}

/**
 * Platform-level navigation. These destinations administer the whole platform —
 * every tenant's company record, subscriptions and payments — so they live in
 * their own shell and are never rendered inside the company-facing sidebar.
 *
 * The list stays flat, because the topbar's crumb (`navCrumbKey`) reads it as
 * one list; the sidebar draws it under the headings `group` names, in the
 * order of ADMIN_NAV_GROUPS, through `visibleAdminNav`.
 */
export const ADMIN_NAV_ITEMS: AdminNavItem[] = [
  // The home is "what needs me today": the queue reads the company list and,
  // for billing.manage, the invoice summary, each card hiding on its own.
  { path: '/admin',                  icon: Inbox,       labelKey: 'admin.nav.home',        requires: 'companies.read', end: true },
  { path: '/admin/companies',        icon: Building2,   labelKey: 'admin.nav.companies',   requires: 'companies.read', group: 'customers' },
  // The approvals were a tab of the home until panel r1. `companies` is
  // readable on companies.read (D14); approving asks companies.lifecycle,
  // which the page and the database check per button.
  { path: '/admin/freigaben',        icon: ClipboardCheck, labelKey: 'admin.nav.approvals', requires: 'companies.read', group: 'customers' },
  // Decision D14 (24.09.2026): the invoices, the subscriptions and the payment
  // trail are behind two audited read models that ask for billing.manage, so
  // the entry follows that capability. A support or read_only account keeps
  // /admin/companies, where every company's own subscription state is shown.
  { path: '/admin/billing',          icon: Receipt,     labelKey: 'admin.nav.billing',     requires: 'billing.manage', group: 'money' },
  // The plan catalogue (prices per car and features per plan) is written by
  // platform_plans_save, which asks for pricing.manage; billing holds it too.
  { path: '/admin/plaene',           icon: Layers,      labelKey: 'admin.nav.plans',       requires: 'pricing.manage', group: 'money' },
  // Activation, discount and referral codes, three tabs of one page since
  // panel r1 (they were tabs of the home); their RPCs ask codes.manage.
  { path: '/admin/codes',            icon: KeyRound,    labelKey: 'admin.nav.codes',       requires: 'codes.manage', group: 'money' },
  // The diagnosis reads a company's Fahrtenbuch and planning data.
  { path: '/admin/abnahme-diagnose', icon: Stethoscope, labelKey: 'admin.nav.diagnostics', requires: 'business.read', group: 'operations' },
  // The directories read every company's vehicles, drivers and users through
  // the audited read models, which ask for business.read.
  { path: '/admin/verzeichnisse',    icon: Library,          labelKey: 'admin.nav.directories', requires: 'business.read', group: 'operations' },
  // What the customers asked to have mailed, through its audited read model.
  { path: '/admin/dokumentanfragen', icon: FileText,         labelKey: 'admin.nav.docRequests', requires: 'business.read', group: 'operations' },
  { path: '/admin/team',             icon: Users,            labelKey: 'admin.nav.team',        requires: 'staff.manage', group: 'platform' },
  // audit.read reads the whole log; all four roles hold it since 15.10.2026 (D3).
  // The entry follows the capability the page is for.
  { path: '/admin/protokoll',        icon: ScrollText,       labelKey: 'admin.nav.audit',       requires: 'audit.read', group: 'platform' },
  // Viewing needs settings.read; saving needs pricing.manage or settings.manage,
  // and the page and the database decide that per key.
  { path: '/admin/einstellungen',    icon: SlidersHorizontal, labelKey: 'admin.nav.settings',   requires: 'settings.read', group: 'platform' },
];

/**
 * What the sidebar draws for a role: the ungrouped entries first, then each
 * group that keeps at least one entry, in the order of ADMIN_NAV_GROUPS. A
 * group whose every entry the role lacks is dropped with its heading, so no
 * heading stands over nothing.
 */
export function visibleAdminNav(can: (capability: PlatformCapability) => boolean): {
  top: AdminNavItem[];
  groups: { id: AdminNavGroup; labelKey: TranslationKey; items: AdminNavItem[] }[];
} {
  const visible = ADMIN_NAV_ITEMS.filter(item => can(item.requires));
  return {
    top: visible.filter(item => !item.group),
    groups: ADMIN_NAV_GROUPS
      .map(group => ({ ...group, items: visible.filter(item => item.group === group.id) }))
      .filter(group => group.items.length > 0),
  };
}

const ROLE_LABEL_KEYS = PLATFORM_ROLE_LABEL_KEYS;

const AdminSidebar: React.FC = () => {
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const { signOut, profile } = useAuth();
  const { platformAccess, platformCan } = useSuperAdmin();
  const { t } = useTranslation();

  const handleLogout = async () => {
    await signOut();
    setIsMobileMenuOpen(false);
  };

  // ── Presentation (phase 5) ────────────────────────────────────────────────
  // One look for every sidebar destination, as Sidebar draws the company one:
  // the active entry is a glass chip (NavLink's aria-current drives it), hover
  // is a class. The two imperative hover painters this file had are gone.
  // The collapsible rail, as in the company sidebar (owner, 27.11.2026):
  // `rail` is true only on a wide screen with the sidebar collapsed, and every
  // item then keeps its name as an aria-label and a tooltip.
  const { collapsed, rail, toggle: toggleCollapsed } = useSidebarRail();
  const railItemClass = rail ? 'justify-center px-0' : '';

  const navItemClass = 'group flex h-9 w-full items-center gap-3 rounded-control border border-transparent px-2.5 text-[13.5px] font-medium text-fg-muted transition-colors hover:bg-raised hover:text-fg aria-[current=page]:border-edge aria-[current=page]:bg-raised aria-[current=page]:text-fg aria-[current=page]:shadow-raised focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus [@media(pointer:coarse)]:h-11';
  const iconClass = 'shrink-0 group-aria-[current=page]:text-brand';

  // The four headings (panel r1). In the rail a heading becomes a hairline,
  // as in the company sidebar; a screen reader still hears it.
  const nav = visibleAdminNav(platformCan);
  const sectionLabel = (text: string) => rail ? (
    <>
      <p className="sr-only">{text}</p>
      <div aria-hidden className="px-3 py-2"><div className="h-px bg-line" /></div>
    </>
  ) : (
    <p className="px-2.5 pb-1 pt-3 text-xs font-medium text-fg-subtle">{text}</p>
  );

  const renderNavItem = (item: AdminNavItem) => {
    const Icon = item.icon;
    return (
      <RailTip key={item.path} rail={rail} label={t(item.labelKey)}>
      <NavLink
        to={item.path}
        end={item.end}
        onClick={() => setIsMobileMenuOpen(false)}
        aria-label={rail ? t(item.labelKey) : undefined}
        className={cn(navItemClass, railItemClass)}
      >
        <Icon size={18} className={iconClass} />
        <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t(item.labelKey)}</span>
      </NavLink>
      </RailTip>
    );
  };

  const sidebarContent = (
    <div className={cn('flex h-full flex-col pb-[10px] pt-[14px] lg:motion-safe:transition-[padding] lg:motion-safe:duration-[280ms] lg:motion-safe:ease-glass', rail ? 'px-2' : 'px-[10px]')}>
      {/* Identity: the panel's own name under the El-Professor mark, so it is
          always obvious which context is being operated in. */}
      <div className={rail ? 'flex flex-col items-center gap-2 pb-1.5 pt-1.5' : 'flex items-center gap-3 pb-3 ps-[46px] pe-2 lg:ps-1.5'}>
        <div className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-mark shadow-mark">
          {/* The El-Professor mark, as the owner asked on 28.09.2026. The
              subtitle and the role line below are quiet text since 27.11.2026:
              the owner asked for Reidey's look ("everything like the file"),
              whose brand row carries no warning colour, and found the amber
              lines out of place on the glass. A warning colour is for a state
              that needs attention, like the support-session bar. */}
          <img src="/brand/mark-on-dark.png" alt="" className="h-6 w-6 object-contain" />
        </div>
        <div className={rail ? 'hidden' : 'min-w-0 flex-1'}>
          <p className="truncate text-base font-[650] tracking-[-0.02em] text-fg">
            {t('admin.title')}
          </p>
          <p className="text-xs text-fg-subtle">
            {t('admin.subtitle')}
          </p>
        </div>
        <SidebarToggle collapsed={collapsed} onToggle={toggleCollapsed} />
      </div>

      <nav className={cn('flex-1 space-y-0.5 overflow-y-auto py-2', rail && '[scrollbar-width:none]')}>
        {nav.top.map(renderNavItem)}
        {nav.groups.map(group => (
          <div key={group.id} role="group" aria-label={t(group.labelKey)} className="space-y-0.5">
            {sectionLabel(t(group.labelKey))}
            {group.items.map(renderNavItem)}
          </div>
        ))}
      </nav>

      <div className="space-y-1 border-t border-line pt-2">
        {/* Who is signed in, and as what: text with no room in the rail,
            where the account item below still leads to the same record. */}
        {!rail && profile?.email && (
          <p className="truncate px-2.5 pb-1 text-[10px] text-fg-subtle">
            {profile.email}
          </p>
        )}
        {!rail && platformAccess.role && (
          <p className="px-2.5 pb-1 text-[10px] font-semibold text-fg-muted">
            {t(ROLE_LABEL_KEYS[platformAccess.role])}
          </p>
        )}
        {/* Personal, not a platform destination: the account page shows the
            caller's own record, so it carries no capability requirement and
            every platform role — read_only included — reaches it. It points at
            the copy registered under /admin, not at /mein-konto, which lives in
            the company shell and would surround it with tenant navigation this
            account cannot use. */}
        <RailTip rail={rail} label={t('admin.nav.account')}>
        <NavLink
          to="/admin/konto"
          onClick={() => setIsMobileMenuOpen(false)}
          aria-label={rail ? t('admin.nav.account') : undefined}
          className={cn(navItemClass, railItemClass)}
        >
          <UserCog size={18} className={iconClass} />
          <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t('admin.nav.account')}</span>
        </NavLink>
        </RailTip>
        <RailTip rail={rail} label={t('common.logout')}>
        <button
          onClick={handleLogout}
          aria-label={rail ? t('common.logout') : undefined}
          className={cn('flex h-9 w-full items-center gap-3 rounded-control px-2.5 text-[13.5px] font-medium text-critical transition-colors hover:bg-critical-soft focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus [@media(pointer:coarse)]:h-11', railItemClass)}
        >
          <LogOut size={18} className="shrink-0 rtl:-scale-x-100" />
          <span className={rail ? 'hidden' : 'min-w-0 truncate'}>{t('common.logout')}</span>
        </button>
        </RailTip>
      </div>
    </div>
  );

  return (
    <>
      <button
        onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
        aria-label={isMobileMenuOpen ? t('ui.shell.closeNavigation') : t('ui.shell.openNavigation')}
        aria-expanded={isMobileMenuOpen}
        aria-controls={SHELL_SIDEBAR_ID}
        className="fixed start-4 top-3 z-50 rounded-control border border-line bg-raised p-2 text-fg-muted shadow-raised transition-colors hover:bg-sunken hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus lg:hidden"
      >
        {isMobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
      </button>

      {isMobileMenuOpen && (
        <div
          className="glass-scrim fixed inset-0 z-30 motion-safe:animate-ui-fade-in lg:hidden"
          onClick={() => setIsMobileMenuOpen(false)}
        />
      )}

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

export default AdminSidebar;
