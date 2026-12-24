/**
 * The Brutto-Gehälter wizard preselects the drivers who drove in the chosen
 * import. PostgREST caps a response at 1000 rows without an error, so a driver
 * whose rides all lie past that cap was left unticked.
 *
 * Mutation controls: it fails with the old unpaged read, and with
 * `loadDriverConfigs` left out of `initOrLoadReconciliation`'s dependencies
 * (step 2 then builds its ticks from before the rides arrived).
 */
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { de } from '../i18n/de';
import type { FakeCall } from '../test-utils/fakeSupabase';

const fake = vi.hoisted(() => ({ tripReads: [] as string[][], saved: [] as unknown[],
  /** When set, the ride read waits for this before it answers. */
  held: null as Promise<void> | null, failRides: false, reconciliationCalls: 0,
}));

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

function ridesAnswer(call: FakeCall): { data: unknown; error: unknown } {
  const result = fake.failRides ? { data: null, error: { message: 'boom' } } : { data: page(call), error: null };
  // The fake resolves whatever it is given, so a promise delays the answer.
  return fake.held ? fake.held.then(() => result) as unknown as typeof result : result;
}

function answer(call: FakeCall): { data: unknown; error: unknown } {
  switch (call.table) {
    case 'fahrtenbuch_imports':
      return { data: [{ id: 'imp-1', file_name: 'maerz.xlsx', row_count: RIDES.length, imported_at: '2026-04-01T08:00:00Z' }], error: null };
    case 'drivers':
      return { data: [driver('d1'), driver('d2'), driver('d3')], error: null };
    case 'fahrtenbuch_trips':
      fake.tripReads.push(call.filters);
      return ridesAnswer(call);
    case 'historical_reconciliations':
      fake.reconciliationCalls += 1;
      return { data: [{ id: 'rec-1' }], error: null };
    case 'historical_reconciliation_drivers':
      return { data: call.op === 'select' ? fake.saved : null, error: null };
    default:
      return { data: [], error: null };
  }
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(HistoricalReconciliationWizard, { onBack: () => {} })); });
  await settle();
  return tree;
}

const nextButton = (tree: ReactTestRenderer) =>
  tree.root.find(n => n.type === 'button' && textOf(n).trim() === de['rec2.next']);

/** A click as a browser delivers it: a disabled button gets none. */
async function clickNext(tree: ReactTestRenderer) {
  const button = nextButton(tree);
  if (!button.props.disabled) await act(async () => { await button.props.onClick(); });
  await settle();
}

const ticks = (tree: ReactTestRenderer) => tree.root
  .findAll(n => n.type === 'tr' && textOf(n).includes('Fahrer d'))
  .map(row => [textOf(row).match(/Fahrer d\d/)?.[0], row.find(n => n.type === 'input' && n.props.type === 'checkbox').props.checked]);

/** Renders the wizard, goes to step 2 once, and reads each driver's tick. */
async function ticksOnFirstVisit() {
  const tree = await render();
  await clickNext(tree);
  return ticks(tree);
}

beforeEach(() => {
  Object.assign(fake, { saved: [], held: null, failRides: false, reconciliationCalls: 0 });
});

describe('the Brutto wizard waits for the rides before step 2', () => {
  it('builds nothing from a click while the read is in flight, and ticks right after it', async () => {
    let release!: () => void;
    fake.held = new Promise<void>(resolve => { release = resolve; });
    const tree = await render();
    await clickNext(tree);
    expect(fake.reconciliationCalls).toBe(0);
    expect(ticks(tree)).toEqual([]);

    await act(async () => { release(); });
    await settle();
    await clickNext(tree);
    expect(ticks(tree)).toEqual([['Fahrer d1', true], ['Fahrer d2', true], ['Fahrer d3', false]]);
  });

  it('a failed read does not lock the operator on step 1', async () => {
    fake.failRides = true;
    expect(await ticksOnFirstVisit()).toEqual([['Fahrer d1', false], ['Fahrer d2', false], ['Fahrer d3', false]]);
  });
});

describe('the Brutto wizard reads every ride of an import', () => {
  it('ticks a driver whose only ride is past row 1000, and no driver without a ride', async () => {
    const ticked = await ticksOnFirstVisit();
    expect(ticked).toEqual([['Fahrer d1', true], ['Fahrer d2', true], ['Fahrer d3', false]]);
    // Pages only stay disjoint under a total order.
    for (const filters of fake.tripReads) expect(filters.slice(-2)).toEqual(['order:id', `range:${filters[filters.length - 1].split(':')[1]}`]);
  });
});

describe('the Brutto wizard keeps a saved row over the default tick', () => {
  it('unticks a saved excluded driver who has rides, and ticks a saved included one who has none', async () => {
    fake.saved = [
      { driver_id: 'd1', hourly_rate_cents: 1300, target_gross_cents: 0, include_in_reconciliation: false, is_owner_driver: false },
      { driver_id: 'd3', hourly_rate_cents: 1300, target_gross_cents: 0, include_in_reconciliation: true, is_owner_driver: false },
    ];
    expect(await ticksOnFirstVisit()).toEqual([['Fahrer d1', false], ['Fahrer d2', true], ['Fahrer d3', true]]);
  });
});
