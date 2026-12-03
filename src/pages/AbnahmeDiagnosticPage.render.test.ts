import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Abnahme-Diagnose page asks for business.read itself (panel r2,
 * 03.12.2026). The sidebar showed it only to that capability, but the address
 * opened it for any platform role, to a run whose every read RLS answered
 * empty. A role without the capability now gets the directories' no-access
 * sentence and no run button, and nothing is read.
 */

const world = vi.hoisted(() => ({ capabilities: [] as string[], from: vi.fn() }));

vi.mock('../lib/supabase', () => ({ supabase: { from: world.from, rpc: world.from } }));
vi.mock('../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (capability: string) => world.capabilities.includes(capability) }),
}));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});

const { default: AbnahmeDiagnosticPage } = await import('./AbnahmeDiagnosticPage');

beforeEach(() => {
  world.from.mockReset();
});

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(AbnahmeDiagnosticPage)); });
  return tree;
}
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');
const runButtons = (tree: ReactTestRenderer) =>
  tree.root.findAll(node => node.type === 'button' && textOf(node).includes('Diagnose starten'));

describe('AbnahmeDiagnosticPage', () => {
  it('tells a role without business.read why, draws no run button, and reads nothing', async () => {
    world.capabilities = ['companies.read', 'billing.manage', 'audit.read'];
    const tree = await render();
    const text = textOf(tree.root);
    expect(text).toContain('Keine Berechtigung');
    expect(text).toContain('Ihre Rolle darf keine Unternehmensdaten lesen (business.read).');
    expect(runButtons(tree)).toHaveLength(0);
    expect(world.from).not.toHaveBeenCalled();
  });

  it('control: a role with business.read gets the page and its run button', async () => {
    world.capabilities = ['companies.read', 'business.read'];
    const tree = await render();
    expect(textOf(tree.root)).not.toContain('Keine Berechtigung');
    expect(runButtons(tree)).toHaveLength(1);
  });
});
