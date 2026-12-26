import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import { buildIncomeExportDocument } from '../../utils/incomeExport/documentModel';
import type { InvoicePreview } from '../../utils/incomeExport/types';

/**
 * The income export screen. Only the Supabase client is faked, so every RPC the
 * screen makes is seen by name; downloads are recorded at their own seam. Every
 * name is invented.
 */

const world = vi.hoisted(() => ({
  rpcs: [] as { name: string; args: Record<string, unknown> }[],
  answer: {} as Record<string, unknown>,
  answerFor: null as null | ((args: Record<string, unknown>) => unknown),
  pdfs: [] as unknown[][],
  excels: [] as unknown[][],
  isAdmin: false,
  scope: { companyId: 'company-1', kind: 'own' as string, mayView: true },
  onKind: null as null | ((kind: string) => void),
  gate: null as null | Promise<void>,
  /** An answer held back per `p_from`, to make an older request arrive last. */
  fileGate: null as null | Promise<void>,
  holds: {} as Record<string, Promise<void>>,
  hideClose: false,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number, vars?: Record<string, unknown>) =>
      `${count === 1 ? keys.one : keys.other}(${JSON.stringify({ count, ...vars })})`,
  },
}));

vi.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (name: string, args: Record<string, unknown>) => {
      world.rpcs.push({ name, args });
      const held = world.holds[String(args.p_from)] ?? world.gate;
      return Promise.resolve(held).then(() => ({ data: world.answerFor ? world.answerFor(args) : world.answer, error: null }));
    },
  },
}));
vi.mock('./downloads', () => ({
  downloadPdf: async (...args: unknown[]) => { world.pdfs.push(args); await world.fileGate; return []; },
  downloadExcel: (...args: unknown[]) => { world.excels.push(args); },
}));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: world.isAdmin }) }));
vi.mock('../../hooks/useCompanyScope', () => ({
  useCompanyScope: () => ({ companyId: world.scope.companyId, kind: world.scope.kind, can: () => world.scope.mayView }),
}));
vi.mock('react-router-dom', () => ({
  Link: ({ children }: { children?: unknown }) => createElement('a', null, children as never),
}));
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // Radix portals and tab triggers cannot be drawn by react-test-renderer.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: ({ hideClose, children }: { hideClose?: boolean; children?: unknown }) => {
      world.hideClose = !!hideClose;
      return createElement('div', null, children as never);
    },
    DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
    Tabs: ({ onValueChange, children }: { onValueChange: (kind: string) => void; children?: unknown }) => {
      world.onKind = onValueChange;
      return createElement('div', null, children as never);
    },
    TabsList: pass, TabsTrigger: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: IncomeExportDialog } = await import('./IncomeExportDialog');
const { useIncomeExportSection } = await import('./IncomeExportSection');

const FIGURES = { bargeld_cents: 22626, umsatz_cents: 63619, trinkgeld_cents: 2800, aktionen_cents: 2800 };

/** The database's answer for one week, as `income_invoice_preview` writes it. */
function answer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    segments: [{
      start: '2026-02-02', end: '2026-02-08', ...FIGURES, uber_rows: 20, hand_rows_excluded: 0, days_without_uber: 0,
    }],
    cut_rows: [], hand: { rows: 0, ...FIGURES }, uber_rows: 20, unmatched_rows: 0, days_without_uber: [],
    overlapping: [], completed_day: '2026-02-14', latest_issuable_day: '2026-02-06', issuable_from: '2026-02-16',
    history: 'none', letterhead_complete: true, next_number: null,
    letterhead: { name: 'Muster Fahrdienst GmbH', street_line: 'Musterweg 1', city_line: '12345 Musterstadt' },
    ...overrides,
  };
}

async function render(element: ReturnType<typeof createElement>): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element); });
  await settle();
  return tree;
}

const dialog = () => createElement(IncomeExportDialog, { isAdmin: world.isAdmin, onClose: () => {} });
const pdfButton = (tree: ReactTestRenderer) => buttonsLabelled(tree, 'inc.invoice.download.pdf')[0];
const excelButton = (tree: ReactTestRenderer) => buttonsLabelled(tree, 'inc.invoice.download.excel')[0];
const stepForward = (tree: ReactTestRenderer) =>
  tree.root.find(node => node.type === 'button' && node.props['aria-label'] === 'inc.invoice.preset.next');
const last = <T>(items: T[]): T => items[items.length - 1];
const previewCalls = () => world.rpcs.filter(call => call.name === 'income_invoice_preview');

function Page() {
  const { exportButton, dialog: open } = useIncomeExportSection();
  return createElement('div', null, exportButton, open);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Sunday 15.02.2026 at noon in Berlin: the last completed operating day is Saturday the 14th.
  vi.setSystemTime(new Date('2026-02-15T11:00:00Z'));
  world.rpcs = [];
  world.gate = null;
  world.holds = {};
  world.fileGate = null;
  world.answerFor = null;
  world.answer = answer();
  world.pdfs = [];
  world.excels = [];
  world.isAdmin = false;
  world.scope = { companyId: 'company-1', kind: 'own', mayView: true };
});

