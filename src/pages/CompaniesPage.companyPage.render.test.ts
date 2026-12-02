import { createElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * One company, whole (panel r1, 02.12.2026): /admin/companies/:companyId,
 * with six tabs — Übersicht, Abo & Rechnungen, Benutzer, Module, Protokoll,
 * Aktionen. Until then every action on a company was a dialog opened from a
 * row of the list. What this file holds the page to:
 *
 *   - the address names the company and the tab (`?tab=`), so a reload or a
 *     link from the home opens the same place, and an id the list does not
 *     hold goes back to the list rather than drawing an empty page;
 *   - a tab mounts when it is first opened (the Abo and Protokoll tabs write
 *     an audit row per read) and stays mounted afterwards;
 *   - a tab whose data needs an open context says so and offers one, and
 *     draws no figure it cannot read;
 *   - capability-gated actions are not drawn for a role without them;
 *   - the list keeps its rows, and a row's name links to the page.
 */

// Radix Tabs focuses through requestAnimationFrame, which the node environment lacks.
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  companies: [] as Record<string, unknown>[],
  fetchUsers: vi.fn(),
  mounted: [] as { name: string; props: Record<string, unknown> }[],
  pathname: '',
  search: '',
}));

vi.mock('../lib/supabase', () => ({
  supabase: {
    from: () => ({ select: () => ({ order: async () => ({ data: world.companies, error: null }) }) }),
  },
}));
vi.mock('../lib/platformDirectoryClient', () => ({
  fetchCompanies: async () => ({ ok: true, total: 0, limit: 100, offset: 0, items: [] }),
  fetchUsers: world.fetchUsers,
}));
vi.mock('../lib/platformRpc', () => ({ callPlatformRpc: vi.fn(), PlatformRpcError: class extends Error {} }));
vi.mock('../lib/supportSessionClient', () => ({ fetchPlatformAccess: vi.fn(), openCompanyContext: vi.fn() }));
vi.mock('../lib/companyWriteSession', () => ({ withCompanyWriteSession: vi.fn() }));
vi.mock('../lib/panelExports', () => ({ buildCompaniesExport: vi.fn() }));
vi.mock('../contexts/ExportPickerContext', () => ({ useColumnPickerExport: () => ({ table: vi.fn() }) }));
vi.mock('../hooks/useExportChrome', () => ({ useExportChrome: () => ({}) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isSuperAdmin: true }) }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({
    openCompany: vi.fn(), closeCompany: vi.fn(), reloadPlatformAccess: vi.fn(),
    platformCan: (capability: string) => world.capabilities.includes(capability),
  }),
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate, translatePlural } = await import('../i18n');
  const value = {
    language: 'de',
    t: (key: never, vars?: never) => translate('de', key, vars),
    tPlural: (keys: never, count: number, vars?: never) => translatePlural('de', keys, count, vars),
  };
  return { useTranslation: () => value };
});
const marker = (name: string) => (props: Record<string, unknown>) => {
  world.mounted.push({ name, props });
  return `MARKER-${name}`;
};
vi.mock('../components/admin/CompanyModulesCard', () => ({ default: marker('modules') }));
vi.mock('../components/admin/CompanyTariffCard', () => ({ default: marker('tariff') }));
vi.mock('../components/admin/CompanyBillingTab', () => ({ default: marker('billing') }));
vi.mock('../components/admin/CompanyAuditTab', () => ({ default: marker('audit') }));
vi.mock('../components/admin/CompanyStatusControl', () => ({ default: marker('status') }));
vi.mock('../components/CompanyDeletionPreview', () => ({ CompanyDeletionPreview: marker('deletion') }));

const { default: CompaniesPage } = await import('./CompaniesPage');

const COMPANY_ID = '7f1c0000-0000-4000-8000-000000000001';
const company = (over: Record<string, unknown> = {}) => ({
  id: COMPANY_ID, name: 'Muster Taxi GmbH', slug: 'muster-taxi', status: 'active', approval_status: 'approved',
  plan: 'advanced', billing_cycle: 'monthly', subscription_car_limit: 4, subscription_status: 'active',
  subscription_expires_at: null, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
  email: null, phone: null, city: null, address: null, postal_code: null, country: null, legal_name: null,
  referral_code_used: null,
  ...over,
});

const OWNER = [
  'companies.read', 'business.read', 'support.session', 'company_users.manage', 'companies.lifecycle',
  'companies.hard_delete', 'billing.manage', 'audit.read',
];

beforeEach(() => {
  world.capabilities = OWNER;
  world.companies = [company()];
  world.fetchUsers.mockReset().mockResolvedValue({
    ok: true, total: 1, limit: 100, offset: 0,
    items: [{ user_id: 'u1', email: 'admin@example.com', full_name: 'A. Admin', role: 'admin', status: 'active', created_at: '2026-10-01T00:00:00Z' }],
  });
  world.mounted = [];
});

function Spy() {
  const location = useLocation();
  world.pathname = location.pathname;
  world.search = location.search;
  return null;
}

