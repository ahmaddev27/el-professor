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
 *
 * Panel r2 (03.12.2026) added:
 *   - one control for a company's state: the Lebenszyklus buttons. The
 *     Betriebsstatus dropdown is gone, and the edit dialog has no status field
 *     and sends `p_status: null`, so saving an archived company's master data
 *     no longer brings it back as inactive;
 *   - "Als Unternehmen öffnen" in the header and the list row only;
 *   - a role with no action on a company gets no Aktionen tab;
 *   - the users tab draws a role and a status as words, never as the code.
 */

// Radix Tabs focuses through requestAnimationFrame, which the node environment lacks.
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  companies: [] as Record<string, unknown>[],
  fetchUsers: vi.fn(),
  mounted: [] as { name: string; props: Record<string, unknown> }[],
  pathname: '',
  rpc: vi.fn(),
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
vi.mock('../lib/platformRpc', () => ({ callPlatformRpc: world.rpc, PlatformRpcError: class extends Error {} }));
vi.mock('../components/ui', async importOriginal => {
  const original = await importOriginal<typeof import('../components/ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // A Radix portal cannot be rendered by react-test-renderer: an open dialog
    // draws its children inline, a closed one nothing.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});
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
vi.mock('../components/CompanyDeletionPreview', () => ({ CompanyDeletionPreview: marker('deletion') }));

const { default: CompaniesPage, EditCompanyModal } = await import('./CompaniesPage');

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
  world.rpc.mockReset();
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
/** A button drawn and not hidden: `hidden` with `[&[hidden]]:hidden` is not drawn. */
const shownButtonsLabelled = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll(node => node.type === 'button' && !node.props.hidden
    && (node.props['aria-label'] === label || textOf(node).includes(label)));
const READ_ONLY = ['companies.read', 'business.read', 'audit.read'];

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

  it('opens the company from the header alone: the Übersicht card names why, and offers no second button', async () => {
    const tree = await open(`/admin/companies/${COMPANY_ID}`);
    expect(buttonsNamed(tree, 'Als Unternehmen öffnen')).toHaveLength(1);
    expect(buttonsNamed(tree, 'Kontext öffnen')).toHaveLength(0);
    expect(textOf(tree.root)).toContain('Daten des Unternehmens');
  });

  it('says a role without business.read may not open one, and draws no button for it', async () => {
    world.capabilities = ['companies.read', 'billing.manage', 'audit.read'];
    const tree = await open(`/admin/companies/${COMPANY_ID}`);
    expect(buttonsNamed(tree, 'Als Unternehmen öffnen')).toHaveLength(0);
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

  it('draws a user\'s role and status as words, never as the stored code', async () => {
    world.fetchUsers.mockResolvedValue({
      ok: true, total: 2, limit: 100, offset: 0,
      items: [
        { user_id: 'u1', email: 'admin@example.com', full_name: 'A. Admin', role: 'admin', status: 'active', created_at: '2026-10-01T00:00:00Z' },
        { user_id: 'u2', email: 'editor@example.com', full_name: 'E. Editor', role: 'editor', status: 'pending_invite', created_at: '2026-10-01T00:00:00Z' },
      ],
    });
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=users`);
    // An element whose whole text is the word, and none whose whole text is the code.
    const exactly = (text: string) => tree.root.findAll(node => typeof node.type === 'string' && textOf(node) === text);
    for (const word of ['Administrator', 'Editor', 'Aktiv']) expect(exactly(word).length, word).toBeGreaterThan(0);
    for (const code of ['admin', 'active', 'pending_invite', 'editor']) expect(exactly(code), code).toHaveLength(0);
  });

  it('draws the lifecycle and the danger zone only for a role that may use them', async () => {
    const owner = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    expect(selected(owner)).toEqual(['Aktionen']);
    expect(textOf(owner.root)).toContain('Lebenszyklus');
    expect(textOf(owner.root)).toContain('Stammdaten bearbeiten');
    const ownerDanger = owner.root.findAll(node => node.type === 'div' && String(node.props.className).includes('[&[hidden]]:hidden') && textOf(node).includes('Gefahrenzone'));
    expect(ownerDanger.map(node => node.props.hidden)).toEqual([false]);
  });

  it('gives a role with no action on a company no Aktionen tab, and ?tab=actions opens the overview', async () => {
    world.capabilities = READ_ONLY;
    const readOnly = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    expect(tabs(readOnly).map(textOf)).toEqual(['Übersicht', 'Abo & Rechnungen', 'Benutzer', 'Module', 'Protokoll']);
    expect(selected(readOnly)).toEqual(['Übersicht']);
    const text = textOf(readOnly.root);
    for (const absent of ['Lebenszyklus', 'Gefahrenzone', 'Stammdaten bearbeiten']) expect(text).not.toContain(absent);
  });

  it('keeps one control for the state: the Lebenszyklus buttons, with no Betriebsstatus and no open row', async () => {
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    const text = textOf(tree.root);
    expect(text).not.toContain('Betriebsstatus');
    // The old Aktionen row was titled exactly "Unternehmen öffnen".
    expect(tree.root.findAll(node => typeof node.type === 'string' && textOf(node) === 'Unternehmen öffnen')).toHaveLength(0);
    expect(tree.root.findAll(node => node.type === 'select')).toHaveLength(0);
    // An active company is suspended or archived from here, and nothing else changes its state.
    expect(buttonsNamed(tree, 'Sperren')).toHaveLength(1);
    // The header's open button is the only one on the page.
    expect(buttonsNamed(tree, 'Als Unternehmen öffnen')).toHaveLength(1);
  });

  it('edits the master data with no status field, and the save leaves the status alone (p_status null)', async () => {
    world.capabilities = OWNER;
    world.companies = [company({ status: 'suspended' })];
    world.rpc.mockResolvedValue({ success: true, company: company({ status: 'suspended' }) });
    const tree = await open(`/admin/companies/${COMPANY_ID}?tab=actions`);
    const edit = buttonsNamed(tree, 'Bearbeiten');
    expect(edit).toHaveLength(1);
    await act(async () => { edit[0].props.onClick(); });
    expect(textOf(tree.root)).toContain('Muster Taxi GmbH bearbeiten');
    const form = tree.root.find(node => node.type === 'form');
    expect(form.findAll(node => node.type === 'select')).toHaveLength(0);
    expect(textOf(form)).not.toContain('Status');
    await act(async () => { await form.props.onSubmit({ preventDefault() {} }); });
    expect(world.rpc).toHaveBeenCalledTimes(1);
    const [fn, args] = world.rpc.mock.calls[0];
    expect(fn).toBe('platform_company_update');
    expect(args).toMatchObject({ p_company_id: COMPANY_ID, p_name: 'Muster Taxi GmbH', p_status: null });
  });

  it('goes back to the list for an id the list does not hold', async () => {
    await open('/admin/companies/00000000-0000-4000-8000-00000000dead?tab=billing');
    expect(world.pathname).toBe('/admin/companies');
  });
});

describe('the edit dialog for an archived company', () => {
  it('has no status field, and its save sends p_status null rather than coercing archived to inactive', async () => {
    world.rpc.mockResolvedValue({ success: true, company: company({ status: 'archived' }) });
    const onUpdated = vi.fn();
    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = create(createElement(EditCompanyModal, {
        company: company({ status: 'archived' }) as never, onClose: vi.fn(), onUpdated,
      }));
    });
    const form = tree.root.find(node => node.type === 'form');
    expect(form.findAll(node => node.type === 'select')).toHaveLength(0);
    expect(textOf(form)).not.toContain('Status');
    await act(async () => { await form.props.onSubmit({ preventDefault() {} }); });
    expect(world.rpc.mock.calls[0][1]).toMatchObject({ p_status: null });
    expect(world.rpc.mock.calls[0][1]).not.toMatchObject({ p_status: 'inactive' });
    expect(onUpdated).toHaveBeenCalledTimes(1);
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

  it('draws a row\'s edit and open only for the role that may use them', async () => {
    const owner = await open('/admin/companies');
    expect(buttonsNamed(owner, 'Unternehmen erstellen')).toHaveLength(1);
    expect(shownButtonsLabelled(owner, 'Bearbeiten')).toHaveLength(1);
    expect(shownButtonsLabelled(owner, 'Als Unternehmen öffnen')).toHaveLength(1);

    world.capabilities = ['companies.read', 'audit.read'];
    const reader = await open('/admin/companies');
    expect(shownButtonsLabelled(reader, 'Bearbeiten')).toHaveLength(0);
    expect(shownButtonsLabelled(reader, 'Als Unternehmen öffnen')).toHaveLength(0);
    // Creating a company is a lifecycle act too.
    expect(buttonsNamed(reader, 'Unternehmen erstellen')).toHaveLength(0);
  });

  it('keeps a row on one line below sm: the status moves into the first cell', async () => {
    const tree = await open('/admin/companies');
    const statusHeader = tree.root.findAll(node => node.type === 'th' && textOf(node) === 'Status');
    expect(statusHeader).toHaveLength(1);
    expect(String(statusHeader[0].props.className)).toContain('hidden sm:table-cell');
    const firstCell = tree.root.findAll(node => node.type === 'td')[0];
    const narrowStatus = firstCell.findAll(node => String(node.props.className ?? '').includes('sm:hidden'));
    expect(narrowStatus.length).toBeGreaterThan(0);
    expect(textOf(narrowStatus[0])).toContain('Aktiv');
  });
});
