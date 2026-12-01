import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TARIFF_TRIP_COLUMNS, tariffWindow, type TariffTripRow } from './fareTariff';
import { loadTariffTripRows, type TariffLoaderClient } from './fareTariffLoader';

/**
 * The fare tariff reads the company's real trips and nothing that says what
 * the company earned (01.12.2026): no Uber figure, no share, no tip, no cash,
 * no income row. The rule is checked on the source, so a later import of the
 * reconciliation or a column added to the select fails here before any fare
 * moves. The checker runs on a mutated copy of the source in the same file, so
 * it is shown to bite.
 */

const here = import.meta.dirname;
const TARIFF_FILES = ['fareTariff.ts', 'fareTariffLoader.ts'];
const source = (file: string) => readFileSync(path.join(here, file), 'utf8');

/** Every module the two files may import, and whether only its types. */
const ALLOWED_IMPORTS: Record<string, 'value' | 'type'> = {
  '../money': 'value',
  './period': 'value',
  '../fetchAllPaginated': 'value',
  '../../lib/supabase': 'type',
  './fareTariff': 'value',
};

/** Words that name an earnings figure, or the code that holds one. */
const FORBIDDEN = [
  'umsatz', 'tip_amount', 'cash_amount', 'online_amount', 'action_amount', 'trinkgeld', 'bargeld',
  'reconciliation', 'uberImport', 'monthlyRate', 'revenue', 'figures', 'monthTotals', 'shareSetting', 'from(\'income',
];

/** The code of a file without its comments, so the rule reads what runs and the prose may say what it never reads. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

function violations(file: string, text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/^import\s+(type\s+)?[\s\S]*?from\s+'([^']+)';/gm)) {
    const allowed = ALLOWED_IMPORTS[m[2]];
    if (!allowed) found.push(`${file}: imports ${m[2]}`);
    else if (allowed === 'type' && !m[1]) found.push(`${file}: imports values from ${m[2]}`);
  }
  const body = code(text).toLowerCase();
  for (const word of FORBIDDEN) if (body.includes(word.toLowerCase())) found.push(`${file}: names ${word}`);
  return found;
}

const SELECT_FORBIDDEN = ['umsatz', 'tip', 'cash', 'online', 'action', 'income', 'share', 'bargeld', 'trinkgeld', 'payment', 'amount_'];
const selectViolations = (columns: string) => SELECT_FORBIDDEN.filter(word => columns.toLowerCase().includes(word));

describe('the fare tariff reads no earnings figure', () => {
  it('imports only from its allow-list and names no earnings figure in its code', () => {
    for (const file of TARIFF_FILES) expect(violations(file, source(file)), file).toEqual([]);
  });

  it('selects no earnings column', () => {
    expect(selectViolations(TARIFF_TRIP_COLUMNS)).toEqual([]);
    expect(TARIFF_TRIP_COLUMNS).toContain('price_amount');
  });

  it('control: an import of the reconciliation, a value import of the client and a select of the tip are each reported', () => {
    const tariff = source('fareTariff.ts');
    expect(violations('fareTariff.ts', `import { reconcileMonth } from './reconciliation';\n${tariff}`))
      .toContain('fareTariff.ts: imports ./reconciliation');
    expect(violations('fareTariffLoader.ts', source('fareTariffLoader.ts').replace("import type { supabase }", 'import { supabase }')))
      .toContain('fareTariffLoader.ts: imports values from ../../lib/supabase');
    expect(violations('fareTariff.ts', `${tariff}\nconst x = row.umsatzCents;\n`)).toContain('fareTariff.ts: names umsatz');
    expect(selectViolations(`${TARIFF_TRIP_COLUMNS}, tip_amount`)).toEqual(['tip']);
  });
});

// ── The loader: the caller's client, the real trips, every page ─────────────

interface Call { table: string; select: string; filters: string[]; range: [number, number] | null }

function fakeClient(total: number, calls: Call[]): TariffLoaderClient {
  const rows: TariffTripRow[] = Array.from({ length: total }, (_, i) => ({
    id: `r-${String(i).padStart(5, '0')}`, trip_date: '2026-09-01', start_at: '2026-09-01T08:00:00Z', end_at: '2026-09-01T08:20:00Z',
    price_amount: '15.00', km: '5', trip_status: 'completed', is_canceled: false, is_simulated: false,
  }));
  const from = (table: string) => {
    const call: Call = { table, select: '', filters: [], range: null };
    calls.push(call);
    const chain = {
      select(columns: string) { call.select = columns; return chain; },
      eq(column: string, value: unknown) { call.filters.push(`eq:${column}=${String(value)}`); return chain; },
      gte(column: string, value: unknown) { call.filters.push(`gte:${column}=${String(value)}`); return chain; },
      lte(column: string, value: unknown) { call.filters.push(`lte:${column}=${String(value)}`); return chain; },
      order(column: string) { call.filters.push(`order:${column}`); return chain; },
      range(a: number, b: number) {
        call.range = [a, b];
        return Promise.resolve({ data: rows.slice(a, b + 1), error: null });
      },
    };
    return chain;
  };
  return { from } as unknown as TariffLoaderClient;
}

describe('loadTariffTripRows', () => {
  it('reads the company\'s completed, non-simulated trips of the window, padded by two days, ordered by id', async () => {
    const calls: Call[] = [];
    await loadTariffTripRows('company-1', 2026, 10, fakeClient(3, calls));
    const span = tariffWindow(2026, 10)!.query;
    expect(calls[0].table).toBe('fahrtenbuch_trips');
    expect(calls[0].select).toBe(TARIFF_TRIP_COLUMNS);
    expect(calls[0].filters).toEqual([
      'eq:company_id=company-1', 'eq:is_simulated=false', 'eq:is_canceled=false', 'eq:trip_status=completed',
      `gte:trip_date=${span.from}`, `lte:trip_date=${span.to}`, 'order:id',
    ]);
    expect(span).toEqual({ from: '2026-04-29', to: '2026-11-02' });
  });

  it('pages past the 1000 rows PostgREST answers without an error', async () => {
    const calls: Call[] = [];
    const rows = await loadTariffTripRows('company-1', 2026, 10, fakeClient(2345, calls));
    expect(rows).toHaveLength(2345);
    expect(calls.length).toBeGreaterThan(1);
  });

  it('control: one page alone would have lost the rows after the first thousand', async () => {
    const calls: Call[] = [];
    await loadTariffTripRows('company-1', 2026, 10, fakeClient(2345, calls));
    const first = calls[0].range!;
    expect(first[1] - first[0] + 1).toBeLessThan(2345);
  });

  it('refuses a month that is not a calendar month', async () => {
    await expect(loadTariffTripRows('company-1', 2026, 0, fakeClient(0, []))).rejects.toThrow(/not a calendar month/);
  });
});
