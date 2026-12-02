import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The panel's home, rendered (panel r1, 02.12.2026): a queue of what needs
 * someone today. What this file holds it to:
 *
 *   1. Each card hides without its capability. The money card reads the two
 *      audited billing models, which ask billing.manage; a role without it
 *      must not see the card, and the page must not ask (the database would
 *      refuse and write a `denied` row).
 *   2. A failed read shows the error state, never a zero. "0 waiting" and
 *      "no invoice overdue" are claims about the platform; a card over a read
 *      that failed says it failed, and draws no count and no all-clear line.
 *   3. The cards count what their rule selects, and link to the page that
 *      handles it.
 */

const NOW = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetDays: number) => new Date(NOW + offsetDays * DAY).toISOString();

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  companies: [] as unknown[],
  companiesKnown: true,
  fetchInvoices: vi.fn(),
  fetchSubscriptions: vi.fn(),
  openCompany: vi.fn(),
  showToast: vi.fn(),
  load: vi.fn(),
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({
    openCompany: world.openCompany,
    platformCan: (capability: string) => world.capabilities.includes(capability),
  }),
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../lib/platformBillingClient', () => ({
  fetchInvoices: world.fetchInvoices,
  fetchSubscriptions: world.fetchSubscriptions,
}));
vi.mock('../hooks/usePlatformCompanies', () => ({
  usePlatformCompanies: () => ({
    companies: world.companies,
    companiesKnown: world.companiesKnown,
    kpis: world.companiesKnown ? {
      totalCompanies: world.companies.length, totalUsers: 9, totalDrivers: 14, totalReceipts: null, countsKnown: true,
      activeCompanies: 4, suspendedCompanies: 1, inactiveCompanies: 0, archivedCompanies: 0, deletedCompanies: 0,
      newThisMonth: 1, basicCount: 2, advancedCount: 2, premiumCount: 1,
    } : null,
    loading: false,
    refreshing: false,
    load: world.load,
  }),
}));

const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
Object.assign(globalThis, { window: eventTarget(), document: { ...eventTarget(), visibilityState: 'visible' } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: SuperAdminDashboard } = await import('./SuperAdminDashboard');

let serial = 0;
function companyRow(over: Record<string, unknown>) {
  serial += 1;
  return {
    id: `c${serial}`, name: `Firma ${serial}`, slug: `firma-${serial}`, status: 'active', approval_status: 'approved',
    rejection_reason: null, plan: 'basic', billing_cycle: 'monthly', subscription_car_limit: 3,
    created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', email: null, city: null,
    referral_code_used: null, user_count: 2, driver_count: 3, active_car_count: 2, counts_known: true,
    drivers_per_car_limit: null, subscription_status: 'active', subscription_expires_at: null,
    subscription_started_at: null, subscription_duration_type: null,
    ...over,
  };
}

/** One company per card: pending, ending in ten days, expired, suspended (a hint), and one with nothing to say. */
const FIXTURE = () => [
  companyRow({ name: 'Wartet GmbH', approval_status: 'pending', subscription_status: 'inactive' }),
  companyRow({ name: 'Endet Bald GmbH', subscription_expires_at: iso(10) }),
  companyRow({ name: 'Abgelaufen GmbH', subscription_status: 'expired', subscription_expires_at: iso(-5) }),
  companyRow({ name: 'Gesperrt GmbH', status: 'suspended' }),
  companyRow({ name: 'Ruhig GmbH' }),
];

const invoiceSummary = { openCount: 3, overdueCount: 2, paidThisMonthCount: 1, filteredAmount: 147, filteredCollected: 49, years: [2026] };
const okInvoices = (items: unknown[]) => ({ ok: true, total: items.length, limit: 100, offset: 0, items, summary: invoiceSummary });
const overdueRow = {
  id: 'i1', company_id: 'c-money', company_name: 'Schuldet GmbH', status: 'open', due_date: '2026-11-01', amount: 49,
  invoice_month: 10, invoice_year: 2026, invoice_number: 'INV-2026-0001',
};

const OWNER = ['companies.read', 'business.read', 'billing.manage', 'codes.manage', 'pricing.manage', 'audit.read'];
const READ_ONLY = ['companies.read', 'business.read', 'settings.read', 'metrics.read', 'audit.read'];

beforeEach(() => {
  world.capabilities = OWNER;
  world.companies = FIXTURE();
  world.companiesKnown = true;
  world.fetchInvoices.mockReset().mockImplementation(async (args: { status: string }) =>
    okInvoices(args.status === 'open' ? [overdueRow] : []));
  world.fetchSubscriptions.mockReset().mockResolvedValue({ ok: true, total: 4, limit: 100, offset: 0, items: [], summary: { activeCount: 4, activeByPlan: {} } });
  world.showToast.mockReset();
});

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(MemoryRouter, null, createElement(SuperAdminDashboard))); });
  await act(async () => { await Promise.resolve(); });
  return tree;
}

const strings = (node: ReactTestInstance | ReactTestRenderer): string => {
  const out: string[] = [];
  const walk = (n: unknown): void => {
    if (typeof n === 'string' || typeof n === 'number') { out.push(String(n)); return; }
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (n && typeof n === 'object' && 'children' in n) walk((n as { children: unknown }).children);
  };
  walk('toJSON' in node ? node.toJSON() : node);
  return out.join(' | ');
};
const card = (tree: ReactTestRenderer, id: string) =>
  tree.root.findAll(node => node.type === 'article' && node.props['data-testid'] === id)[0];
