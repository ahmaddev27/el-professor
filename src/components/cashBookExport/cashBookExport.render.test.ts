import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import { MONTH, ledgerClient } from '../../utils/cashBookExport/testLedger';

const world = vi.hoisted(() => ({
  fake: null as unknown,
  files: [] as string[],
  pdfs: 0,
  workbooks: 0,
  translation: { t: (key: string) => key },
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
  deliverStyledWorkbook: async (build: () => Promise<unknown>) => { await build(); world.workbooks += 1; },
}));
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
    Tabs: pass, TabsList: pass, TabsTrigger: pass,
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

describe('the Kassenbuch export for the accountant', () => {
  beforeEach(() => Object.assign(world, { fake: ledgerClient(MONTH).client, files: [], pdfs: 0, workbooks: 0 }));

  it('is off, with the page sentence as its reason, while the payouts are out of scope', async () => {
    const tree = await open(false);
    const [button] = buttonsLabelled(tree, 'cashBook.export.button');
    expect(button.props.disabled).toBe(true);
    expect(button.props.title).toBe('bargeld.ledgerUnavailable');
    expect(textOf(tree)).not.toContain('cashBook.export.title');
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
    expect(world.files[0]).toMatch(/^Kassenbuch_.*\.pdf$/);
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
});
