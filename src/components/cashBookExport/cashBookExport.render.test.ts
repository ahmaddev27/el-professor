import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import { MONTH, ledgerClient } from '../../utils/cashBookExport/testLedger';

const world = vi.hoisted(() => ({
  fake: null as unknown,
  files: [] as string[],
  pdfs: 0,
  workbooks: 0,
  gate: null as null | Promise<void>,
  onKind: null as null | ((kind: string) => void),
  dialog: { onOpenChange: null as null | ((open: boolean) => void), hideClose: false, escape: null as null | ((event: unknown) => void), outside: null as null | ((event: unknown) => void) },
  translation: { t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key) },
}));

vi.mock('../../lib/supabase', () => ({ get supabase() { return world.fake; } }));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/CompanySettingsContext', () => ({
  resolveLogoUrl: () => null,
  useOptionalCompanySettings: () => null,
}));
vi.mock('../../utils/browserDownload', () => ({
  triggerDownload: (_: Blob, name: string) => { world.files.push(name); },
}));
vi.mock('../../utils/periodExport/pdfFrame', () => ({
  renderTablePdf: () => { world.pdfs += 1; return new Blob(); },
}));
vi.mock('../../utils/serviceWorkbookDownload', () => ({
  deliverStyledWorkbook: async (build: () => Promise<unknown>) => { await build(); await world.gate; world.workbooks += 1; },
}));
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    Dialog: ({ open, onOpenChange, children }: { open: boolean; onOpenChange?: (open: boolean) => void; children?: unknown }) => {
      world.dialog.onOpenChange = onOpenChange ?? null;
      return open ? createElement('div', null, children as never) : null;
    },
    DialogContent: ({ hideClose, onEscapeKeyDown, onInteractOutside, children }: {
      hideClose?: boolean; onEscapeKeyDown?: (event: unknown) => void; onInteractOutside?: (event: unknown) => void; children?: unknown;
    }) => {
      Object.assign(world.dialog, { hideClose: !!hideClose, escape: onEscapeKeyDown ?? null, outside: onInteractOutside ?? null });
      return createElement('div', null, children as never);
    },
    DialogFooter: ({ children }: { children?: unknown }) => createElement('div', { 'data-footer': true }, children as never),
    DialogHeader: pass, DialogTitle: pass, DialogDescription: pass,
    Tabs: ({ onValueChange, children }: { onValueChange: (kind: string) => void; children?: unknown }) => {
      world.onKind = onValueChange;
      return createElement('div', null, children as never);
    },
    TabsList: pass, TabsTrigger: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: CashBookExportButton } = await import('./CashBookExportButton');

async function open(ledgerInScope = true): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(CashBookExportButton, { companyId: 'company-1', ledgerInScope }));
  });
  const [button] = buttonsLabelled(tree, 'cashBook.export.button');
  if (!button.props.disabled) await press(button);
  return tree;
}

describe('the Kassenübersicht export for the tax adviser', () => {
  beforeEach(() => Object.assign(world, { fake: ledgerClient(MONTH).client, files: [], pdfs: 0, workbooks: 0 }));

  it('is off, with the page sentence as its reason, while the payouts are out of scope', async () => {
    const tree = await open(false);
    const [button] = buttonsLabelled(tree, 'cashBook.export.button');
    expect(button.props.disabled).toBe(true);
    expect(button.props.title).toBe('bargeld.ledgerUnavailable');
    expect(textOf(tree)).not.toContain('cashBook.export.summaryTitle');
  });

  it('says what the file holds: a weekly summary for the tax adviser', async () => {
    const tree = await open();
    expect(textOf(tree)).toContain('cashBook.export.summaryTitle');
    expect(textOf(tree)).toContain('cashBook.export.summaryDescription');
  });

  it('draws the PDF and the workbook after a complete read', async () => {
    const tree = await open();
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    await settle();
    await press(buttonsLabelled(tree, 'inc.invoice.download.excel')[0]);
    await settle();
    expect(world.pdfs).toBe(1);
    expect(world.workbooks).toBe(1);
    expect(world.files).toHaveLength(1);
    expect(world.files[0]).toMatch(/^Kassenuebersicht_.*\.pdf$/);
  });

  it.each(['income', 'receipts', 'cash_movements'])('one failed read of %s gives no document and the page sentence', async table => {
    world.fake = ledgerClient(MONTH, table).client;
    const tree = await open();
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    await settle();
    await press(buttonsLabelled(tree, 'inc.invoice.download.excel')[0]);
    await settle();
    expect(world.pdfs).toBe(0);
    expect(world.workbooks).toBe(0);
    expect(world.files).toEqual([]);
    expect(textOf(tree)).toContain('bargeld.loadFailed');
  });

  it('works again after a failed read, and the sentence goes with the next try', async () => {
    const broken = ledgerClient(MONTH, 'receipts');
    world.fake = broken.client;
    const tree = await open();
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    expect(textOf(tree)).toContain('bargeld.loadFailed');
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0].props.disabled).toBe(false);
    expect(buttonsLabelled(tree, 'inc.invoice.download.excel')[0].props.disabled).toBe(false);
    world.fake = ledgerClient(MONTH).client;
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    expect(world.pdfs).toBe(1);
    expect(textOf(tree)).not.toContain('bargeld.loadFailed');
  });
});