const count = (article: ReactTestInstance) =>
  strings(article.findAll(node => node.type === 'p' && String(node.props.className).includes('text-3xl'))[0]);
const links = (article: ReactTestInstance) =>
  article.findAll(node => node.type === 'a').map(link => link.props.href as string);

describe('the panel home', () => {
  it('draws the queue: each card counts its rule and links to the page that handles it', async () => {
    const tree = await render();
    expect(count(card(tree, 'queue-approvals'))).toBe('1');
    expect(strings(card(tree, 'queue-approvals'))).toContain('Wartet GmbH');
    expect(links(card(tree, 'queue-approvals'))).toContain('/admin/freigaben');

    expect(count(card(tree, 'queue-ending'))).toBe('1');
    expect(strings(card(tree, 'queue-ending'))).toContain('Endet Bald GmbH');

    expect(count(card(tree, 'queue-unsubscribed'))).toBe('1');
    expect(strings(card(tree, 'queue-unsubscribed'))).toContain('Abgelaufen GmbH');

    const hints = strings(card(tree, 'queue-hints'));
    expect(hints).toContain('Gesperrt GmbH');
    // The pending company has a card of its own, so it is not repeated as a hint.
    expect(hints).not.toContain('Wartet GmbH');

    // A company row's name opens the company page.
    expect(links(card(tree, 'queue-approvals')).some(href => /^\/admin\/companies\/c\d+$/.test(href))).toBe(true);
  });

  it('draws the money card for billing.manage, with the summary\'s count and its six figures', async () => {
    const tree = await render();
    const money = card(tree, 'queue-overdue');
    expect(money).toBeDefined();
    expect(count(money)).toBe('2');
    const text = strings(money);
    expect(text).toContain('Schuldet GmbH');
    for (const label of ['sa.subs.kpi.activeSubs', 'sa.subs.kpi.openInvoices', 'sa.subs.kpi.paidThisMonth',
      'sa.subs.invoiceStatus.overdue', 'sa.subs.kpi.expected', 'sa.subs.kpi.collected']) {
      expect(text).toContain(label);
    }
    expect(links(money)).toContain('/admin/companies/c-money?tab=billing');
  });

  it('hides the money card without billing.manage, and never asks for it', async () => {
    world.capabilities = READ_ONLY;
    const tree = await render();
    expect(card(tree, 'queue-overdue')).toBeUndefined();
    expect(world.fetchInvoices).not.toHaveBeenCalled();
    expect(world.fetchSubscriptions).not.toHaveBeenCalled();
    // The company cards stay: they read `companies`, which companies.read reaches.
    expect(card(tree, 'queue-approvals')).toBeDefined();
  });

  it('hides the "open company" action without business.read', async () => {
    world.capabilities = ['companies.read', 'billing.manage'];
    const tree = await render();
    const open = card(tree, 'queue-hints').findAll(node => node.type === 'button' && node.props['aria-label'] === 'sa.dash.openCompany');
    expect(open.length).toBeGreaterThan(0);
    for (const button of open) expect(button.props.hidden).toBe(true);
  });

  it('shows the money card\'s refusal, not a zero, when the read model refuses', async () => {
    world.fetchInvoices.mockResolvedValue({ ok: false, reason: 'not_authorized' });
    const tree = await render();
    const money = card(tree, 'queue-overdue');
    expect(strings(money)).toContain('admin.read.denied');
    expect(count(money)).toBe('–');
    expect(strings(money)).not.toContain('admin.home.overdue.empty');
    expect(strings(money)).not.toContain('sa.subs.kpi.expected');
  });

  it('shows the money card\'s failure, not a zero, when the read throws', async () => {
    world.fetchSubscriptions.mockRejectedValue(new Error('network'));
    const tree = await render();
    const money = card(tree, 'queue-overdue');
    expect(strings(money)).toContain('admin.read.failed');
    expect(count(money)).toBe('–');
    expect(strings(money)).not.toContain('admin.home.overdue.empty');
  });

  it('shows every company card as failed, with no count and no all-clear, when the company list was not read', async () => {
    world.companies = [];
    world.companiesKnown = false;
    world.capabilities = READ_ONLY;
    const tree = await render();
    for (const id of ['queue-approvals', 'queue-ending', 'queue-unsubscribed', 'queue-hints']) {
      const article = card(tree, id);
      expect(strings(article), id).toContain('admin.read.failedTitle');
      expect(count(article), id).toBe('–');
      expect(strings(article), id).not.toMatch(/admin\.home\.\w+\.empty/);
    }
    // No platform figures over an unread list either.
    expect(strings(tree)).not.toContain('admin.home.figures');
  });

  it('control: a list that was read and is empty says so in words, with a zero', async () => {
    world.companies = [];
    const tree = await render();
    expect(count(card(tree, 'queue-approvals'))).toBe('0');
    expect(strings(card(tree, 'queue-approvals'))).toContain('admin.home.approvals.empty');
    expect(strings(card(tree, 'queue-approvals'))).not.toContain('admin.read.failedTitle');
  });
});
