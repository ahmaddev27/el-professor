import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * Fahrzeuge: a company at its stored `subscription_car_limit` adds the car
 * anyway (20261026110000 dropped both caps; the invoice follows the real fleet).
 */

const world = vi.hoisted(() => ({
  showToast: vi.fn(),
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

const CARS = [
  { id: 'c1', kennzeichen: 'XX-AA-1', tuev_gueltig_bis: '2027-05-01', letzte_hu: null, status: 'active' },
  { id: 'c2', kennzeichen: 'XX-AA-2', tuev_gueltig_bis: '2027-05-01', letzte_hu: null, status: 'active' },
];

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  const fake = createFakeSupabase((call: FakeCall) => ({ data: call.table === 'cars' ? CARS : [], error: null }));
  return { supabase: fake.client };
});
vi.mock('../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ can: () => true }) }));
vi.mock('../contexts/PlanContext', () => ({ usePlan: () => ({ planState: { carLimit: 2 } }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('./CarModal', () => ({ default: () => createElement('div', null, 'CAR-MODAL-OPEN') }));
vi.mock('./ui', async importOriginal => {
  const original = await importOriginal<typeof import('./ui')>();
  return { ...original, Tooltip: ({ children }: { children: unknown }) => children };
});

vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
Object.assign(globalThis, { window: eventTarget(), document: { ...eventTarget(), visibilityState: 'visible' } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: CarsManagement } = await import('./CarsManagement');

describe('CarsManagement: no cap on adding a car', () => {
  it('keeps the add button enabled at the stored limit, shows no alert and opens the modal', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(CarsManagement)); });
    await settle();

    const text = textOf(tree);
    expect(text).toContain('fleet.activeCarsCount({"count":2})');
    expect(text).not.toContain('carLimitReached');

    const add = buttonsLabelled(tree, 'fleet.addCar')[0];
    expect(add.props.disabled).toBeFalsy();
    await press(add);
    expect(textOf(tree)).toContain('CAR-MODAL-OPEN');
    expect(world.showToast).not.toHaveBeenCalled();
  });
});
