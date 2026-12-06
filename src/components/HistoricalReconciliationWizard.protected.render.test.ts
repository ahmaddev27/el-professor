/**
 * Protected trips (geschützte Fahrten) through the Brutto-Gehälter wizard
 * (`HistoricalReconciliationWizard`), rendered on a scripted Supabase client and
 * clicked through from the month to the documents, as an operator does.
 *
 * Rule preserved (owner, 06.12.2026, PR 2 default 9): a protected trip is
 * carried, not planned. The owner repair (`buildDayBlocks` / `canMoveToOwner`)
 * leaves a day holding one with its driver whatever the target says, both
 * export paths write a protected trip exactly as stored (its original driver
 * name), and the day left behind is an amber note, never a blocker of its own.
 *
 * The month: driver d1 has a protected day (10.03., 8 h) and an ordinary day
 * (12.03., 2 h) at 13,00 € an hour against a target of 110,00 €. Both days
 * together are over the target, so the repair moves one day to the owner. The
 * protected day comes first, so without the rule it is the one that moves.
 *
 * Mutation controls (each was run by hand; the named test fails):
 *  - drop the `block.trips.some(isProtectedRide)` branch of the repair loop
 *    → "the repair leaves the protected day with its driver"
 *  - that, and drop `if (isProtectedRide(trip)) return trip;` from both export
 *    maps → "the edited Fahrtenbuch keeps the protected trip's original name"
 *  - drop the guard of either export map alone (`handleExportFahrtenbuch`,
 *    then `handleExportAllItems`)
 *    → "a protected trip is written as stored, even when its name is spelt
 *       differently from the driver's"
 *  - drop the `nowOver && protectedDays > 0` note
 *    → "a driver the protected day keeps over the target is named, and stays
 *       blocked"
 *
 * The over-target gate itself is not relaxed: a driver a protected day keeps
 * over the target stays blocked, with an amber line that says why. Whether to
 * relax it is the owner's question (HANDOFF.md).
 */
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { de } from '../i18n/de';
import { createFakeSupabase, type FakeCall } from '../test-utils/fakeSupabase';
import { protectedTestTrip as trip } from '../test-utils/historicalProtectedTrips';

const fake = vi.hoisted(() => ({
  trips: [] as unknown[],
  links: [] as unknown[],
  targetCents: 11000,
  fahrtenbuch: [] as Array<{ trips: FahrtenbuchTrip[] }>,
  pdfs: [] as Array<{ driver: { name: string }; rows: Array<{ date: Date; von1: string }> }>,
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase: make } = await import('../test-utils/fakeSupabase');
  return { supabase: make(call => answer(call)).client };
});
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'c-1' }) }));
vi.mock('../utils/simulatedRides/importMarker', () => ({ importsAreSimulated: async () => false }));
vi.mock('../utils/fahrtenbuchExport', () => ({
  exportFahrtenbuch: (args: { trips: FahrtenbuchTrip[] }) => { fake.fahrtenbuch.push(args); },
}));
vi.mock('../utils/stundennachweisPdfExport', () => ({
  exportStundennachweisAsPdf: (args: (typeof fake.pdfs)[number]) => { fake.pdfs.push(args); },
}));
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));

import HistoricalReconciliationWizard from './HistoricalReconciliationWizard';

const DRIVERS = [
  { id: 'd1', name: 'Fahrer d1', personalnummer: '1', employment_type: 'employee', driver_usage_type: 'regular', status: 'active', planning_hourly_rate: 13 },
  { id: 'own', name: 'Fahrer own', personalnummer: '2', employment_type: 'company_owner', driver_usage_type: 'regular', status: 'active', planning_hourly_rate: null },
];

function answer(call: FakeCall): { data: unknown; error: unknown } {
  switch (call.table) {
    case 'fahrtenbuch_imports':
      return { data: [{ id: 'imp-1', file_name: 'maerz.xlsx', row_count: fake.trips.length, imported_at: '2026-04-01T08:00:00Z', source_columns_json: null, source_sheet_name: null }], error: null };
    case 'drivers':
      return { data: DRIVERS, error: null };
    case 'fahrtenbuch_trips':
      return { data: fake.trips, error: null };
    case 'driver_note_trips':
      return { data: fake.links, error: null };
    case 'historical_reconciliations':
      return { data: [{ id: 'rec-1', use_inhaber: true, inhaber_driver_id: 'own', inhaber_generate_pdf: true }], error: null };
    case 'historical_reconciliation_drivers':
      return {
        data: [{ driver_id: 'd1', hourly_rate_cents: 1300, target_gross_cents: fake.targetCents, include_in_reconciliation: true, is_owner_driver: false }],
        error: null,
      };
    default:
      return { data: [], error: null };
  }
}

/** A link from a driver note to a trip, as `driver_note_trips` answers it. */
const link = (tripId: string) => ({
  id: `l-${tripId}`, trip_id: tripId, note_id: 'n-1',
  note: { note_type: 'arbeitszeit', driver_id: 'd1', verification_status: 'verified' },
});

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

async function click(root: ReactTestRenderer, label: string, { prefix = false } = {}) {
  const buttons = root.root.findAll(n => n.type === 'button' && !n.props.disabled
    && (prefix ? textOf(n).trim().startsWith(label) : textOf(n).trim() === label));
  expect(buttons.map(b => textOf(b).trim()), `button "${label}"`).toHaveLength(1);
  await act(async () => { await buttons[0].props.onClick(); });
  await settle();
}

