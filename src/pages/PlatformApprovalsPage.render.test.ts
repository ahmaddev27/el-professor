import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Freigaben after panel r2 (03.12.2026): approval decisions only.
 *
 *   - Freischalten and Ablehnen for a pending company, and Freischalten for a
 *     rejected one, drawn only for a role holding companies.lifecycle;
 *   - no Sperren, no Reaktivieren and no "Unternehmen öffnen" here: a
 *     company's state changes on its own page's Aktionen tab, and it is opened
 *     from that page's header or the company list;
 *   - each row's name links to the company page;
 *   - "Keine ausstehenden Anfragen" only after a read that succeeded: a failed
 *     read shows the Alert alone.
 */

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  companies: [] as Record<string, unknown>[],
  companiesKnown: true,
  rpc: vi.fn(),
}));

vi.mock('../hooks/usePlatformCompanies', () => ({
  usePlatformCompanies: () => ({
    companies: world.companies, companiesKnown: world.companiesKnown,
    kpis: null, loading: false, refreshing: false, load: vi.fn(),
  }),
}));
vi.mock('../lib/platformRpc', () => ({ callPlatformRpc: world.rpc }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (capability: string) => world.capabilities.includes(capability) }),
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('../components/ui', async importOriginal => {
  const original = await importOriginal<typeof import('../components/ui')>();
  // The reject dialog stays closed in every case here; a Radix portal cannot be drawn.
  return { ...original, Dialog: () => null };
});

const { default: PlatformApprovalsPage } = await import('./PlatformApprovalsPage');

const row = (id: string, over: Record<string, unknown>) => ({
  id, name: `Beispiel ${id} GmbH`, slug: `beispiel-${id}`, status: 'active', approval_status: 'approved',
  plan: 'basic', billing_cycle: 'monthly', subscription_car_limit: 2, subscription_status: 'active',
  subscription_expires_at: null, created_at: '2026-10-01T00:00:00Z', referral_code_used: null,
  ...over,
});
const PENDING = row('a', { approval_status: 'pending' });
const REJECTED = row('b', { approval_status: 'rejected' });
const SUSPENDED = row('c', { status: 'suspended' });
const APPROVED = row('d', {});

beforeEach(() => {
  world.capabilities = ['companies.read', 'companies.lifecycle'];
  world.companies = [PENDING, REJECTED, SUSPENDED, APPROVED];
  world.companiesKnown = true;
  world.rpc.mockReset().mockResolvedValue({ success: true });
});

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(MemoryRouter, null, createElement(PlatformApprovalsPage)));
  });
  return tree;
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const buttonsNamed = (tree: ReactTestRenderer, label: string) =>
  tree.root.findAll(node => node.type === 'button' && textOf(node).trim() === label);

describe('Freigaben', () => {
  it('offers Freischalten and Ablehnen for a pending company, and Freischalten for a rejected one', async () => {
    const tree = await render();
    // Pending: the queue's pair and the table's Freischalten. Rejected: the table's Freischalten.
    expect(buttonsNamed(tree, 'Ablehnen')).toHaveLength(1);
    expect(buttonsNamed(tree, 'Freischalten')).toHaveLength(3);
    const rejectedRow = tree.root.find(node => node.type === 'tr' && textOf(node).includes(String(REJECTED.name)));
    const approve = rejectedRow.findAll(node => node.type === 'button' && textOf(node).trim() === 'Freischalten');
    expect(approve).toHaveLength(1);
    await act(async () => { approve[0].props.onClick(); });
    expect(world.rpc).toHaveBeenCalledWith('platform_company_set_approval', { p_company_id: 'b', p_decision: 'approve' });
  });

  it('draws no Sperren, no Reaktivieren and no open button: those are the company page\'s', async () => {
    const tree = await render();
    for (const label of ['Sperren', 'Reaktivieren', 'Unternehmen öffnen', 'Als Unternehmen öffnen']) {
      expect(buttonsNamed(tree, label), label).toHaveLength(0);
    }
    expect(world.rpc).not.toHaveBeenCalled();
    // Still: the suspended company reads as suspended, and every row links to its page.
    expect(textOf(tree.root)).toContain('Gesperrt');
    for (const company of [PENDING, REJECTED, SUSPENDED, APPROVED]) {
      expect(tree.root.findAll(node => node.type === 'a' && node.props.href === `/admin/companies/${company.id}`).length, String(company.id))
        .toBeGreaterThan(0);
    }
  });

  it('draws no decision for a role without companies.lifecycle', async () => {
    world.capabilities = ['companies.read'];
    const tree = await render();
    expect(buttonsNamed(tree, 'Freischalten')).toHaveLength(0);
    expect(buttonsNamed(tree, 'Ablehnen')).toHaveLength(0);
    expect(textOf(tree.root)).toContain(String(PENDING.name));
  });

  it('says "no open requests" only after a read that succeeded', async () => {
    world.companies = [APPROVED];
    const read = textOf((await render()).root);
    expect(read).toContain('Keine ausstehenden Anfragen');
    expect(read).not.toContain('Nicht geladen');

    world.companiesKnown = false;
    world.companies = [];
    const failed = textOf((await render()).root);
    expect(failed).toContain('Nicht geladen');
    expect(failed).not.toContain('Keine ausstehenden Anfragen');
  });

  it('keeps a list read earlier under the failure Alert, without the "no open requests" claim', async () => {
    world.companiesKnown = false;
    world.companies = [APPROVED];
    const text = textOf((await render()).root);
    expect(text).toContain('Nicht geladen');
    expect(text).toContain(String(APPROVED.name));
    expect(text).not.toContain('Keine ausstehenden Anfragen');
  });
});
