import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callsOf, createFakeSupabase, type FakeAnswer } from '../../test-utils/fakeSupabase';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';

/**
 * The register's reads can overlap: a reload or another company while "Mehr
 * laden" is on its way, or a second click. Every read of the documents is held
 * in flight here and answered in the order a test chooses. Only the newest read
 * may install its answer, its failure or the end of the loading state, and no
 * further page is asked for while a first page is on its way. Every value is
 * invented.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HeldRead {
  offset: number;
  reply: (answer: FakeAnswer) => void;
}

const world = {
  held: [] as HeldRead[],
  rows: new Map<string, unknown>(),
  numbers: 0,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
  },
};

const fake = createFakeSupabase(call => {
  if (call.table === 'income_invoice_documents') {
    const range = call.filters.find(tag => tag.startsWith('range:')) ?? 'range:NaN';
    const offset = Number(range.slice('range:'.length));
    return new Promise<FakeAnswer>(resolve => { world.held.push({ offset, reply: resolve }); });
  }
  // The rows of every document drawn so far; the client keeps those of its page.
  if (call.table === 'income_invoices') return { data: [...world.rows.values()], error: null };
  return { data: [], error: null };
});

vi.mock('../../lib/supabase', () => ({ supabase: fake.client }));
vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/CompanySettingsContext', () => ({ resolveLogoUrl: () => null }));

const { default: IncomeInvoiceList } = await import('./IncomeInvoiceList');
const { DataTable } = await import('../ui');

/** `count` invented documents, newest first, each with one row of the register. */
function documents(prefix: string, count: number): unknown[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `${prefix}-${index + 1}`;
    world.numbers += 1;
    world.rows.set(id, {
      id: `row-${id}`, document_id: id, number: world.numbers,
      period_start: '2026-10-05', period_end: '2026-10-11',
      bargeld_cents: 0, umsatz_cents: 10000, trinkgeld_cents: 0, aktionen_cents: 0,
      status: 'issued', cancel_reason: null,
    });
    return {
      id, period_from: '2026-10-05', period_to: '2026-10-11', split_mode: 'single',
      issued_at: '2026-11-02T09:00:00Z', lh_name: 'Beispiel Fahrdienst GmbH',
      lh_street_line: null, lh_city_line: null, lh_email: null, lh_vat_id: null, lh_logo_path: null,
    };
  });
}

const page = (docs: unknown[]): FakeAnswer => ({ data: docs, error: null });
const failure: FakeAnswer = { data: null, error: { message: 'connection lost' } };

const list = (companyId: string, reloadKey: number) =>
  createElement(IncomeInvoiceList, { companyId, canWrite: false, isAdmin: false, reloadKey });

/** Lets every step a read's answer started run, then React take in what it set. */
async function drain(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  await settle();
}

async function render(companyId = 'company-a'): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(list(companyId, 0)); });
  await drain();
  return tree;
}

async function rerender(tree: ReactTestRenderer, companyId: string, reloadKey: number): Promise<void> {
  await act(async () => { tree.update(list(companyId, reloadKey)); });
  await drain();
}

/** Answers the read made `index`-th (counted from 0) and lets the screen take it in. */
async function answer(index: number, reply: FakeAnswer): Promise<void> {
  await act(async () => { world.held[index].reply(reply); });
  await drain();
}

const table = (tree: ReactTestRenderer) => tree.root.findByType(DataTable);
const shownIds = (tree: ReactTestRenderer) => (table(tree).props.rows as Array<{ id: string }>).map(doc => doc.id);
const moreButton = (tree: ReactTestRenderer) => buttonsLabelled(tree, 'inc.invoice.list.more')[0];
const documentReads = () => callsOf(fake.calls, 'income_invoice_documents', 'select');

const trees: ReactTestRenderer[] = [];
async function mounted(companyId?: string): Promise<ReactTestRenderer> {
  const tree = await render(companyId);
  trees.push(tree);
  return tree;
}