describe('a running period', () => {
  // world.files is emptied here: a name left by an earlier test is not this test's file.
  beforeEach(() => {
    Object.assign(world, { files: [], pdfs: 0, workbooks: 0 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-18T12:00:00+01:00') });
  });
  afterEach(() => vi.useRealTimers());
  const forward = (tree: ReactTestRenderer) =>
    tree.root.find(node => node.type === 'button' && node.props['aria-label'] === 'inc.invoice.preset.next');

  it('prints the running week up to today and says so', async () => {
    const tree = await open();
    await press(forward(tree));
    expect(textOf(tree)).toContain('cashBook.export.hint.running');
    expect(textOf(tree)).toMatch(/cashBook\.export\.hint\.running\(.*16\.11\.2026 – 18\.11\.2026/);
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0].props.disabled).toBe(false);
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    expect(world.files[0]).toMatch(/16\.11\.2026_18\.11\.2026\.pdf$/);
  });

  it('prints the running month up to today', async () => {
    const tree = await open();
    await act(async () => { world.onKind?.('month'); });
    await press(forward(tree));
    expect(textOf(tree)).toMatch(/cashBook\.export\.hint\.running\(.*01\.11\.2026 – 18\.11\.2026/);
    expect(buttonsLabelled(tree, 'inc.invoice.download.excel')[0].props.disabled).toBe(false);
    await press(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0]);
    expect(world.files[0]).toMatch(/01\.11\.2026_18\.11\.2026\.pdf$/);
  });

  it('says why a period that begins tomorrow cannot be printed', async () => {
    const tree = await open();
    await act(async () => { world.onKind?.('custom'); });
    const inputs = tree.root.findAll(node => node.type === 'input');
    await act(async () => { inputs[0].props.onChange({ target: { value: '2026-11-19' } }); });
    await act(async () => { inputs[1].props.onChange({ target: { value: '2026-11-25' } }); });
    expect(textOf(tree)).toContain('cashBook.export.block.future');
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0].props.disabled).toBe(true);
    expect(textOf(tree)).not.toContain('cashBook.export.hint.running');
  });
});

describe('while the document is made', () => {
  const footerButtons = (tree: ReactTestRenderer, label: string) =>
    tree.root.findByProps({ 'data-footer': true }).findAll(node => node.type === 'button' && node.children.join('').includes(label));

  it('stands the buttons in the footer beside "close"', async () => {
    const tree = await open();
    expect(footerButtons(tree, 'inc.invoice.download.pdf')).toHaveLength(1);
    expect(footerButtons(tree, 'inc.invoice.download.excel')).toHaveLength(1);
    expect(footerButtons(tree, 'common.close')).toHaveLength(1);
  });

  it('turns the buttons and the picker off but never closing', async () => {
    let release!: () => void;
    world.gate = new Promise<void>(resolve => { release = resolve; });
    const tree = await open();
    await act(async () => { void buttonsLabelled(tree, 'inc.invoice.download.excel')[0].props.onClick({}); });
    await settle();
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0].props.disabled).toBe(true);
    expect(buttonsLabelled(tree, 'inc.invoice.download.excel')[0].props.disabled).toBe(true);
    expect(tree.root.find(node => node.type === 'button' && node.props['aria-label'] === 'inc.invoice.preset.next').props.disabled).toBe(true);
    expect(buttonsLabelled(tree, 'common.close')[0].props.disabled).toBeFalsy();
    expect(world.dialog.hideClose).toBe(false);
    expect(world.dialog.escape).toBeNull();
    expect(world.dialog.outside).toBeNull();
    await act(async () => { world.dialog.onOpenChange?.(false); });
    expect(buttonsLabelled(tree, 'common.close')).toHaveLength(0);
    release();
    await settle();
    world.gate = null;
  });

  it('is off, with the page sentence, when the payouts leave scope while it is open', async () => {
    const tree = await open();
    await act(async () => { tree.update(createElement(CashBookExportButton, { companyId: 'company-1', ledgerInScope: false })); });
    expect(textOf(tree)).toContain('bargeld.ledgerUnavailable');
    expect(buttonsLabelled(tree, 'inc.invoice.download.pdf')[0].props.disabled).toBe(true);
    expect(buttonsLabelled(tree, 'inc.invoice.download.excel')[0].props.disabled).toBe(true);
  });
});
