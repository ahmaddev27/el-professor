import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { formatEuroCents } from '../components/ui/format';
import { MONTH, COMPANY, ledgerClient } from '../utils/cashBookExport/testLedger';
import { CASH_BOOK_LABELS } from '../utils/cashBookExport/documentText';
import { buildCashBookDocument } from '../utils/cashBookExport/documentModel';
import { loadCashLedger } from '../utils/cashBookExport/loadCashLedger';

/**
 * The page's cards and the Kassenbuch document are one read and one summary. This renders the real page over the
 * same invented month the document is built from, and compares what the cards print with what the document carries.
 */

const world = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../lib/supabase', () => ({ get supabase() { return world.fake; } }));
// One stable object per mock: the page's load effect depends on `user` and the contexts, so a fresh object on
// every call would reload for ever.
const stable = vi.hoisted(() => {
  const company = 'c0ffee00-0000-4000-8000-000000000001';
  return {
    auth: { user: { email: 'inhaber@example.com' }, loading: false, companyId: company, can: () => true },
    toast: { showToast: () => undefined },
    picker: { table: () => undefined },
    admin: {
      effectiveCompanyId: company, isViewingAsCompany: false, platformReadsCompanyData: false, ownCompanyReadable: true,
    },
  };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => stable.auth }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => stable.toast }));
vi.mock('../contexts/ExportPickerContext', () => ({ useColumnPickerExport: () => stable.picker }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => stable.admin }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => translate('de', key, vars) };
  return { useTranslation: () => value };
});
// react-test-renderer has no DOM, and Radix's Select reads HTMLFormElement: the filters are not under test.
vi.mock('../components/ui', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const passThrough = ({ children }: { children?: unknown }) => (children ?? null);
  return {
    ...actual, Select: passThrough, SelectContent: () => null, SelectItem: () => null,
    SelectTrigger: () => null, SelectValue: () => null,
  };
});
vi.mock('../components/CashEntryDialog', () => ({ default: () => null }));

const { default: BargeldbestandPage } = await import('./BargeldbestandPage');

const textIn = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textIn).join('');

describe('BargeldbestandPage cards', () => {
  it('print the very figures the Kassenbuch document carries for the same entries', async () => {
    // The page opens on today's month: pin it to the fixture's, or rows of other months would show.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T12:00:00'));
    world.fake = ledgerClient(MONTH).client;
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(BargeldbestandPage)); });
    const page = textIn(tree.root).replace(/\s/g, ' ');

    const entries = await loadCashLedger({
      client: ledgerClient(MONTH).client as never, companyId: COMPANY, from: '2026-11-01', to: '2026-11-30',
      ledgerInScope: true, labels: CASH_BOOK_LABELS, loadLabels: { income: 'a', belege: 'b', movements: 'c' },
    });
    // the fixture holds rows of the months around; the bounds must keep them out
    expect(entries.map(e => e.id)).not.toContain('iOct');
    expect(entries.map(e => e.id)).not.toContain('iDec');
    const doc = buildCashBookDocument({ entries, from: '2026-11-01', to: '2026-11-30', companyName: 'X', letterheadLines: [] });
    const cents = (label: string) => doc.block.find(b => b.label === label)!.cents;
    vi.useRealTimers();
    const shown = (value: number) => formatEuroCents(value).replace(/\s/g, ' ');

    expect(page).toContain(shown(cents('Bareinnahmen')));
    expect(page).toContain(shown(-cents('Belege')));
    expect(page).toContain(shown(-cents('Gehälter bar')));
    expect(page).toContain(shown(cents('Einzahlungen') + cents('Auszahlungen')));
    expect(page).toContain(shown(doc.saldo.cents));
  });
});