afterEach(async () => {
  for (const tree of trees.splice(0)) await act(async () => { tree.unmount(); });
  world.held = [];
  world.rows.clear();
  world.numbers = 0;
  fake.calls.length = 0;
  vi.restoreAllMocks();
});

describe('overlapping reads of the register', () => {
  it('drops a further page that answers after a reload', async () => {
    const tree = await mounted();
    await answer(0, page(documents('first', 101)));
    expect(shownIds(tree)).toHaveLength(100);

    await press(moreButton(tree));
    await rerender(tree, 'company-a', 1);
    expect(world.held.map(read => read.offset)).toEqual([0, 100, 0]);

    await answer(2, page(documents('reload', 3)));
    await answer(1, page(documents('more', 2)));
    expect(shownIds(tree)).toEqual(['reload-1', 'reload-2', 'reload-3']);
    expect(table(tree).props.loading).toBe(false);
  });

  it("drops a company's first page that answers after another company's", async () => {
    const tree = await mounted('company-a');
    await rerender(tree, 'company-b', 0);
    expect(world.held.map(read => read.offset)).toEqual([0, 0]);

    await answer(1, page(documents('b', 2)));
    await answer(0, page(documents('a', 4)));
    expect(shownIds(tree)).toEqual(['b-1', 'b-2']);
  });

  it('keeps the table loading until the newest read has answered', async () => {
    const tree = await mounted('company-a');
    await rerender(tree, 'company-b', 0);

    await answer(0, page(documents('a', 2)));
    expect(table(tree).props.loading).toBe(true);
    expect(shownIds(tree)).toEqual([]);

    await answer(1, page(documents('b', 1)));
    expect(table(tree).props.loading).toBe(false);
    expect(shownIds(tree)).toEqual(['b-1']);
  });

  it('appends the next page once when "Mehr laden" is pressed twice', async () => {
    const tree = await mounted();
    await answer(0, page(documents('first', 101)));

    await press(moreButton(tree));
    await press(moreButton(tree));
    expect(world.held.map(read => read.offset)).toEqual([0, 100, 100]);

    const more = documents('more', 3);
    await answer(1, page(more));
    await answer(2, page(more));
    const ids = shownIds(tree);
    expect(ids).toHaveLength(103);
    expect(new Set(ids).size).toBe(103);
  });

  it('asks for no further page while a first page is on its way, and for one after it', async () => {
    const tree = await mounted();
    await answer(0, page(documents('first', 101)));

    await rerender(tree, 'company-a', 1);
    expect(moreButton(tree).props.disabled).toBe(true);
    // A click that reaches the handler anyway asks for nothing.
    await press(moreButton(tree));
    expect(documentReads()).toHaveLength(2);

    await answer(1, page(documents('reload', 101)));
    expect(shownIds(tree)).toHaveLength(100);
    expect(shownIds(tree)[0]).toBe('reload-1');
    expect(moreButton(tree).props.disabled).toBe(false);

    // Control: with nothing in flight the further page is asked for and appended.
    await press(moreButton(tree));
    expect(documentReads()).toHaveLength(3);
    expect(documentReads()[2].filters).toContain('range:100');
    await answer(2, page(documents('more', 3)));
    expect(shownIds(tree)).toHaveLength(103);
    expect(shownIds(tree).slice(-3)).toEqual(['more-1', 'more-2', 'more-3']);
  });

  it('shows no failure for an older read that fails after a newer one answered', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tree = await mounted('company-a');
    await rerender(tree, 'company-b', 0);

    await answer(1, page(documents('b', 1)));
    await answer(0, failure);
    expect(textOf(tree)).not.toContain('inc.invoice.list.loadFailed');
    expect(shownIds(tree)).toEqual(['b-1']);
    expect(quiet).not.toHaveBeenCalled();
  });

  it('still shows the failure of the newest read (control)', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tree = await mounted();
    await answer(0, failure);
    expect(textOf(tree)).toContain('inc.invoice.list.loadFailed');
    expect(quiet).toHaveBeenCalled();
  });
});
