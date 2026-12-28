import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import type { FakeAnswer, FakeCall } from '../test-utils/fakeSupabase';

/**
 * Notizen: the Reidey connection follows the company. On a change of company the old connection must not stay
 * while the new answer is on its way, and a late answer of the old company must not be set for the new one.
 *
 * Mutation controls (each turns a test red; restore it and the file is green):
 * - drop `setPartnerConnection(null)` at the start of the effect: "clears the old connection" fails;
 * - drop `if (!current) return;` after the read: "ignores a late answer" fails.
 */

const world = vi.hoisted(() => ({
  company: 'company-a',
  /** One resolver per partner_connections read, in order. */
  pending: [] as Array<(answer: unknown) => void>,
  seen: [] as Array<unknown>,
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  const fake = createFakeSupabase((call: FakeCall): FakeAnswer | Promise<FakeAnswer> => {
    if (call.table === 'partner_connections') {
      return new Promise<FakeAnswer>(resolve => { world.pending.push(data => resolve({ data, error: null })); });
    }
    return { data: [], error: null };
  });
  return { supabase: fake.client };
});
vi.mock('../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ can: () => true }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: world.company }) }));
vi.mock('../contexts/ExportPickerContext', () => ({ useColumnPickerExport: () => ({ sheets: () => {} }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  }),
}));
vi.mock('../hooks/usePartnerCatchUp', () => ({
  usePartnerCatchUp: (connection: unknown) => {
    world.seen.push(connection);
    return { catchUp: async () => false, fetching: false, available: false };
  },
}));

const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
Object.assign(globalThis, { window: eventTarget(), document: { ...eventTarget(), visibilityState: 'visible' } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { NotesPage } = await import('./NotesPage');

const CONNECTION_A = { partner: 'reidey', external_company_id: 'fleet-a' };
const latest = () => world.seen[world.seen.length - 1];
const render = (tree: ReactTestRenderer) => act(async () => { tree.update(createElement(NotesPage)); });

beforeEach(() => {
  world.company = 'company-a';
  world.pending.length = 0;
  world.seen.length = 0;
});

describe('NotesPage: the Reidey connection follows the company', () => {
  it('clears the old connection at once when the company changes', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(NotesPage)); });
    await act(async () => { world.pending[0](CONNECTION_A); });
    await settle();
    expect(latest()).toEqual({ partner: 'reidey', fleet: 'fleet-a' });
    world.company = 'company-b';
    await render(tree);
    await settle();
    expect(latest()).toBeNull();
  });

  it('ignores a late answer of the company that was left', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(NotesPage)); });
    world.company = 'company-b';
    await render(tree);
    await settle();
    expect(world.pending).toHaveLength(2);
    await act(async () => { world.pending[0](CONNECTION_A); });
    await settle();
    expect(latest()).toBeNull();
    await act(async () => { world.pending[1](null); });
    await settle();
    expect(latest()).toBeNull();
  });
});
