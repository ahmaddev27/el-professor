import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDocumentRequestRow } from '../../lib/platformDocumentRequests';
import { settle, textOf } from '../../test-utils/tree';

/**
 * The Fahrtenbuch column of the document requests: a control for
 * companies.lifecycle only, the stored answer handed on, and a refused change
 * that changes nothing on the screen.
 */

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  setFahrtenbuchStatus: vi.fn(),
  showToast: vi.fn(),
  translation: { t: (key: string) => key },
}));

vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (c: string) => world.capabilities.includes(c) }),
}));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../lib/platformDocumentRequestsClient', () => ({ setFahrtenbuchStatus: world.setFahrtenbuchStatus }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: FahrtenbuchStatusCell } = await import('./FahrtenbuchStatusCell');

const onChanged = vi.fn();

async function mount(status: string | null): Promise<ReactTestRenderer> {
  const row = parseDocumentRequestRow({ id: 'r1', fahrtenbuch_status: status, fahrtenbuch_changed_at: null });
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(FahrtenbuchStatusCell, { row, onChanged })); });
  return tree;
}

async function choose(tree: ReactTestRenderer, value: string) {
  await act(async () => { tree.root.findByType('select').props.onChange({ target: { value } }); });
  await settle();
}

beforeEach(() => {
  world.capabilities = ['business.read', 'companies.lifecycle'];
  world.setFahrtenbuchStatus.mockReset();
  world.showToast.mockReset();
  onChanged.mockReset();
});

describe('FahrtenbuchStatusCell', () => {
  it('sends the chosen state and hands on what was stored', async () => {
    const stored = { fahrtenbuch_status: 'sent', fahrtenbuch_changed_at: '2026-12-31T20:00:00Z' };
    world.setFahrtenbuchStatus.mockResolvedValue(stored);
    await choose(await mount('open'), 'sent');
    expect(world.setFahrtenbuchStatus).toHaveBeenCalledWith('r1', 'sent');
    expect(onChanged).toHaveBeenCalledWith(stored);
  });

  it('keeps the old state and says so when the change is refused', async () => {
    world.setFahrtenbuchStatus.mockRejectedValue(new Error('Nein'));
    const tree = await mount('open');
    await choose(tree, 'sent');
    expect(onChanged).not.toHaveBeenCalled();
    expect(tree.root.findByType('select').props.value).toBe('open');
    expect(world.showToast).toHaveBeenCalledWith('error', 'admin.docRequests.fahrtenbuch.failed', 'Nein');
  });

  it('shows the state without a control to a role that may not change it', async () => {
    world.capabilities = ['business.read'];
    const tree = await mount('in_progress');
    expect(tree.root.findAllByType('select')).toHaveLength(0);
    expect(textOf(tree)).toContain('admin.docRequests.fahrtenbuch.inProgress');
  });

  it('offers no control over a state it cannot read', async () => {
    expect((await mount(null)).root.findAllByType('select')).toHaveLength(0);
  });
});
