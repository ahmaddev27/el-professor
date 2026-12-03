import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The manual subscription dialog writes through callPlatformRpc (panel r2,
 * 03.12.2026), like every other platform write. The bare `supabase.rpc` call
 * it made dropped the request's `error`, so a refused or failed save showed
 * "Speichern fehlgeschlagen" instead of the database's own sentence.
 */

const world = vi.hoisted(() => ({ rpc: vi.fn(), toast: vi.fn(), supabaseRpc: vi.fn() }));

vi.mock('../lib/platformRpc', () => ({ callPlatformRpc: world.rpc }));
vi.mock('../lib/supabase', () => ({ supabase: { rpc: world.supabaseRpc } }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.toast }) }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
vi.mock('./ui', async importOriginal => {
  const original = await importOriginal<typeof import('./ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // A Radix portal cannot be rendered by react-test-renderer.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});

const { default: ManualSubscriptionModal } = await import('./ManualSubscriptionModal');

const COMPANY = { id: 'c0ffee00-0000-4000-8000-000000000001', name: 'Beispiel Taxi GmbH', subscription_status: 'active' };

beforeEach(() => {
  world.rpc.mockReset();
  world.toast.mockReset();
  world.supabaseRpc.mockReset();
});

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function saveWith(): Promise<{ onSaved: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> }> {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(ManualSubscriptionModal, { company: COMPANY, onClose, onSaved })); });
  const save = tree.root.findAll(node => node.type === 'button' && textOf(node).includes('Speichern'));
  expect(save).toHaveLength(1);
  await act(async () => { await save[0].props.onClick(); });
  return { onSaved, onClose };
}

describe('ManualSubscriptionModal', () => {
  it('writes through callPlatformRpc with the same arguments, and never through a bare rpc', async () => {
    world.rpc.mockResolvedValue({ success: true });
    const { onSaved, onClose } = await saveWith();
    expect(world.supabaseRpc).not.toHaveBeenCalled();
    expect(world.rpc).toHaveBeenCalledWith('update_company_subscription_manual', {
      p_company_id: COMPANY.id,
      p_subscription_status: 'active',
      p_subscription_started_at: null,
      p_subscription_expires_at: null,
      p_subscription_duration_type: null,
      p_reason: null,
    });
    expect(world.toast).toHaveBeenCalledWith('success', expect.any(String));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows the database\'s refusal sentence and keeps the dialog open', async () => {
    world.rpc.mockRejectedValue(new Error('Keine Berechtigung für diese Aktion.'));
    const { onSaved, onClose } = await saveWith();
    expect(world.toast).toHaveBeenCalledWith('error', 'Keine Berechtigung für diese Aktion.');
    expect(onSaved).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
