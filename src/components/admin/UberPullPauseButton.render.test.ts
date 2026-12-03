import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle, textOf, press, buttonsLabelled } from '../../test-utils/tree';

/**
 * The pause button on the company's Reidey & Uber card, rendered. It is drawn
 * only for companies.lifecycle, asks for a reason, and sends the RPC through
 * the support-session runner; a refused flow or a thrown refusal changes nothing.
 */

const world = vi.hoisted(() => ({
  capabilities: [] as string[],
  runner: vi.fn(),
  callPlatformRpc: vi.fn(),
  showToast: vi.fn(),
  translation: {
    t: (key: string) => key,
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../../lib/supabase', () => ({ supabase: {} }));
vi.mock('../../contexts/SuperAdminContext', () => ({
  useSuperAdmin: () => ({ platformCan: (c: string) => world.capabilities.includes(c) }),
}));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../hooks/useCompanyWriteSession', () => ({ useCompanyWriteSession: () => world.runner }));
vi.mock('../../lib/platformRpc', async importOriginal => {
  const original = await importOriginal<typeof import('../../lib/platformRpc')>();
  return { ...original, callPlatformRpc: world.callPlatformRpc };
});
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const box = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // Radix portals cannot be drawn by react-test-renderer; an open dialog draws its children inline.
    Dialog: box, DialogContent: box, DialogHeader: box, DialogFooter: box,
    DialogTitle: box, DialogDescription: box,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: UberPullPauseButton } = await import('./UberPullPauseButton');
const { PlatformRpcError } = await import('../../lib/platformRpc');

const onChanged = vi.fn();

async function mount(paused = false): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(UberPullPauseButton, { companyId: 'c1', paused, onChanged }));
  });
  await settle();
  return tree;
}

async function openDialog(tree: ReactTestRenderer, label: string) {
  await press(buttonsLabelled(tree, label)[0]);
}

async function typeReason(tree: ReactTestRenderer, value: string) {
  const input = tree.root.findByType('input');
  await act(async () => { input.props.onChange({ target: { value } }); });
}

const confirmButton = (tree: ReactTestRenderer, label: string) => buttonsLabelled(tree, label)[0];

beforeEach(() => {
  world.capabilities = ['companies.lifecycle'];
  world.runner.mockReset().mockImplementation(async (_id: string, _purpose: string, act: () => Promise<unknown>) => act());
  world.callPlatformRpc.mockReset().mockResolvedValue({ success: true, paused: true, changed: true });
  world.showToast.mockReset();
  onChanged.mockReset();
});

describe('the Uber pull pause button', () => {
  it('draws nothing for a role without companies.lifecycle', async () => {
    for (const caps of [['billing.manage'], ['business.read', 'audit.read']]) {
      world.capabilities = caps;
      expect((await mount()).toJSON()).toBeNull();
    }
  });

  it('offers pause when running and resume when paused', async () => {
    expect(textOf(await mount(false))).toContain('admin.ops.pause.pause');
    const resumed = textOf(await mount(true));
    expect(resumed).toContain('admin.ops.pause.resume');
    expect(resumed).not.toContain('admin.ops.pause.pause ');
  });

  it('keeps Confirm disabled for an empty, blank or over-long reason', async () => {
    const tree = await mount();
    await openDialog(tree, 'admin.ops.pause.pause');
    const label = 'admin.ops.pause.confirmPause';
    expect(confirmButton(tree, label).props.disabled).toBe(true);
    await typeReason(tree, '   ');
    expect(confirmButton(tree, label).props.disabled).toBe(true);
    await typeReason(tree, 'x'.repeat(501));
    expect(confirmButton(tree, label).props.disabled).toBe(true);
    await typeReason(tree, 'x'.repeat(500));
    expect(confirmButton(tree, label).props.disabled).toBe(false);
  });

  it('sends the RPC through the session runner, then reports and reloads', async () => {
    const tree = await mount();
    await openDialog(tree, 'admin.ops.pause.pause');
    await typeReason(tree, '  Kunde bittet darum  ');
    await press(confirmButton(tree, 'admin.ops.pause.confirmPause'));
    expect(world.runner).toHaveBeenCalledWith('c1', 'uberPullPause', expect.any(Function));
    expect(world.callPlatformRpc).toHaveBeenCalledWith('platform_uber_pull_set_paused', {
      p_company_id: 'c1', p_paused: true, p_reason: 'Kunde bittet darum',
    });
    expect(world.showToast).toHaveBeenCalledWith('success', 'admin.ops.pause.paused');
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('resumes with p_paused false', async () => {
    const tree = await mount(true);
    await openDialog(tree, 'admin.ops.pause.resume');
    await typeReason(tree, 'fertig');
    await press(confirmButton(tree, 'admin.ops.pause.confirmResume'));
    expect(world.callPlatformRpc).toHaveBeenCalledWith('platform_uber_pull_set_paused',
      expect.objectContaining({ p_paused: false }));
    expect(world.showToast).toHaveBeenCalledWith('success', 'admin.ops.pause.resumed');
  });

  it('writes nothing when the session flow refused', async () => {
    world.runner.mockResolvedValue(undefined);
    const tree = await mount();
    await openDialog(tree, 'admin.ops.pause.pause');
    await typeReason(tree, 'Grund');
    await press(confirmButton(tree, 'admin.ops.pause.confirmPause'));
    expect(world.callPlatformRpc).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(world.showToast).not.toHaveBeenCalled();
  });

  it('shows a thrown refusal in the dialog and does not reload', async () => {
    world.runner.mockRejectedValue(new PlatformRpcError('Satz', 'support_session_required'));
    const tree = await mount();
    await openDialog(tree, 'admin.ops.pause.pause');
    await typeReason(tree, 'Grund');
    await press(confirmButton(tree, 'admin.ops.pause.confirmPause'));
    expect(textOf(tree)).toContain('Satz');
    expect(onChanged).not.toHaveBeenCalled();
  });
});