/**
 * Renders the wizard for March 2026 and clicks through to the documents step.
 * `onResult` reads the result step (3) on the way, where the repair's notes are.
 */
async function runToDocuments(onResult: (text: string) => void = () => {}): Promise<ReactTestRenderer> {
  const root = await runToResult();
  onResult(textOf(root.root));
  await click(root, de['rec2.nextToDocuments']);
  return root;
}

async function runToResult(): Promise<ReactTestRenderer> {
  let root!: ReactTestRenderer;
  await act(async () => { root = create(createElement(HistoricalReconciliationWizard, { onBack: () => {} })); });
  await settle();
  await click(root, de['rec2.next']);
  await click(root, de['rec2.nextToCalculation']);
  await click(root, de['rec2.calculateNow']);
  return root;
}

const daysWithRides = (pdf: (typeof fake.pdfs)[number]) =>
  pdf.rows.filter(r => r.von1 !== '').map(r => r.date.getDate());

describe('the Brutto wizard carries a protected trip', () => {
  beforeEach(() => {
    // The wizard opens on the previous month: April 2026 makes it March.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 3, 15, 12));
    fake.fahrtenbuch.length = 0;
    fake.pdfs.length = 0;
    fake.trips = [
      trip('t1', 'V-1', '2026-03-10', '08:00:00', '16:00:00', 'd1'),
      trip('t2', 'V-1', '2026-03-12', '09:00:00', '11:00:00', 'd1'),
    ];
    fake.links = [link('t1')];
    fake.targetCents = 11000;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('the repair leaves the protected day with its driver', async () => {
    const root = await runToDocuments();
    await click(root, de['rec2.allStundennachweise'].replace(' ({count})', ''), { prefix: true });

    const byDriver = new Map(fake.pdfs.map(p => [p.driver.name, daysWithRides(p)]));
    expect(byDriver.get('Fahrer d1')).toEqual([10]);
    expect(byDriver.get('Fahrer own')).toEqual([12]);
  });

  it('the edited Fahrtenbuch keeps the protected trip’s original name', async () => {
    let resultText = '';
    const root = await runToDocuments(text => { resultText = text; });
    await click(root, de['rec2.editedFahrtenbuch']);

    expect(fake.fahrtenbuch).toHaveLength(1);
    const names = fake.fahrtenbuch[0].trips.map(t => [t.id, t.assigned_driver_name]);
    expect(names).toEqual([['t1', 'Fahrer d1'], ['t2', 'Fahrer own']]);
    // The result step carries the amber note (the test's translator leaves the
    // placeholders, so the template is what shows), and the check counts the trip.
    expect(resultText).toContain(de['engine.brutto.protected.staysBody']);
    expect(resultText.split(de['engine.brutto.protected.dayStays'])).toHaveLength(2);
    expect(resultText).not.toContain(de['engine.brutto.protected.overTarget']);
    expect(textOf(root.root)).toContain(`${de['rec2.checkProtectedRows']}1`);
  });

  it('a protected trip is written as stored, even when its name is spelt differently from the driver’s', async () => {
    // Imported under a spelling of the driver's name, with no driver id: the
    // wizard finds d1 by name, and would write d1's spelling over the file's.
    const t1 = trip('t1', 'V-1', '2026-03-10', '08:00:00', '16:00:00', null);
    fake.trips = [
      { ...t1, original_driver_name: 'FAHRER D1', assigned_driver_name: 'FAHRER D1' },
      trip('t2', 'V-1', '2026-03-12', '09:00:00', '11:00:00', 'd1'),
    ];
    const root = await runToDocuments();
    // Both export paths: the Fahrtenbuch alone, and everything at once.
    await click(root, de['rec2.editedFahrtenbuch']);
    await click(root, de['rec2.downloadAll']);

    expect(fake.fahrtenbuch).toHaveLength(2);
    for (const file of fake.fahrtenbuch) {
      expect(file.trips.map(t => [t.id, t.assigned_driver_name])).toEqual([['t1', 'FAHRER D1'], ['t2', 'Fahrer own']]);
    }
  });

  it('a driver the protected day keeps over the target is named, and stays blocked', async () => {
    // 90,00 €: the protected day alone (8 h, 104,00 €) is over it.
    fake.targetCents = 9000;
    const text = textOf((await runToResult()).root);
    expect(text).toContain(de['engine.brutto.protected.overTarget']);
    // The over-target gate is not relaxed: d1's row carries the blocked status.
    expect(text).toContain(de['rec2.badgeOverTarget']);
  });

  it('control: without the link the same month moves the larger day to the owner', async () => {
    fake.links = [];
    let resultText = '';
    const root = await runToDocuments(text => { resultText = text; });
    expect(resultText).not.toContain(de['engine.brutto.protected.staysBody']);
    await click(root, de['rec2.allStundennachweise'].replace(' ({count})', ''), { prefix: true });
    await click(root, de['rec2.editedFahrtenbuch']);

    const byDriver = new Map(fake.pdfs.map(p => [p.driver.name, daysWithRides(p)]));
    expect(byDriver.get('Fahrer d1')).toEqual([12]);
    expect(byDriver.get('Fahrer own')).toEqual([10]);
    expect(fake.fahrtenbuch[0].trips.map(t => [t.id, t.assigned_driver_name])).toEqual([['t1', 'Fahrer own'], ['t2', 'Fahrer d1']]);
    expect(textOf(root.root)).not.toContain(de['rec2.checkProtectedRows']);
  });
});
