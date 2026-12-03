import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The codes page (panel r1, 02.12.2026): the three code managers that were
 * tabs of the panel's home, on a page of their own. The managers themselves
 * moved byte for byte (design-harness/identity-panel-r1.mjs); this file holds
 * the page around them to what the home did: codes.manage first, the same
 * props, one manager mounted at a time, and a company list that was not read
 * said so rather than drawn as empty.
 */

// Radix Tabs focuses through requestAnimationFrame, which the node environment lacks.
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  companies: [] as unknown[],
  companiesKnown: true,
  loading: false,
  hookCalls: [] as unknown[],
  mounted: [] as { name: string; props: Record<string, unknown> }[],
}));

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (capability: string) => world.capabilities.includes(capability) }),
}));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('../hooks/usePlatformCompanies', () => ({
  usePlatformCompanies: (options: unknown) => {
    world.hookCalls.push(options);
    return { companies: world.companies, companiesKnown: world.companiesKnown, loading: world.loading };
  },
}));
const marker = (name: string) => (props: Record<string, unknown>) => {
  world.mounted.push({ name, props });
  return `MARKER-${name}`;
};
vi.mock('../components/ActivationCodesManagement', () => ({ default: marker('activation') }));
vi.mock('../components/DiscountCodesManagement', () => ({ default: marker('discounts') }));
vi.mock('../components/ReferralCodesManagement', () => ({ default: marker('referrals') }));

const { default: PlatformCodesPage } = await import('./PlatformCodesPage');

beforeEach(() => {
  world.capabilities = ['companies.read', 'codes.manage'];
  world.companies = [{ id: 'c1', name: 'Firma 1' }];
  world.companiesKnown = true;
  world.loading = false;
  world.hookCalls = [];
  world.mounted = [];
});

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(MemoryRouter, null, createElement(PlatformCodesPage))); });
  return tree;
}

const tabs = (tree: ReactTestRenderer) => tree.root.findAll(node => node.type === 'button' && node.props.role === 'tab');

describe('the codes page', () => {
  it('opens on the activation codes, with the three tabs the home had', async () => {
    const tree = await render();
    expect(tabs(tree).map(textOf)).toEqual(['Aktivierungscodes', 'Rabattcodes', 'Empfehlungscodes']);
    const text = textOf(tree.root);
    expect(text).toContain('MARKER-activation');
    expect(text).not.toContain('MARKER-discounts');
    expect(text).not.toContain('MARKER-referrals');
    // The same props the home passed: the company list, read without the counts.
    expect(world.mounted[0]).toEqual({ name: 'activation', props: { companies: world.companies } });
    expect(world.hookCalls[0]).toEqual({ readCountsOnOpen: false });
  });

  it('mounts one manager at a time, each when its tab is chosen', async () => {
    const tree = await render();
    const choose = async (label: string) => {
      const trigger = tabs(tree).find(node => textOf(node) === label)!;
      await act(async () => { trigger.props.onMouseDown({ button: 0, ctrlKey: false, preventDefault() {} }); });
    };
    await choose('Rabattcodes');
    expect(textOf(tree.root)).toContain('MARKER-discounts');
    expect(textOf(tree.root)).not.toContain('MARKER-activation');
    await choose('Empfehlungscodes');
    expect(textOf(tree.root)).toContain('MARKER-referrals');
    expect(world.mounted[world.mounted.length - 1]).toEqual({ name: 'referrals', props: { companies: world.companies, companiesKnown: true } });
  });

  it('refuses a role without codes.manage before it reads anything', async () => {
    world.capabilities = ['companies.read', 'business.read', 'audit.read'];
    const tree = await render();
    expect(textOf(tree.root)).toContain('Kein Zugriff auf Codes');
    expect(tabs(tree)).toHaveLength(0);
    expect(world.hookCalls).toHaveLength(0);
    expect(world.mounted).toHaveLength(0);
  });

  it('says the company list was not read, and still hands the managers what it knows', async () => {
    world.companies = [];
    world.companiesKnown = false;
    const tree = await render();
    const text = textOf(tree.root);
    expect(text).toContain('Nicht geladen');
    expect(text).toContain('MARKER-activation');
  });

  it('control: a list that was read draws no failure', async () => {
    expect(textOf((await render()).root)).not.toContain('Nicht geladen');
  });
});
