import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import { sampleInvoice } from '../../utils/incomeInvoice/sampleInvoice';
import { samplePreview } from '../../utils/incomeInvoice/samplePreview';
import type { InvoicePreview } from '../../utils/incomeInvoice/types';

/**
 * The Umsatzrechnung screen: what stops an issue, what is drawn for whom, a
 * failed list, and a refusal for figures that moved. The database is mocked at
 * the client's seam; every name is invented.
 */

const world = vi.hoisted(() => ({
  previews: [] as unknown[],
  issues: [] as unknown[],
  previewCalls: 0,
  issueCalls: [] as string[],
  pendingIds: new Map<string, string>(),
  idsDrawn: 0,
  listFails: false,
  isAdmin: false,
  scope: { companyId: 'company-1', kind: 'own' as string, mayEdit: true },
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
  },
}));

vi.mock('../../lib/incomeInvoiceClient', async () => ({
  INVOICE_ERROR_KEYS: new Proxy({}, { get: (_, reason) => `error.${String(reason)}` }),
  previewInvoice: async () => {
    world.previewCalls += 1;
    return world.previews[Math.min(world.previewCalls, world.previews.length) - 1];
  },
  issueInvoice: async (input: { requestId: string }) => {
    world.issueCalls.push(input.requestId);
    return world.issues.shift();
  },
  loadInvoicePage: async () => {
    if (world.listFails) throw new Error('no connection');
    return { documents: [sampleInvoice(2)], hasMore: false };
  },
  loadSeries: async () => ({ startNumber: 100, nextNumber: 102 }),
  setStartNumber: async () => ({ ok: true, value: 100 }),
  cancelInvoices: async () => ({ ok: true, value: 1 }),
  requestIdFor: (attempt: string) => {
    const id = world.pendingIds.get(attempt) ?? `request-${++world.idsDrawn}`;
    world.pendingIds.set(attempt, id);
    return id;
  },
  hasRequestId: (attempt: string) => world.pendingIds.has(attempt),
  forgetRequestId: (attempt: string) => { world.pendingIds.delete(attempt); },
}));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: world.isAdmin }) }));
vi.mock('../../contexts/CompanySettingsContext', () => ({ resolveLogoUrl: () => null }));
vi.mock('../../hooks/useCompanyScope', () => ({
  useCompanyScope: () => ({
    companyId: world.scope.companyId, kind: world.scope.kind, can: () => world.scope.mayEdit,
  }),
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
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
    Tabs: pass, TabsList: pass, TabsTrigger: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: IncomeInvoiceDialog } = await import('./IncomeInvoiceDialog');
const { useIncomeInvoiceSection } = await import('./IncomeInvoiceSection');

const ready = (overrides: Partial<InvoicePreview> = {}) => ({ ok: true, value: samplePreview(overrides) });

async function render(element: ReturnType<typeof createElement>): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element); });
  await settle();
  return tree;
}

const dialog = () => createElement(IncomeInvoiceDialog, {
  companyId: 'company-1', isAdmin: world.isAdmin, onClose: () => {}, onIssued: () => {},
});

function Page() {
  const { createButton, section } = useIncomeInvoiceSection();
  return createElement('div', null, createButton, section);
}

const issueButton = (tree: ReactTestRenderer) => buttonsLabelled(tree, 'inc.invoice.issue')[0];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
  world.previews = [ready()];
  world.issues = [];
  world.previewCalls = 0;
  world.issueCalls = [];
  world.pendingIds.clear();
  world.idsDrawn = 0;
  world.listFails = false;
  world.isAdmin = false;
  world.scope = { companyId: 'company-1', kind: 'own', mayEdit: true };
});

