import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The tariff card on a company's Abo & Rechnungen tab (panel r2, 03.12.2026).
 *
 *   - Hide, don't disable: a role without billing.manage reads the plan, the
 *     cycle and the stated car count as words, with no greyed select, no
 *     number field and no "Abo manuell bearbeiten" button; billing.manage gets
 *     the three controls and the button.
 *   - The car figure is the stated count, plainly ("9 Fahrzeuge angegeben").
 *     No plan carries a vehicle limit since 20261026110000, so the old
 *     "Fahrzeug-Kontingent des Tarifs (kein Limit)" label and its "–/9" pair
 *     are gone.
 *   - The invoice quotes are an audited read and are asked only for
 *     billing.manage.
 */

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  language: 'de' as 'de' | 'ar',
  fetchInvoiceQuotes: vi.fn(),
}));

vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (capability: string) => world.capabilities.includes(capability) }),
}));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../contexts/AppConfigContext', async () => {
  const { SEED_PRICE_BOOK } = await import('../../lib/appConfigSeed');
  return { useAppConfig: () => ({ priceBook: SEED_PRICE_BOOK }) };
});
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate } = await import('../../i18n');
  const values = {
    de: { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) },
    ar: { language: 'ar', t: (key: never, vars?: never) => translate('ar', key, vars) },
  };
  return { useTranslation: () => values[world.language] };
});
vi.mock('../../lib/platformRpc', () => ({ callPlatformRpc: vi.fn() }));
vi.mock('../../lib/platformBillingClient', () => ({ fetchInvoiceQuotes: world.fetchInvoiceQuotes }));
vi.mock('../ManualSubscriptionModal', () => ({ default: () => null }));

const { default: CompanyTariffCard } = await import('./CompanyTariffCard');

const COMPANY = {
  id: 'c1', name: 'Beispiel Taxi GmbH', plan: 'advanced', billing_cycle: 'yearly',
  subscription_car_limit: 9, counts_known: false, active_car_count: 0,
} as never;

beforeEach(() => {
  world.fetchInvoiceQuotes.mockReset().mockResolvedValue([]);
  world.language = 'de';
});

async function render(company: never = COMPANY): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(CompanyTariffCard, { company, load: vi.fn() })); });
  return tree;
}
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const shown = (tree: ReactTestRenderer, type: string) =>
  tree.root.findAll(node => node.type === type && !node.props.hidden);
const manualButton = (tree: ReactTestRenderer) =>
  shown(tree, 'button').filter(node => textOf(node).includes('Abo manuell bearbeiten'));

describe('CompanyTariffCard', () => {
  it('reads as words for a role without billing.manage, with no control and no quote read', async () => {
    world.capabilities = ['companies.read', 'business.read'];
    const tree = await render();
    expect(tree.root.findAll(node => node.type === 'select')).toHaveLength(0);
    expect(tree.root.findAll(node => node.type === 'input')).toHaveLength(0);
    expect(manualButton(tree)).toHaveLength(0);
    const text = textOf(tree.root);
    expect(text).toContain('Advanced');
    expect(text).toContain('Jährlich');
    expect(text).toContain('9 Fahrzeuge angegeben');
    expect(world.fetchInvoiceQuotes).not.toHaveBeenCalled();
  });

  it('gives billing.manage the plan and cycle selects, the car field and the manual button', async () => {
    world.capabilities = ['companies.read', 'billing.manage'];
    const tree = await render();
    expect(tree.root.findAll(node => node.type === 'select')).toHaveLength(2);
    const inputs = tree.root.findAll(node => node.type === 'input');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].props.defaultValue).toBe(9);
    expect(manualButton(tree)).toHaveLength(1);
    expect(world.fetchInvoiceQuotes).toHaveBeenCalledTimes(1);
  });

  it('prints no quota: no "kein Limit" label and no "–/9" pair, for either role', async () => {
    for (const capabilities of [['companies.read'], ['companies.read', 'billing.manage']]) {
      world.capabilities = capabilities;
      const text = textOf((await render()).root);
      expect(text).not.toContain('Kontingent');
      expect(text).not.toContain('kein Limit');
      expect(text).not.toMatch(/–\s*\/\s*9/);
    }
  });

  it('draws each price as a left-to-right island in Arabic, "119,00 €" and never "€ 119,00"', async () => {
    // In a right-to-left line the no-break space and the euro sign after a
    // number are neutrals the paragraph claims, so the sign lands on the
    // digits' left (item 13, measured in the harness). The figure keeps the
    // German text; the wrapper is what keeps it in order.
    world.language = 'ar';
    // The price needs the quotes read (billing.manage) and counted cars;
    // otherwise the card draws a dash rather than a guess.
    world.capabilities = ['companies.read', 'billing.manage'];
    const tree = await render({ ...(COMPANY as object), counts_known: true, active_car_count: 9 } as never);
    const islands = tree.root.findAll(node => node.type === 'bdi' && node.props.dir === 'ltr');
    const prices = islands.map(textOf).filter(text => text.includes('€'));
    expect(prices.length).toBeGreaterThanOrEqual(2);
    for (const price of prices) expect(price).toMatch(/^[0-9.,]+\s€$/);
    // The Arabic suffix stays outside the island, so it reads right to left.
    for (const island of islands) expect(textOf(island)).not.toMatch(/[\u0600-\u06FF]/);
  });
});
