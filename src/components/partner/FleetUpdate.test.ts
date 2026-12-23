import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle } from '../../test-utils/tree';
import type { FakeCall } from '../../test-utils/fakeSupabase';

/**
 * "Fahrer aus Reidey aktualisieren": the Fahrer page's shortcut runs the drivers
 * leg alone, in place; the empty prompt still leads to the full import.
 */

const world = vi.hoisted(() => ({
  connected: true,
  isAdmin: true,
  invoke: vi.fn(),
  typed: 0,
  fake: null as null | ReturnType<typeof import('../../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string) => key,
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'partner_connections') return { data: world.connected ? [{ id: 'p1' }] : [], error: null };
    if (call.table === 'rpc:partner_drivers_import') {
      return { data: { ok: true, created: 2, linked: 1, skipped: [] }, error: null };
    }
    if (call.table === 'rpc:partner_vehicles_import') {
      return { data: { ok: true, created: 0, linked: 0, typed: world.typed, skipped: [] }, error: null };
    }
    return { data: [], error: null };
  });
  return { supabase: { ...world.fake.client, functions: { invoke: world.invoke } } };
});
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: world.isAdmin }) }));
vi.mock('../../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ canEdit: () => true }) }));
vi.mock('../../lib/uberBackfillDeps', () => ({ supabaseBackfillDeps: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { FleetUpdateButton, FleetUpdateOutcome } = await import('./FleetUpdate');
const { FleetImportShortcut } = await import('./FleetImportShortcut');
const { useFleetUpdate } = await import('./useFleetUpdate');
const { LegOutcomeView } = await import('./FleetImportCard');

function Page({ onImported, scope = 'drivers' }: { onImported?: () => void; scope?: 'drivers' | 'vehicles' }) {
  const update = useFleetUpdate(scope, onImported);
  return createElement('div', null, createElement(FleetUpdateButton, { update }), createElement(FleetUpdateOutcome, { update }));
}

async function render(element: ReturnType<typeof createElement>): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(MemoryRouter, null, element)); });
  await settle();
  return tree;
}

const rpcs = () => (world.fake?.calls ?? []).filter(c => c.table.startsWith('rpc:')).map(c => c.table);

beforeEach(() => {
  world.connected = true;
  world.isAdmin = true;
  world.typed = 0;
  world.fake?.calls.splice(0);
  world.invoke.mockReset();
  world.invoke.mockResolvedValue({ data: { ok: true, seen: 3 }, error: null });
});

describe('the update button', () => {
  it('runs the drivers leg alone, in place, reloads the page and states the figures', async () => {
    const onImported = vi.fn();
    const tree = await render(createElement(Page, { onImported }));
    await press(buttonsLabelled(tree, 'import.shortcut.updateDrivers')[0]);
    expect(world.invoke).toHaveBeenCalledTimes(1);
    expect(world.invoke).toHaveBeenCalledWith('partner-pull', { body: { scope: 'drivers' } });
    expect(rpcs()).toEqual(['rpc:partner_drivers_import']);
    expect(onImported).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(tree.toJSON());
    expect(text).toContain('import.update.seen');
    expect(text).toContain('import.update.created');
    expect(text).toContain('import.update.linked');
  });

  it('keeps the link to the full import when the company is not connected', async () => {
    world.connected = false;
    const tree = await render(createElement(Page));
    expect(buttonsLabelled(tree, 'import.shortcut.updateDrivers')).toHaveLength(0);
    expect(tree.root.findByProps({ to: '/datenimport' })).toBeTruthy();
  });

  it('keeps the link for a caller who may not import', async () => {
    world.isAdmin = false;
    const tree = await render(createElement(Page));
    expect(buttonsLabelled(tree, 'import.shortcut.updateDrivers')).toHaveLength(0);
    expect(tree.root.findByProps({ to: '/datenimport' })).toBeTruthy();
  });

  it('shows the partner\'s real reason when the pull is refused', async () => {
    world.invoke.mockResolvedValue({
      data: null,
      error: { context: { clone: () => ({ json: async () => ({ reason: 'not_connected' }) }) } },
    });
    const tree = await render(createElement(Page));
    await press(buttonsLabelled(tree, 'import.shortcut.updateDrivers')[0]);
    expect(JSON.stringify(tree.toJSON())).not.toContain('import.error.pullGeneric');
  });
});

describe('the filled vehicle types', () => {
  const updateText = async (typed: number) => {
    world.typed = typed;
    const tree = await render(createElement(Page, { scope: 'vehicles' }));
    await press(buttonsLabelled(tree, 'import.shortcut.updateVehicles')[0]);
    return JSON.stringify(tree.toJSON());
  };

  it('are stated on the update card when some were filled', async () => {
    expect(await updateText(2)).toContain('import.update.typed');
  });

  it('are not mentioned on the update card when none were', async () => {
    expect(await updateText(0)).not.toContain('import.update.typed');
  });

  const cardText = async (typed: number | null) => {
    const result = { created: 0, linked: 0, pending: null, typed, skipped: [] };
    const pull = { seen: 4, new: 0, departed: null, returned: null, truncated: false };
    const outcome = { scope: 'vehicles' as const, status: 'done' as const, seen: 4, pull, result };
    return JSON.stringify((await render(createElement(LegOutcomeView, { outcome }))).toJSON());
  };

  it('count as a change on the import card, in the singular and the plural', async () => {
    const one = await cardText(1);
    expect(one).toContain('import.typedNote.one');
    expect(one).not.toContain('import.nothingNew');
    expect(await cardText(3)).toContain('import.typedNote.other');
  });

  it('leave the import card at "nothing new" when none were filled', async () => {
    for (const typed of [0, null]) {
      const text = await cardText(typed);
      expect(text).toContain('import.nothingNew');
      expect(text).not.toContain('import.typedNote');
    }
  });
});

describe('FleetImportShortcut (the empty prompt)', () => {
  it('links to the full import and runs nothing', async () => {
    const tree = await render(createElement(FleetImportShortcut));
    expect(tree.root.findByProps({ to: '/datenimport' })).toBeTruthy();
    expect(world.invoke).not.toHaveBeenCalled();
    expect(rpcs()).toEqual([]);
  });
});
