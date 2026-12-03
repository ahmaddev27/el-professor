import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsWithIcon, press, settle, textOf } from '../test-utils/tree';
import { callsOf, type FakeCall } from '../test-utils/fakeSupabase';

/**
 * Empfehlungscodes write through the audited RPCs since panel R3
 * (platform_referral_code_save / _set_active / _delete). A refusal shows the
 * database's own sentence, never a success, and leaves the screen as it was;
 * nothing writes `referrals` directly any more.
 */

const DENIED = { success: false, reason: 'denied', error: 'Keine Berechtigung für diese Aktion.' };
const NOT_FOUND = { success: false, reason: 'not_found', error: 'Nicht gefunden.' };

const world = vi.hoisted(() => ({
  answer: { success: true } as Record<string, unknown>,
  showToast: vi.fn(),
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
}));

const REF = { id: 'f1', ref_code: 'ABC', name: 'Partner', description: null, is_active: true, created_at: '2026-10-01T00:00:00Z' };

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => (
    call.table.startsWith('rpc:') ? { data: world.answer, error: null } : { data: [REF], error: null }
  ));
  return { supabase: world.fake.client };
});
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({ t: (key: string) => key, tPlural: (k: { one: string }) => k.one }),
}));
// The real primitives draw (no portal parts are used here); only Alert stays a stub.
vi.mock('./ui', async importOriginal => ({ ...(await importOriginal<typeof import('./ui')>()), Alert: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('window', { confirm: () => true, addEventListener: () => {}, removeEventListener: () => {} });
const { default: Referrals } = await import('./ReferralCodesManagement');

async function mount(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(Referrals, { companies: [], companiesKnown: true })); });
  await settle();
  return tree;
}

const calls = () => world.fake!.calls;
const toasts = () => world.showToast.mock.calls.map(c => `${c[0]}:${c[1]}`);
const rpcCalls = (fn: string) => calls().filter(c => c.table === `rpc:${fn}`);
const reads = () => callsOf(calls(), 'referrals', 'select').length;
const directWrites = () => (['insert', 'update', 'delete'] as const)
  .flatMap(op => callsOf(calls(), 'referrals', op));

async function type(tree: ReactTestRenderer, placeholder: string, value: string): Promise<void> {
  const input = tree.root.find(n => n.type === 'input' && n.props.placeholder === placeholder);
  await act(async () => { input.props.onChange({ target: { value } }); });
}

async function fillAndSave(tree: ReactTestRenderer): Promise<void> {
  await press(buttonsWithIcon(tree, 'lucide-plus')[0]);
  await type(tree, 'PARTNER2024', 'neu1');
  await type(tree, 'codes.referral.namePlaceholder', '  Neuer Partner ');
  await press(buttonsWithIcon(tree, 'lucide-check')[0]);
}

beforeEach(() => {
  world.answer = { success: true };
  world.showToast.mockReset();
  world.fake!.calls.length = 0;
});

describe('ReferralCodesManagement: every write is an audited RPC', () => {
  it('creates through platform_referral_code_save, with no id', async () => {
    const tree = await mount();
    await fillAndSave(tree);
    expect(rpcCalls('platform_referral_code_save').map(c => c.payload)).toEqual([
      { p_id: null, p_ref_code: 'NEU1', p_name: 'Neuer Partner', p_description: '' },
    ]);
    expect(toasts()).toEqual(['success:codes.referral.created']);
    expect(directWrites()).toEqual([]);
  });

  it('a refused create shows the database sentence and keeps the form as typed', async () => {
    const tree = await mount();
    world.answer = DENIED;
    await fillAndSave(tree);
    expect(toasts()).toEqual([`error:${DENIED.error}`]);
    const code = tree.root.find(n => n.type === 'input' && n.props.placeholder === 'PARTNER2024');
    expect(code.props.value).toBe('NEU1');
    expect(directWrites()).toEqual([]);
  });

  it('switches a code off through platform_referral_code_set_active', async () => {
    const tree = await mount();
    await press(buttonsWithIcon(tree, 'lucide-toggle-right')[0]);
    expect(rpcCalls('platform_referral_code_set_active').map(c => c.payload)).toEqual([{ p_id: 'f1', p_active: false }]);
    expect(toasts()).toEqual(['success:codes.referral.deactivated']);
  });

  it('a refused toggle shows the database sentence, reloads nothing and still reads active', async () => {
    const tree = await mount();
    const before = reads();
    world.answer = DENIED;
    await press(buttonsWithIcon(tree, 'lucide-toggle-right')[0]);
    expect(toasts()).toEqual([`error:${DENIED.error}`]);
    expect(reads()).toBe(before);
    expect(textOf(tree)).toContain('codes.status.active');
    expect(directWrites()).toEqual([]);
  });

  it('deletes through platform_referral_code_delete', async () => {
    const tree = await mount();
    await press(buttonsWithIcon(tree, 'lucide-trash')[0]);
    expect(rpcCalls('platform_referral_code_delete').map(c => c.payload)).toEqual([{ p_id: 'f1' }]);
    expect(toasts()).toEqual(['success:codes.referral.deleted']);
    expect(directWrites()).toEqual([]);
  });

  it('a refused delete shows the database sentence, no success, and the code stays listed', async () => {
    const tree = await mount();
    const before = reads();
    world.answer = DENIED;
    await press(buttonsWithIcon(tree, 'lucide-trash')[0]);
    expect(toasts()).toEqual([`error:${DENIED.error}`]);
    expect(reads()).toBe(before);
    expect(textOf(tree)).toContain('ABC');
  });

  it('a code someone else deleted first is reported as gone and the list reloads', async () => {
    const tree = await mount();
    const before = reads();
    world.answer = NOT_FOUND;
    await press(buttonsWithIcon(tree, 'lucide-trash')[0]);
    expect(toasts()).toEqual(['warning:common.writeAlreadyGone']);
    expect(reads()).toBe(before + 1);
  });
});
