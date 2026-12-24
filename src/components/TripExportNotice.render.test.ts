import { createElement } from 'react';
import { type ReactTestInstance, act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from '../test-utils/fakeSupabase';

const world = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../lib/supabase', () => ({ get supabase() { return world.fake; } }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});

const { TripExportNotice } = await import('./TripExportNotice');

async function render(rows: { outcome: string }[] | null): Promise<ReactTestRenderer> {
  world.fake = createFakeSupabase(() => (rows ? { data: rows, error: null } : { data: null, error: { message: 'down' } })).client;
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(TripExportNotice, { companyId: 'c0ffee00-0000-4000-8000-000000000001' }));
  });
  return tree;
}

const textOf = (tree: ReactTestRenderer): string => {
  const walk = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(walk).join(''));
  return walk(tree.root);
};

describe('TripExportNotice', () => {
  it('counts the exports that were not written, by reason', async () => {
    const tree = await render([{ outcome: 'day_uploaded' }, { outcome: 'day_uploaded' }, { outcome: 'not_storable' }]);
    const text = textOf(tree);
    expect(text).toContain('Dieser Tag hat bereits ein hochgeladenes Fahrtenbuch: 2');
    expect(text).toContain('Die Angaben der Fahrt sind unvollständig oder unlesbar und können nicht gespeichert werden: 1');
    expect(text).not.toContain('simulierte Fahrten');
  });

  it('draws nothing when every export arrived', async () => {
    expect((await render([])).toJSON()).toBeNull();
  });

  it('says so when the records cannot be read', async () => {
    expect(textOf(await render(null))).toContain('konnte nicht geladen werden');
  });
});
