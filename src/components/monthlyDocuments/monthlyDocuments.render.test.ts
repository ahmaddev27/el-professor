import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';

/** The request dialog: nothing leaves without the declaration. Every address is invented. */

const world = vi.hoisted(() => ({
  send: null as unknown as Mock,
  translation: { t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key) },
}));

vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../lib/incomeInvoiceClient', () => ({ EXPORT_ERROR_KEYS: {} }));
vi.mock('../../lib/monthlyDocumentsClient', () => ({ loadMonthlyDocumentRequests: async () => [] }));
vi.mock('./useMonthlyIncome', () => {
  // One object for every render, as the real hook's state is.
  const income = {
    state: {
      step: 'ready',
      range: { start: '2026-11-01', end: '2026-11-30' },
      preview: {},
    },
    reload: () => {},
  };
  return { useMonthlyIncome: () => income };
});
vi.mock('../../utils/incomeExport/previewState', () => ({ previewBlocks: () => [] }));
vi.mock('../incomeExport/PreviewNotes', () => ({
  default: ({ printed }: { printed: { start: string; end: string } }) => `income-notes ${printed.start} ${printed.end}`,
}));
vi.mock('./useMonthlySend', () => ({
  useMonthlySend: () => ({
    send: world.send, sending: false, outcome: null, clearOutcome: () => {}, companyReady: true, companyFailed: false,
  }),
}));
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...original,
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? createElement('div', null, children) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: MonthlyDocumentsDialog } = await import('./MonthlyDocumentsDialog');

const box = (tree: ReactTestRenderer) => tree.root.find(n => n.type === 'input' && n.props.type === 'checkbox');
const sendButton = (tree: ReactTestRenderer) => buttonsLabelled(tree, 'mdoc.send')[0];

async function change(node: ReactTestInstance, target: Record<string, unknown>) {
  await act(async () => { node.props.onChange({ target }); });
}

async function open(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(MonthlyDocumentsDialog, { companyId: 'company-1', ledgerInScope: true, isAdmin: false, onClose: () => {} }));
  });
  await settle();
  await change(tree.root.find(n => n.type === 'input' && n.props.type === 'email'), { value: 'steuer@example.com' });
  return tree;
}

describe('the monthly documents request', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    world.send = vi.fn().mockResolvedValue({ ok: true });
  });
  afterEach(() => { vi.useRealTimers(); });

  it('starts unticked and cannot be sent like that', async () => {
    const tree = await open();
    expect(box(tree).props.checked).toBe(false);
    expect(sendButton(tree).props.disabled).toBe(true);
    expect(textOf(tree)).toContain('mdoc.confirm');
    // The export's warnings about missing figures stand here too.
    expect(textOf(tree)).toContain('income-notes 2026-11-01 2026-11-30');
  });

  it('sends the newest completed month once ticked, then unticks', async () => {
    const tree = await open();
    await change(box(tree), { checked: true });
    await press(sendButton(tree));
    expect(world.send).toHaveBeenCalledWith(expect.objectContaining({
      month: '2026-11', recipient: 'steuer@example.com', confirmed: true,
    }));
    expect(box(tree).props.checked).toBe(false);
  });

  it('unticks after a refusal too: one declaration, one send', async () => {
    world.send.mockResolvedValue({ ok: false, reason: 'rate_limited' });
    const tree = await open();
    await change(box(tree), { checked: true });
    await press(sendButton(tree));
    expect(box(tree).props.checked).toBe(false);
  });

  it('unticks when the month changes', async () => {
    const tree = await open();
    await change(box(tree), { checked: true });
    await change(tree.root.find(n => n.type === 'select'), { value: '2026-10' });
    expect(box(tree).props.checked).toBe(false);
    expect(sendButton(tree).props.disabled).toBe(true);
  });
});