describe('the dialog downloads whatever the preview shows', () => {
  it('is open for a period Uber still corrects, a history in rebuild, a cut booking and a bare letterhead', async () => {
    world.answer = answer({
      latest_issuable_day: '2026-01-01', history: 'open', cut_rows: [{ start: '2026-01-30', end: '2026-02-03' }],
      letterhead_complete: false, letterhead: { name: 'Muster Fahrdienst GmbH' }, next_number: null,
      overlapping: [{ number: 7, period_start: '2026-02-02', period_end: '2026-02-08' }],
    });
    const tree = await render(dialog());
    expect(pdfButton(tree).props.disabled).toBe(false);
    expect(excelButton(tree).props.disabled).toBe(false);
    expect(textOf(tree)).toContain('inc.export.hint.correctionWindow');
    expect(textOf(tree)).toContain('inc.export.hint.historyOpen');
    expect(textOf(tree)).toContain('inc.export.hint.cutStretch({"from":"30.01.2026","to":"03.02.2026"})');
    expect(textOf(tree)).toContain('inc.export.hint.letterheadIncomplete');
    await press(pdfButton(tree));
    await press(excelButton(tree));
    expect(world.pdfs).toHaveLength(1);
    expect(world.excels).toHaveLength(1);
    expect(world.rpcs.map(call => call.name)).toEqual(['income_invoice_preview']);
  });

  it('is shut for a period with no Uber row, and says why', async () => {
    world.answer = answer({ uber_rows: 0 });
    const tree = await render(dialog());
    expect(textOf(tree)).toContain('inc.invoice.block.noUberRows');
    expect(pdfButton(tree).props.disabled).toBe(true);
    expect(excelButton(tree).props.disabled).toBe(true);
  });

  it('draws no table and no download when the preview failed', async () => {
    world.answer = { ok: false, reason: 'range_too_long' };
    const tree = await render(dialog());
    expect(tree.root.findAllByType('table')).toHaveLength(0);
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')).toHaveLength(0);
  });
});

describe('a running period', () => {
  it('ends at the last completed day in the preview call and in the printed period', async () => {
    const tree = await render(dialog());
    await act(async () => { world.onKind?.('month'); });
    await settle();
    await press(stepForward(tree));
    await settle();
    const lastCall = last(previewCalls());
    expect(lastCall.args).toMatchObject({ p_from: '2026-02-01', p_to: '2026-02-14' });
    expect(textOf(tree)).toContain('inc.export.hint.running');
    expect(textOf(tree)).toContain('01.02.2026');
    await press(pdfButton(tree));
    expect(last(world.pdfs)[1]).toEqual({ start: '2026-02-01', end: '2026-02-14' });
    await press(excelButton(tree));
    const [preview, printed, createdAt] = last(world.excels) as [InvoicePreview, { start: string; end: string }, Date];
    const model = buildIncomeExportDocument(preview, printed, createdAt);
    expect(model.pdfFileName).toBe('Umsatzuebersicht_Muster_Fahrdienst_GmbH_2026-02-01_2026-02-14.pdf');
    expect(model.excelFileName).toBe('Umsatzuebersicht_Muster_Fahrdienst_GmbH_2026-02-01_2026-02-14.xlsx');
  });

  it('downloads the running week with an overlapping issued document, a bare letterhead and no start number', async () => {
    world.answer = answer({
      segments: [{ start: '2026-02-09', end: '2026-02-14', ...FIGURES, uber_rows: 6, hand_rows_excluded: 0, days_without_uber: 0 }],
      overlapping: [{ number: 7, period_start: '2026-02-09', period_end: '2026-02-15' }],
      letterhead_complete: false, letterhead: { name: 'Muster Fahrdienst GmbH' }, next_number: null,
      latest_issuable_day: '2026-02-06',
    });
    const tree = await render(dialog());
    await press(stepForward(tree));
    await settle();
    expect(last(previewCalls()).args).toMatchObject({ p_from: '2026-02-09', p_to: '2026-02-14' });
    expect(pdfButton(tree).props.disabled).toBe(false);
    expect(excelButton(tree).props.disabled).toBe(false);
    await press(pdfButton(tree));
    await press(excelButton(tree));
    expect(world.pdfs).toHaveLength(1);
    expect(world.excels).toHaveLength(1);
    expect(world.rpcs.every(call => call.name === 'income_invoice_preview')).toBe(true);
  });

  it('says the cut end in the hint, not the chosen end, while the answer is loading', async () => {
    const tree = await render(dialog());
    await act(async () => { world.onKind?.('month'); });
    await press(stepForward(tree));
    const hint = /inc\.export\.hint\.running\(([^)]*)\)/.exec(textOf(tree))?.[1] ?? '';
    expect(hint).toContain('14.02.2026');
    expect(hint).not.toContain('28.02.2026');
  });

  it('does not step past the running period', async () => {
    const tree = await render(dialog());
    await act(async () => { world.onKind?.('month'); });
    await settle();
    await press(stepForward(tree));
    await settle();
    expect(stepForward(tree).props.disabled).toBe(true);
  });

  it('starts on the last complete week', async () => {
    await render(dialog());
    expect(previewCalls()[0].args).toMatchObject({ p_from: '2026-02-02', p_to: '2026-02-08', p_split: 'weekly' });
  });
});

