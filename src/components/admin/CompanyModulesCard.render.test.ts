import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { settle } from '../../test-utils/tree';
import type { FakeCall } from '../../test-utils/fakeSupabase';
import { MODULE_DEFINITIONS } from '../../lib/companyModules';

/**
 * The Module tab of a company page (panel r2, 03.12.2026): hide, don't
 * disable. A role without companies.lifecycle (`canEdit` false) gets no
 * checkbox it cannot tick — each lockable module carries a mark instead, and
 * its line says the state in words — and a label points at no control.
 * companies.lifecycle gets one checkbox per lockable module.
 */

vi.mock('../../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../../test-utils/fakeSupabase');
  const fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'companies') return { data: [{ plan: 'premium', subscription_car_limit: 5 }], error: null };
    return { data: [], error: null };
  });
  return { supabase: fake.client };
});
vi.mock('../../lib/platformRpc', () => ({ callPlatformRpc: vi.fn() }));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../contexts/AppConfigContext', async () => {
  const { SEED_PLAN_FEATURES } = await import('../../lib/appConfigSeed');
  return { useAppConfig: () => ({ planFeatures: SEED_PLAN_FEATURES }) };
});
vi.mock('../../contexts/LanguageContext', () => {
  const value = { language: 'de', t: (key: string) => key, tPlural: (k: { one: string }) => k.one };
  return { useTranslation: () => value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { default: CompanyModulesCard } = await import('./CompanyModulesCard');

async function render(canEdit: boolean): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(CompanyModulesCard, { companyId: 'c1', canEdit })); });
  await settle();
  return tree;
}
const checkboxes = (tree: ReactTestRenderer) =>
  tree.root.findAll(node => node.type === 'input' && node.props.type === 'checkbox');
const lockable = MODULE_DEFINITIONS.filter(definition => definition.lockable).length;

describe('CompanyModulesCard', () => {
  it('draws no checkbox for a role that may not change a module, and no label pointing at one', async () => {
    const tree = await render(false);
    expect(checkboxes(tree)).toHaveLength(0);
    expect(tree.root.findAll(node => node.type === 'label' && node.props.htmlFor)).toHaveLength(0);
    // The modules are still listed: a mark per lockable module.
    expect(tree.root.findAll(node => typeof node.type !== 'string'
      && /CheckCircle2|MinusCircle|CircleCheck|CircleMinus/.test(String((node.type as { displayName?: string }).displayName ?? ''))).length)
      .toBe(lockable);
  });

  it('control: companies.lifecycle gets one enabled checkbox per lockable module', async () => {
    const tree = await render(true);
    const boxes = checkboxes(tree);
    expect(lockable).toBeGreaterThan(0);
    expect(boxes).toHaveLength(lockable);
    for (const box of boxes) expect(box.props.disabled).toBe(false);
  });
});
