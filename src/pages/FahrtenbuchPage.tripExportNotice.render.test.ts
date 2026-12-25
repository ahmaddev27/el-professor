import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from '../test-utils/fakeSupabase';

/**
 * The Fahrtenbuch page is where the notice of Reidey exports that were not written lives; nothing else draws it,
 * so losing the mount would silence it everywhere. Mutation control: delete `<TripExportNotice …/>` from
 * FahrtenbuchPage.tsx and this test fails.
 */

const world = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../lib/supabase', () => ({ get supabase() { return world.fake; } }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ effectiveCompanyId: 'c0ffee00-0000-4000-8000-000000000001' }),
}));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('../components/FahrtenbuchTripsView', () => ({ default: () => null }));

const { default: FahrtenbuchPage } = await import('./FahrtenbuchPage');

const textIn = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textIn).join('');

describe('FahrtenbuchPage', () => {
  it('mounts the notice of Reidey exports that were not written', async () => {
    world.fake = createFakeSupabase(call => (call.table === 'partner_trip_exports'
      ? { data: [{ outcome: 'day_uploaded' }], error: null }
      : { data: [], error: null })).client;
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(FahrtenbuchPage)); });
    const text = textIn(tree.root);
    expect(text).toContain('Aus Reidey exportierte Fahrten, die nicht übernommen wurden');
    expect(text).toContain('Fahrten an Tagen mit hochgeladenem Fahrtenbuch: 1');
  });
});