describe('while the preview is read, the fields stay free', () => {
  const dateInputs = (tree: ReactTestRenderer) => tree.root.findAll(node => node.type === 'input' && node.props.type === 'date');

  it('keeps the arrows and the split enabled and the close button reachable while the preview loads', async () => {
    let release!: () => void;
    world.gate = new Promise<void>(resolve => { release = resolve; });
    const tree = await render(dialog());
    expect(world.hideClose).toBe(false);
    expect(stepForward(tree).props.disabled).toBe(false);
    expect(tree.root.findAll(node => node.type === 'select' || (node.type === 'input' && node.props.type === 'radio'))
      .every(node => !node.props.disabled)).toBe(true);
    expect(buttonsLabelled(tree, 'common.close')[0].props.disabled).toBeFalsy();
    await act(async () => { release(); });
    await settle();
  });

  it('keeps the very same, enabled date field after a change, so focus is not lost', async () => {
    // react-test-renderer has no focus; a focused field is lost when it is unmounted or replaced, so the same instance
    // before and after, and never disabled while the preview loads, is the check.
    const hold = new Promise<void>(() => {});
    const tree = await render(dialog());
    await act(async () => { world.onKind?.('custom'); });
    await settle();
    const [from] = dateInputs(tree);
    world.holds['2026-02-03'] = hold;
    await act(async () => { from.props.onChange({ target: { value: '2026-02-03' } }); });
    const [after] = dateInputs(tree);
    expect(after).toBe(from);
    expect(after.props.disabled).toBe(false);
    expect(textOf(tree)).not.toContain('inc.export.hint.ready');
  });

  it('shows the answer of the last of two quick changes, whatever order the answers arrive in', async () => {
    const tree = await render(dialog());
    await act(async () => { world.onKind?.('custom'); });
    await settle();
    let release!: () => void;
    world.holds['2026-02-03'] = new Promise<void>(resolve => { release = resolve; });
    world.answerFor = args => answer({
      segments: [{ start: args.p_from, end: '2026-02-08', ...FIGURES, uber_rows: 20, hand_rows_excluded: 0, days_without_uber: 0 }],
    });
    const [from] = dateInputs(tree);
    await act(async () => { from.props.onChange({ target: { value: '2026-02-03' } }); });
    await act(async () => { dateInputs(tree)[0].props.onChange({ target: { value: '2026-02-04' } }); });
    await settle();
    await act(async () => { release(); });
    await settle();
    expect(textOf(tree)).toContain('04.02.2026');
    expect(textOf(tree)).not.toContain('03.02.2026');
  });

  it('turns the picker off while a file is made, and closing stays possible', async () => {
    let release!: () => void;
    world.fileGate = new Promise<void>(resolve => { release = resolve; });
    const tree = await render(dialog());
    await act(async () => { void pdfButton(tree).props.onClick({}); });
    await settle();
    expect(stepForward(tree).props.disabled).toBe(true);
    expect(pdfButton(tree).props.disabled).toBe(true);
    expect(world.hideClose).toBe(false);
    expect(buttonsLabelled(tree, 'common.close')[0].props.disabled).toBeFalsy();
    await act(async () => { release(); });
    await settle();
    expect(stepForward(tree).props.disabled).toBe(false);
  });
});

describe('who sees the button', () => {
  it('is drawn for a member who may view income, a support session included', async () => {
    for (const kind of ['own', 'support']) {
      world.scope = { companyId: 'company-1', kind, mayView: true };
      const tree = await render(createElement(Page));
      expect(buttonsLabelled(tree, 'inc.export.action')).toHaveLength(1);
    }
  });

  it('is not drawn without the right to view income', async () => {
    world.scope = { companyId: 'company-1', kind: 'own', mayView: false };
    const tree = await render(createElement(Page));
    expect(buttonsLabelled(tree, 'inc.export.action')).toHaveLength(0);
  });

  it('opens the dialog and issues no write', async () => {
    const tree = await render(createElement(Page));
    await press(buttonsLabelled(tree, 'inc.export.action')[0]);
    expect(textOf(tree)).toContain('inc.export.dialog.title');
    expect(world.rpcs.every(call => call.name === 'income_invoice_preview')).toBe(true);
  });
});
