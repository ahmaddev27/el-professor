/**
 * The Brutto-Gehälter wizard preselects the drivers who drove in the chosen
 * import. PostgREST caps a response at 1000 rows without an error, so a driver
 * whose rides all lie past that cap was left unticked.
 *
 * Mutation control: with the old unpaged read, the first test fails.
 */
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { de } from '../i18n/de';
import type { FakeCall } from '../test-utils/fakeSupabase';

const fake = vi.hoisted(() => ({ tripReads: [] as string[][] }));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase: make } = await import('../test-utils/fakeSupabase');
  return { supabase: make(call => answer(call)).client };
});
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'c-1' }) }));

import HistoricalReconciliationWizard from './HistoricalReconciliationWizard';

const driver = (id: string) => ({
  id, name: `Fahrer ${id}`, personalnummer: null, employment_type: 'employee',
  driver_usage_type: 'regular', status: 'active', planning_hourly_rate: 13,
});
const ride = (driverId: string) => ({ original_driver_id: driverId, original_driver_name: `Fahrer ${driverId}` });
/** 1000 rides of d1, then one of d2: only a second page reaches d2. */
const RIDES = [...Array.from({ length: 1000 }, () => ride('d1')), ride('d2')];

/** Serves the asked page, and at most 1000 rows to a read that asks for none. */
function page(call: FakeCall) {
  const range = call.filters.find(f => f.startsWith('range:'));
  const from = range ? Number(range.slice('range:'.length)) : 0;
  return RIDES.slice(from, from + 1000);
}

function answer(call: FakeCall): { data: unknown; error: unknown } {
  switch (call.table) {
    case 'fahrtenbuch_imports':
      return { data: [{ id: 'imp-1', file_name: 'maerz.xlsx', row_count: RIDES.length, imported_at: '2026-04-01T08:00:00Z' }], error: null };
    case 'drivers':
      return { data: [driver('d1'), driver('d2'), driver('d3')], error: null };
    case 'fahrtenbuch_trips':
      fake.tripReads.push(call.filters);
      return { data: page(call), error: null };
    case 'historical_reconciliations':
      return { data: [{ id: 'rec-1', use_inhaber: false }], error: null };
    default:
      return { data: [], error: null };
  }
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

describe('the Brutto wizard reads every ride of an import', () => {
  it('ticks a driver whose only ride is past row 1000, and no driver without a ride', async () => {
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(createElement(HistoricalReconciliationWizard, { onBack: () => {} })); });
    await settle();
    const click = async (label: string) => {
      const button = tree.root.find(n => n.type === 'button' && textOf(n).trim() === label);
      await act(async () => { await button.props.onClick(); });
      await settle();
    };
    // The defaults are built by a callback memoized before the rides arrive; the
    // saved `use_inhaber` renews it on the first visit, so the second one reads them.
    await click(de['rec2.next']);
    await click(de['common.back']);
    await click(de['rec2.next']);

    const ticked = tree.root
      .findAll(n => n.type === 'tr' && textOf(n).includes('Fahrer d'))
      .map(row => [textOf(row).match(/Fahrer d\d/)?.[0], row.find(n => n.type === 'input' && n.props.type === 'checkbox').props.checked]);
    expect(ticked).toEqual([['Fahrer d1', true], ['Fahrer d2', true], ['Fahrer d3', false]]);
    // Pages only stay disjoint under a total order.
    for (const filters of fake.tripReads) expect(filters.slice(-2)).toEqual(['order:id', `range:${filters[filters.length - 1].split(':')[1]}`]);
  });
});