async function open(url: string): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(MemoryRouter, { initialEntries: [url] },
      createElement(Routes, null,
        createElement(Route, { path: '/admin/companies/:companyId?', element: createElement(CompaniesPage) })),
      createElement(Spy)));
  });
  await act(async () => { await Promise.resolve(); });
  return tree;
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const tabs = (tree: ReactTestRenderer) => tree.root.findAll(node => node.type === 'button' && node.props.role === 'tab');
const selected = (tree: ReactTestRenderer) => tabs(tree).filter(node => node.props['aria-selected']).map(textOf);
const mountedNames = () => new Set(world.mounted.map(entry => entry.name));
async function choose(tree: ReactTestRenderer, label: string) {
  const trigger = tabs(tree).find(node => textOf(node) === label)!;
  await act(async () => { trigger.props.onMouseDown({ button: 0, ctrlKey: false, preventDefault() {} }); });
}
const buttonsNamed = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll(node => node.type === 'button' && textOf(node).includes(label));

describe('the company page', () => {
  it('draws the six tabs in order and opens on Übersicht, for no tab and for an unknown one', async () => {
    for (const url of [`/admin/companies/${COMPANY_ID}`, `/admin/companies/${COMPANY_ID}?tab=nonsense`]) {
      const tree = await open(url);
      expect(tabs(tree).map(textOf)).toEqual(['Übersicht', 'Abo & Rechnungen', 'Benutzer', 'Module', 'Protokoll', 'Aktionen']);
      expect(selected(tree), url).toEqual(['Übersicht']);
      expect(textOf(tree.root)).toContain('Muster Taxi GmbH');
    }
  });

  it('opens the tab the address names, and mounts no other tab\'s reads', async () => {
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=billing`);
    expect(selected(tree)).toEqual(['Abo & Rechnungen']);
    expect(mountedNames()).toEqual(new Set(['tariff', 'billing']));
    expect(world.mounted.find(entry => entry.name === 'billing')?.props.companyId).toBe(COMPANY_ID);
  });

  it('keeps the chosen tab in the address, mounts it then, and keeps the earlier one mounted', async () => {
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=billing`);
    await choose(tree, 'Protokoll');
    expect(world.search).toBe('?tab=audit');
    expect(selected(tree)).toEqual(['Protokoll']);
    expect(world.mounted.find(entry => entry.name === 'audit')?.props.companyId).toBe(COMPANY_ID);
    // The billing tab is still in the tree, hidden, so switching back reads nothing again.
    expect(textOf(tree.root)).toContain('MARKER-billing');
    await choose(tree, 'Abo & Rechnungen');
    expect(world.search).toBe('?tab=billing');
    expect(textOf(tree.root).match(/MARKER-billing/g)).toHaveLength(1);
    expect(textOf(tree.root)).toContain('MARKER-audit');
  });

  it('shows the state the list shows: status, approval, plan and subscription', async () => {
    const text = textOf((await open(`/admin/companies/${COMPANY_ID}`)).root);
    for (const label of ['Aktiv', 'Freigeschaltet', 'Advanced', 'unbefristet']) expect(text).toContain(label);
  });

  it('offers to open a context for the company\'s own data, and reads none of it', async () => {
    const tree = await open(`/admin/companies/${COMPANY_ID}`);
    expect(buttonsNamed(tree, 'Kontext öffnen')).toHaveLength(1);
  });

  it('says a role without business.read may not open one, and draws no button for it', async () => {
    world.capabilities = ['companies.read', 'billing.manage', 'audit.read'];
    const tree = await open(`/admin/companies/${COMPANY_ID}`);
    expect(buttonsNamed(tree, 'Kontext öffnen')).toHaveLength(0);
    expect(textOf(tree.root)).toContain('Ihre Rolle darf keinen Kontext öffnen.');
  });

  it('shows the users tab\'s refusal, not "no users", when the directory refuses', async () => {
    world.fetchUsers.mockResolvedValue({ ok: false, reason: 'not_authorized' });
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=users`);
    const text = textOf(tree.root);
    expect(text).toContain('Keine Berechtigung');
    expect(text).not.toContain('Keine Benutzer');
  });

  it('control: a directory that answers lists the user', async () => {
    const text = textOf((await open(`/admin/companies/${COMPANY_ID}?tab=users`)).root);
    expect(text).toContain('admin@example.com');
  });

  it('draws the lifecycle and the danger zone only for a role that may use them', async () => {
    const owner = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    expect(textOf(owner.root)).toContain('Lebenszyklus');
    const ownerDanger = owner.root.findAll(node => node.type === 'div' && String(node.props.className).includes('[&[hidden]]:hidden') && textOf(node).includes('Gefahrenzone'));
    expect(ownerDanger.map(node => node.props.hidden)).toEqual([false]);

    world.capabilities = ['companies.read', 'business.read', 'audit.read'];
    const readOnly = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    expect(textOf(readOnly.root)).not.toContain('Lebenszyklus');
    const danger = readOnly.root.findAll(node => node.type === 'div' && String(node.props.className).includes('[&[hidden]]:hidden') && textOf(node).includes('Gefahrenzone'));
    expect(danger.map(node => node.props.hidden)).toEqual([true]);
  });

  it('goes back to the list for an id the list does not hold', async () => {
    await open('/admin/companies/00000000-0000-4000-8000-00000000dead?tab=billing');
    expect(world.pathname).toBe('/admin/companies');
  });
});

describe('the company list', () => {
  it('keeps its rows, and a row\'s name links to the company page', async () => {
    const tree = await open('/admin/companies');
    const links = tree.root.findAll(node => node.type === 'a' && node.props.href === `/admin/companies/${COMPANY_ID}`);
    expect(links.length).toBeGreaterThan(0);
    expect(textOf(links[0])).toContain('Muster Taxi GmbH');
    // The list is not the company page: none of its six tabs is drawn.
    expect(tabs(tree).map(textOf)).not.toContain('Abo & Rechnungen');
  });
});
