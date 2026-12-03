import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle, textOf } from '../../test-utils/tree';

/**
 * The company page's "Reidey & Uber" card, rendered (panel phase 2). What this
 * file holds it to:
 *
 *   1. It asks business.read. A role without it (billing) sees no card and the
 *      page never asks, so opening the company writes no `denied` row.
 *   2. A refused or failed read says so; it never draws the facts of a
 *      company with nothing to report.
 *   3. A part the company is not in reads as that, in words: no connection
 *      row is a company that is not approved and active, no pull row one with
 *      no credential, no history row one with no rebuild open. An unknown
 *      count is a dash, never a zero.
 */

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  fetchCompanyOperations: vi.fn(),
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../../lib/supabase', () => ({ supabase: {} }));
vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (capability: string) => world.capabilities.includes(capability) }),
}));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('./UberPullPauseButton', () => ({
  default: ({ paused }: { paused: boolean }) => createElement('span', { 'data-testid': 'pause-button', 'data-paused': String(paused) }),
}));
vi.mock('../../lib/platformOperationsClient', () => ({ fetchCompanyOperations: world.fetchCompanyOperations }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: CompanyOperationsCard } = await import('./CompanyOperationsCard');

async function mount(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(CompanyOperationsCard, { companyId: 'c1' })); });
  await settle();
  return tree;
}

const OPERATIONS = () => ({
  ok: true,
  companyId: 'c1',
  days: 7,
  connection: {
    company_id: 'c1', company_name: 'Firma', connected: true, connected_since: '2026-10-01T08:00:00Z',
    last_pull_at: '2026-12-03T05:10:00Z', last_pull_outcome: 'imported_with_gap',
  },
  uberPull: {
    company_id: 'c1', company_name: 'Firma', paused: false, last_success_day: '2026-12-01',
    days_failed: 1, days_with_gap: 2, unlinked_count: 3, pending_links: null,
  },
  history: {
    company_id: 'c1', company_name: 'Firma', state: 'wait_approval', since: '2026-11-30T06:00:00Z',
    weeks_total: 40, weeks_applied: 0, days_incomplete: 2, hand_copy_groups: 0,
  },
});

beforeEach(() => {
  world.capabilities = ['companies.read', 'business.read'];
  world.fetchCompanyOperations.mockReset().mockImplementation(async () => OPERATIONS());
});

describe('the company\'s Reidey & Uber card', () => {
  it('asks once for this company and draws its facts', async () => {
    const text = textOf(await mount());
    expect(world.fetchCompanyOperations).toHaveBeenCalledTimes(1);
    expect(world.fetchCompanyOperations).toHaveBeenCalledWith('c1');
    expect(text).toContain('admin.ops.card.connectedSince');
    expect(text).toContain('settings.uberPull.outcome.imported_with_gap');
    expect(text).toContain('admin.ops.card.running');
    expect(text).toContain('01.12.2026');
    expect(text).toContain('admin.ops.card.days({"days":7})');
    expect(text).toContain('admin.ops.pullDays({"failed":1,"gap":2})');
    expect(text).toContain('admin.ops.history.state.wait_approval');
    expect(text).toContain('"applied":0,"total":40,"incomplete":2,"copies":0');
  });

  it('draws an unknown count as a dash, never a zero', async () => {
    const text = textOf(await mount());
    expect(text).toContain('admin.ops.openLinks({"unlinked":3,"pending":"–"})');
  });

  it('is drawn for read_only, which holds business.read', async () => {
    world.capabilities = ['companies.read', 'business.read', 'settings.read', 'audit.read'];
    const tree = await mount();
    expect(tree.root.findAll(node => node.props['data-testid'] === 'company-operations')).toHaveLength(1);
  });

  it('is not drawn for a role without business.read, and never asks', async () => {
    world.capabilities = ['companies.read', 'billing.manage'];
    const tree = await mount();
    expect(tree.toJSON()).toBeNull();
    expect(world.fetchCompanyOperations).not.toHaveBeenCalled();
  });

  it('says the read was refused, and draws no facts', async () => {
    world.fetchCompanyOperations.mockResolvedValue({ ok: false, reason: 'not_authorized' });
    const text = textOf(await mount());
    expect(text).toContain('admin.read.failedTitle');
    expect(text).toContain('admin.read.denied');
    expect(text).not.toContain('admin.ops.card.connection');
    expect(text).not.toContain('admin.ops.card.notConnected');
  });

  it('says the read failed when it throws', async () => {
    world.fetchCompanyOperations.mockRejectedValue(new Error('network'));
    const text = textOf(await mount());
    expect(text).toContain('admin.read.failed');
    expect(text).not.toContain('admin.ops.card.lastPull');
  });

  it('names each part the company is not in, in words', async () => {
    world.fetchCompanyOperations.mockResolvedValue({ ...OPERATIONS(), connection: null, uberPull: null, history: null });
    const text = textOf(await mount());
    expect(text).toContain('admin.ops.card.notOperational');
    expect(text).toContain('admin.ops.card.noPull');
    expect(text).toContain('admin.ops.card.noCredential');
    expect(text).toContain('admin.ops.card.historyNone');
    // No pull figures for a company the pull does not reach.
    expect(text).not.toContain('admin.ops.pullDays');
    expect(text).not.toContain('admin.ops.card.lastSuccess');
  });

  it('names a run still open, and shows an outcome this build does not know as its code', async () => {
    const open = OPERATIONS();
    open.connection.last_pull_outcome = null as unknown as string;
    world.fetchCompanyOperations.mockResolvedValue(open);
    expect(textOf(await mount())).toContain('settings.uberPull.outcome.open');

    const unknown = OPERATIONS();
    unknown.connection.last_pull_outcome = 'something_new';
    world.fetchCompanyOperations.mockResolvedValue(unknown);
    expect(textOf(await mount())).toContain('something_new');
  });

  it('draws the pause button beside the badge when there is a pull row, and not without one', async () => {
    const tree = await mount();
    expect(tree.root.findAll(n => n.props['data-testid'] === 'pause-button')).toHaveLength(1);
    world.fetchCompanyOperations.mockResolvedValue({ ...OPERATIONS(), uberPull: null });
    const none = await mount();
    expect(none.root.findAll(n => n.props['data-testid'] === 'pause-button')).toHaveLength(0);
  });
});
