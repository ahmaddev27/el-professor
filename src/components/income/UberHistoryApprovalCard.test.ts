import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import type { FakeCall } from '../../test-utils/fakeSupabase';
import { validReport } from './uberHistoryFixtures';

const world = vi.hoisted(() => ({
  isAdmin: true,
  reads: [] as unknown[],
  report: null as unknown,
  approve: { data: { ok: true, reason: 'approved' }, error: null } as { data: unknown; error: unknown },
  fake: null as null | ReturnType<typeof import('../../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number, vars?: Record<string, unknown>) =>
      `${count === 1 ? keys.one : keys.other}(${JSON.stringify(vars ?? {})})`,
  },
}));

vi.mock('../../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'rpc:uber_history_company_report') {
      world.reads.push(1);
      return { data: world.report, error: null } as never;
    }
    if (call.table === 'rpc:uber_history_company_approve') return world.approve as never;
    return { data: [], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: world.isAdmin }) }));
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const box = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // Radix portals cannot be rendered by react-test-renderer; the contract is kept.
    ConfirmDialog: ({ open, onConfirm, onClose, confirmLabel }: { open: boolean; onConfirm: () => void; onClose: () => void; confirmLabel: string }) =>
      open ? createElement('button', { type: 'button', 'data-confirm': true, onClick: () => { onConfirm(); onClose(); } }, `confirm:${confirmLabel}`) : null,
    Dialog: box,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { UberHistoryApprovalCard } = await import('./UberHistoryApprovalCard');

async function mount(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(UberHistoryApprovalCard)); });
  await settle();
  return tree;
}

const approveCalls = () => world.fake!.calls.filter(c => c.table === 'rpc:uber_history_company_approve');
const confirmAndSend = async (tree: ReactTestRenderer) => {
  await press(buttonsLabelled(tree, 'inc.uberHistory.approval.approve')[0]);
  await press(tree.root.find(n => n.props['data-confirm'] === true));
};

beforeEach(() => {
  world.isAdmin = true;
  world.reads.length = 0;
  world.report = validReport();
  world.approve = { data: { ok: true, reason: 'approved' }, error: null };
  world.fake!.calls.length = 0;
});

describe('the Uber history approval card', () => {
  it('shows the company report to an administrator', async () => {
    const text = textOf(await mount());
    expect(text).toContain('inc.uberHistory.approval.replaced.title');
    expect(text).toContain('"from":"02.03.2026","to":"31.05.2026"');
    expect(text).toContain('1.234,00');
    expect(text).toContain('inc.uberHistory.approval.held.sum_differs');
    expect(text).not.toContain('inc.uberHistory.approval.held.manual_rows');
    expect(text).toContain('inc.uberHistory.approval.hand.held.no_uber');
    expect(text).not.toContain('inc.uberHistory.approval.hand.held.differs');
    expect(text).not.toContain('inc.uberHistory.approval.held.typeMissing');
    expect(text).not.toContain('inc.uberHistory.approval.changedSinceApproval');
  });

  it('says how many weeks changed since the last approval, for a new yes', async () => {
    const report = validReport();
    report.view.weeks_changed_since_approval = 2;
    world.report = report;
    const text = textOf(await mount());
    expect(text).toContain('inc.uberHistory.approval.changedSinceApproval');
    expect(text).toContain('"count":"2"');
  });

  it('names the driver-days kept because Uber no longer reports a stored figure', async () => {
    const report = validReport();
    report.view.kept_type_missing = 3;
    world.report = report;
    const text = textOf(await mount());
    expect(text).toContain('inc.uberHistory.approval.held.typeMissing');
    expect(text).toContain('"count":"3"');
  });

  it('lists the weeks only on request', async () => {
    const tree = await mount();
    expect(textOf(tree)).not.toContain('inc.uberHistory.approval.weeks.from');
    await press(tree.root.find(n => n.type === 'button' && String(n.props['aria-expanded']) === 'false'));
    expect(textOf(tree)).toContain('"date":"09.03.2026"');
  });

  it('draws nothing and never reads for a non-administrator', async () => {
    world.isAdmin = false;
    const tree = await mount();
    expect(tree.toJSON()).toBeNull();
    expect(world.reads).toHaveLength(0);
  });

  it.each([
    ['no plan', { ok: true, planned: false }],
    ['another phase', { ok: true, planned: true, phase: 'apply', approved: true, fingerprint: null, view: null }],
    ['a refusal', { ok: false, reason: 'not_authorized' }],
    ['a malformed answer', { ok: true, planned: true, phase: 'wait_approval', fingerprint: 'a'.repeat(64), view: { from: '2026-03-02' } }],
  ])('draws no report for %s', async (_name, answer) => {
    world.report = answer;
    const text = textOf(await mount());
    expect(text).not.toContain('inc.uberHistory.approval.title');
    expect(buttonsLabelled(await mount(), 'inc.uberHistory.approval.approve')).toHaveLength(0);
  });

  it('sends exactly the fingerprint of the shown report, after the confirmation', async () => {
    world.report = { ...validReport(), fingerprint: 'b'.repeat(64) };
    const tree = await mount();
    await press(buttonsLabelled(tree, 'inc.uberHistory.approval.approve')[0]);
    expect(approveCalls()).toHaveLength(0);
    await press(tree.root.find(n => n.props['data-confirm'] === true));
    expect(approveCalls()).toHaveLength(1);
    expect(approveCalls()[0].payload).toEqual({ p_report_fingerprint: 'b'.repeat(64) });
    expect(textOf(tree)).toContain('inc.uberHistory.approval.outcome.approved');
    expect(buttonsLabelled(tree, 'inc.uberHistory.approval.approve')).toHaveLength(0);
  });

  it.each([
    ['not_authorized', 'not_authorized'],
    ['platform_session_not_allowed', 'platform_session_not_allowed'],
  ])('says its own sentence for %s and keeps the report', async (reason, key) => {
    world.approve = { data: { ok: false, reason }, error: null };
    const tree = await mount();
    await confirmAndSend(tree);
    expect(textOf(tree)).toContain(`inc.uberHistory.approval.outcome.${key}`);
    expect(world.reads).toHaveLength(1);
  });

  it.each(['report_changed', 'not_waiting'])('says %s and reads the report again', async reason => {
    world.approve = { data: { ok: false, reason }, error: null };
    const tree = await mount();
    world.report = { ...validReport(), fingerprint: 'c'.repeat(64) };
    await confirmAndSend(tree);
    expect(textOf(tree)).toContain(`inc.uberHistory.approval.outcome.${reason}`);
    expect(world.reads).toHaveLength(2);
    await press(buttonsLabelled(tree, 'inc.uberHistory.approval.approve')[0]);
    await press(tree.root.find(n => n.props['data-confirm'] === true));
    expect(approveCalls()[1].payload).toEqual({ p_report_fingerprint: 'c'.repeat(64) });
  });

  it('says it failed on a malformed approve answer', async () => {
    world.approve = { data: { ok: true, reason: 'bogus' }, error: null };
    const tree = await mount();
    await confirmAndSend(tree);
    expect(textOf(tree)).toContain('inc.uberHistory.approval.outcome.failed');
  });
});