describe('the dialog', () => {
  it('lets a clean preview be issued and names the numbers', async () => {
    world.issues = [{ ok: true, value: { documentId: 'document-1', numbers: [100] } }];
    const tree = await render(dialog());
    expect(issueButton(tree).props.disabled).toBe(false);
    await press(issueButton(tree));
    expect(world.issueCalls).toEqual(['request-1']);
    expect(textOf(tree)).toContain('inc.invoice.issued({"first":100,"last":100})');
  });

  it.each([
    ['correction window', { latestIssuableDay: '2026-01-01' }, 'inc.invoice.block.correctionWindow'],
    ['history rebuild', { history: 'open' as const }, 'inc.invoice.block.historyOpen'],
    ['cut row', { cutRows: [{ start: '2026-01-01', end: '2026-01-07' }] }, 'inc.invoice.block.multiDayCut'],
    ['overlap', { overlapping: [{ number: 7, start: '2026-01-05', end: '2026-01-11' }] }, 'inc.invoice.block.overlap'],
    ['no Uber rows', { uberRows: 0 }, 'inc.invoice.block.noUberRows'],
    ['no start number', { nextNumber: null }, 'inc.invoice.block.seriesNotSetAdmin'],
    ['letterhead', { letterheadComplete: false }, 'inc.invoice.block.letterheadIncomplete'],
  ])('does not issue over a %s', async (_name, overrides, message) => {
    world.previews = [ready(overrides)];
    const tree = await render(dialog());
    expect(textOf(tree)).toContain(message);
    expect(issueButton(tree).props.disabled).toBe(true);
  });

  it('reads the preview again when the figures moved, and says so', async () => {
    world.issues = [{ ok: false, reason: 'figures_changed' }];
    const tree = await render(dialog());
    await press(issueButton(tree));
    expect(world.previewCalls).toBe(2);
    expect(textOf(tree)).toContain('error.figures_changed');
  });

  it('drops the id of a cancelled document and asks again with a new one', async () => {
    world.issues = [
      { ok: false, reason: 'request_cancelled' },
      { ok: true, value: { documentId: 'document-1', numbers: [103] } },
    ];
    const tree = await render(dialog());
    await press(issueButton(tree));
    expect(world.issueCalls).toEqual(['request-1', 'request-2']);
    expect(textOf(tree)).toContain('inc.invoice.issued({"first":103,"last":103})');
    expect(world.pendingIds.size).toBe(0);
  });

  it('refreshes the register and drops the id when a lost response had committed', async () => {
    const onIssued = vi.fn();
    world.previews = [ready(), ready({ overlapping: [{ number: 100, start: '2026-01-05', end: '2026-01-11' }] })];
    world.issues = [{ ok: false, reason: 'no_response' }];
    const tree = await render(createElement(IncomeInvoiceDialog, {
      companyId: 'company-1', isAdmin: false, onClose: () => {}, onIssued,
    }));
    await press(issueButton(tree));
    expect(onIssued).toHaveBeenCalledTimes(1);
    expect(world.pendingIds.size).toBe(0);
  });

  it('keeps the id while a lost response shows no invoice', async () => {
    world.issues = [{ ok: false, reason: 'no_response' }];
    const tree = await render(dialog());
    await press(issueButton(tree));
    expect(world.pendingIds.size).toBe(1);
  });

  it('shows no table when the preview failed', async () => {
    world.previews = [{ ok: false, reason: 'no_response' }];
    const tree = await render(dialog());
    expect(tree.root.findAllByType('table')).toHaveLength(0);
    expect(issueButton(tree).props.disabled).toBe(true);
  });
});

describe('who sees what', () => {
  it('draws no create button without the right to write income, or inside a platform context', async () => {
    for (const scope of [{ kind: 'own', mayEdit: false }, { kind: 'support', mayEdit: true }]) {
      world.scope = { companyId: 'company-1', ...scope };
      const tree = await render(createElement(Page));
      expect(buttonsLabelled(tree, 'inc.invoice.action.create')).toHaveLength(0);
    }
  });

  it('draws cancel and the number series for an administrator alone', async () => {
    const member = await render(createElement(Page));
    expect(buttonsLabelled(member, 'inc.invoice.action.create')).toHaveLength(1);
    expect(buttonsLabelled(member, 'inc.invoice.cancel.action')).toHaveLength(0);
    world.isAdmin = true;
    const admin = await render(createElement(Page));
    expect(buttonsLabelled(admin, 'inc.invoice.cancel.action')).toHaveLength(1);
    expect(textOf(admin)).toContain('inc.invoice.series.next');
  });

  it('claims nothing when the list cannot be read', async () => {
    world.listFails = true;
    const tree = await render(createElement(Page));
    expect(textOf(tree)).toContain('inc.invoice.list.loadFailed');
    expect(textOf(tree)).not.toContain('inc.invoice.list.empty');
    expect(tree.root.findAllByType('table')).toHaveLength(0);
  });
});
