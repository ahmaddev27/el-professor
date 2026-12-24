/**
 * The Abnahme-Diagnose counts and checks every trip of a planning run.
 * PostgREST caps a response at 1000 rows without an error, so a larger run was
 * judged on a truncated set and reported errors it does not have.
 *
 * Mutation control: with the old unpaged read, the first test fails.
 */
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { translate } from '../i18n';
import type { FakeCall } from '../test-utils/fakeSupabase';

const fake = vi.hoisted(() => ({ tripReads: [] as string[][], failTrips: false }));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase: make } = await import('../test-utils/fakeSupabase');
  return { supabase: make(call => answer(call)).client };
});
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ platformCan: () => true }) }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate: tr } = await import('../i18n');
  const value = { language: 'de', t: (key: never, vars?: never) => tr('de', key, vars) };
  return { useTranslation: () => value };
});

const { default: AbnahmeDiagnosticPage } = await import('./AbnahmeDiagnosticPage');

const TRIPS = Array.from({ length: 1001 }, (_, i) => ({
  id: `t-${String(i).padStart(4, '0')}`, trip_date: '2026-03-10', start_time: '08:00:00', end_time: '08:10:00',
  actual_work_minutes: 10, assigned_driver_id: 'd1', assigned_driver_name: 'Fahrer d1',
  assignment_block_id: 'b-1', is_canceled: false, original_driver_name: 'Fahrer d1',
}));

/** Serves the asked page, and at most 1000 rows to a read that asks for none. */
function page(call: FakeCall) {
  const range = call.filters.find(f => f.startsWith('range:'));
  const from = range ? Number(range.slice('range:'.length)) : 0;
  return TRIPS.slice(from, from + 1000);
}

function answer(call: FakeCall): { data: unknown; error: unknown } {
  if (call.table === 'company_planning_runs') {
    return { data: { id: 'run-1', status: 'applied', company_id: 'c-1', applied_at: null, apply_summary_json: null }, error: null };
  }
  if (call.table !== 'fahrtenbuch_trips') return { data: [], error: null };
  fake.tripReads.push(call.filters);
  return fake.failTrips ? { data: null, error: { message: 'boom' } } : { data: page(call), error: null };
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function runDiagnostic(): Promise<string> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(AbnahmeDiagnosticPage)); });
  const run = tree.root.find(n => n.type === 'button' && textOf(n).includes('Diagnose starten'));
  await act(async () => { await run.props.onClick(); });
  return textOf(tree.root);
}

beforeEach(() => {
  fake.tripReads.length = 0;
  fake.failTrips = false;
});

describe('the Abnahme-Diagnose reads every trip of the run', () => {
  it('counts 1001 trips from two pages, under a total order', async () => {
    const text = await runDiagnostic();
    // The fixed expectation is not met by invented trips; the figure it reports is the point.
    expect(text).toContain('1001');
    expect(fake.tripReads.map(f => f.slice(-2))).toEqual([
      ['order:id', 'range:0'],
      ['order:id', 'range:1000'],
    ]);
  });

  it('reports a failed read in the database’s words', async () => {
    fake.failTrips = true;
    const text = await runDiagnostic();
    expect(text).toContain(translate('de', 'diag.errTripQueryFailed', { message: 'boom' }));
    expect(text).not.toContain('Fehler beim Laden');
  });
});
