import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * The month's invoices are created by one audited RPC since panel R3
 * (platform_invoices_generate). The dialog no longer draws numbers or inserts
 * `subscription_invoices` itself; a refusal shows the database's sentence and
 * reports nothing as created.
 */

const DENIED = { success: false, reason: 'denied', error: 'Keine Berechtigung für diese Aktion.' };

const world = vi.hoisted(() => ({
  answer: null as null | Record<string, unknown>,
  showToast: vi.fn(),
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
}));

const SUBS = [
  { id: 's-a', company_id: 'c-a', company_name: 'Beispiel Taxi GmbH', plan_id: null, plan_name: null, status: 'active', starts_at: '2026-01-01', billing_day: 15, monthly_price: 20 },
  { id: 's-b', company_id: 'c-b', company_name: 'Muster Mietwagen UG', plan_id: null, plan_name: null, status: 'active', starts_at: '2026-01-01', billing_day: 1, monthly_price: 20 },
  { id: 's-c', company_id: 'c-c', company_name: 'Probe Fahrdienst KG', plan_id: null, plan_name: null, status: 'active', starts_at: '2026-01-01', billing_day: 1, monthly_price: 20 },
];

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((_call: FakeCall) => ({ data: world.answer, error: null }));
  return { supabase: world.fake.client };
});
vi.mock('../lib/platformBillingClient', () => ({
  fetchAllActiveSubscriptions: async () => SUBS,
  fetchInvoiceQuotes: async () => new Map(SUBS.map(sub => [sub.id, {
    subscriptionId: sub.id, companyId: sub.company_id, firstInvoice: false, amountCents: 2000,
  }])),
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner-1' } }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../contexts/LanguageContext', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    tPlural: (k: { one: string; other: string }, n: number) => `${n === 1 ? k.one : k.other} ${n}`,
  }),
}));
vi.mock('./ui', async importOriginal => {
  const original = await importOriginal<typeof import('./ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // A Radix portal cannot be rendered by react-test-renderer.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
    Alert: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { default: GenerateInvoicesModal } = await import('./GenerateInvoicesModal');

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function generate(): Promise<{ tree: ReactTestRenderer; onGenerated: ReturnType<typeof vi.fn> }> {
  const onGenerated = vi.fn();
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(GenerateInvoicesModal, { onClose: vi.fn(), onGenerated })); });
  await settle();
  const button = tree.root.findAll(node => node.type === 'button' && textOf(node).includes('bill.invoice.generate'));
  expect(button).toHaveLength(1);
  expect(button[0].props.disabled).toBe(false);
  await act(async () => { await button[0].props.onClick(); });
  await settle();
  return { tree, onGenerated };
}

const calls = () => world.fake!.calls;
const toasts = () => world.showToast.mock.calls.map(c => `${c[0]}:${c[1]}`);
const text = (tree: ReactTestRenderer) => textOf(tree.root);

beforeEach(() => {
  world.answer = null;
  world.showToast.mockReset();
  world.fake!.calls.length = 0;
});

describe('GenerateInvoicesModal: one audited RPC creates the month', () => {
  it('sends the period and the companies it showed, and nothing else', async () => {
    world.answer = { success: true, created: [], skipped: [] };
    await generate();
    expect(calls().map(c => c.table)).toEqual(['rpc:platform_invoices_generate']);
    expect(calls()[0].payload).toEqual({
      p_month: expect.any(Number),
      p_year: expect.any(Number),
      p_company_ids: ['c-a', 'c-b', 'c-c'],
    });
  });

  it('reports what the database created and skipped, by company', async () => {
    world.answer = {
      success: true,
      created: [{ company_id: 'c-a', invoice_id: 'i-1', invoice_number: 'INV-2026-0001' }],
      skipped: [
        { company_id: 'c-b', subscription_id: 's-b', reason: 'already_invoiced' },
        { company_id: 'c-c', subscription_id: 's-c', reason: 'number_taken' },
      ],
    };
    const { tree, onGenerated } = await generate();
    expect(toasts()).toEqual(['success:bill.invoice.createdCount.one 1']);
    expect(onGenerated).toHaveBeenCalledTimes(1);
    expect(text(tree)).toContain('bill.invoice.skippedCount {"count":1}');
    expect(text(tree)).toContain('bill.invoice.numberFailed {"company":"Probe Fahrdienst KG"}');
  });

  it('names a reason it knows in words, never as its code', async () => {
    world.answer = {
      success: true,
      created: [],
      skipped: [
        { company_id: 'c-a', subscription_id: null, reason: 'no_active_subscription' },
        { company_id: 'c-b', subscription_id: 's-b', reason: 'invalid' },
      ],
    };
    const { tree } = await generate();
    expect(text(tree)).toContain('bill.invoice.skip.noActiveSubscription {"company":"Beispiel Taxi GmbH"}');
    expect(text(tree)).toContain('bill.invoice.skip.invalid {"company":"Muster Mietwagen UG"}');
  });

  it('a refusal toasts the database sentence, creates nothing and reports nothing as created', async () => {
    world.answer = DENIED;
    const { tree, onGenerated } = await generate();
    expect(toasts()).toEqual([`error:bill.errorWithMessage {"message":"${DENIED.error}"}`]);
    expect(onGenerated).not.toHaveBeenCalled();
    expect(text(tree)).not.toContain('bill.invoice.createdCount');
    expect(calls().filter(c => c.table === 'subscription_invoices' || c.table === 'rpc:generate_invoice_number')).toEqual([]);
  });
});
