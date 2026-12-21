import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callsOf, createFakeSupabase } from '../../test-utils/fakeSupabase';
import type { Proposal } from '../../utils/noteTripProposals';

/**
 * Proposals are only suggestions: they draw unticked, a trip the database would
 * refuse cannot be ticked, and nothing is written until the confirm click.
 */

const world = vi.hoisted(() => ({ fake: null as unknown }));
vi.mock('../../lib/supabase', () => ({ get supabase() { return world.fake; } }));
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate } = await import('../../i18n');
  const value = {
    language: 'de',
    t: (key: never, vars?: never) => translate('de', key, vars),
    tPlural: (keys: { one: never; other: never }, count: number, vars?: never) =>
      translate('de', count === 1 ? keys.one : keys.other, { ...(vars ?? {}), count } as never),
  };
  return { useTranslation: () => value };
});
vi.mock('../ui', async importOriginal => {
  const original = await importOriginal<typeof import('../ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
  };
});

const { NoteTripsDialog } = await import('./NoteTripsDialog');

const COMPANY = 'c0ffee00-0000-4000-8000-000000000001';
const DRIVER = 'd0000000-0000-4000-8000-000000000001';
const NOTE = {
  id: 'n0000000-0000-4000-8000-000000000001', driver_id: DRIVER, driverName: 'Fahrer Eins',
  note_date: '2026-11-03T08:00:00Z', plate: null,
};

function proposal(tripId: string, over: Partial<Proposal> = {}): Proposal {
  return {
    note_id: NOTE.id, trip_id: tripId, proposal_rank: 1, distance_seconds: 300, vehicle_match: 'same_car',
    previously_removed: false, trip_date: '2026-11-03', start_at: '2026-11-03T07:15:00Z',
    start_time: '08:15:00', end_time: '08:45:00', car_identifier: 'B-XX 1234',
    route_start: 'Start', route_end: 'Ziel', original_driver_id: DRIVER, original_driver_name: 'Fahrer Eins',
    assigned_driver_id: DRIVER, assigned_driver_name: 'Fahrer Eins', is_canceled: false, is_simulated: false,
    assignment_planning_run_id: null, ...over,
  };
}

let calls: ReturnType<typeof createFakeSupabase>['calls'];

beforeEach(() => {
  const fake = createFakeSupabase(() => ({ data: [], error: null }));
  world.fake = fake.client;
  calls = fake.calls;
});

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function open(proposals: Proposal[]): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(NoteTripsDialog, {
      note: NOTE, companyId: COMPANY, mayEdit: true, proposals, onClose: vi.fn(), onChanged: vi.fn(),
    }));
  });
  return tree;
}

const boxes = (tree: ReactTestRenderer) => tree.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox');

describe('NoteTripsDialog proposals', () => {
  it('draws the proposals unticked and writes nothing', async () => {
    const tree = await open([proposal('t1'), proposal('t2', { proposal_rank: 2 })]);
    expect(textOf(tree.root)).toContain('Vorschläge zum Fahrtbeginn');
    const proposalBoxes = boxes(tree);
    expect(proposalBoxes).toHaveLength(2);
    expect(proposalBoxes.every(b => b.props.checked === false)).toBe(true);
    expect(callsOf(calls, 'driver_note_trips', 'insert')).toHaveLength(0);
  });

  it('writes exactly one link, for the one ticked trip, only after the confirm click', async () => {
    const tree = await open([proposal('t1'), proposal('t2', { proposal_rank: 2 })]);
    await act(async () => { boxes(tree)[1].props.onChange({ target: { checked: true } }); });
    expect(callsOf(calls, 'driver_note_trips', 'insert')).toHaveLength(0);
    const save = tree.root.findAll(n => n.type === 'button' && textOf(n) === 'Speichern');
    expect(save).toHaveLength(1);
    await act(async () => { await save[0].props.onClick(); });
    const inserts = callsOf(calls, 'driver_note_trips', 'insert');
    expect(inserts).toHaveLength(1);
    expect((inserts[0].payload as { trip_id: string }[]).map(r => r.trip_id)).toEqual(['t2']);
  });

  it('shows a trip the database would refuse disabled, with its reason', async () => {
    const tree = await open([proposal('t1', { assigned_driver_id: 'd9', assigned_driver_name: 'Fahrer Zwei' })]);
    const [box] = boxes(tree);
    expect(box.props.disabled).toBe(true);
    expect(textOf(tree.root)).toContain('Bereits einem anderen Fahrer zugewiesen');
    await act(async () => { box.props.onChange({ target: { checked: true } }); });
    const save = tree.root.findAll(n => n.type === 'button' && textOf(n) === 'Speichern');
    expect(save[0].props.disabled).toBe(true);
  });

  // Bug 2: an empty picker read as "broken". With no matching Fahrtenbuch trips
  // the table must say why — and name the driver — never show a bare "no rows".
  it('explains the empty trip list and names the driver, not a bare placeholder', async () => {
    const tree = await open([]);
    const text = textOf(tree.root);
    expect(text).toContain('Keine Fahrten im Fahrtenbuch');
    expect(text).toContain('Fahrer Eins');
    expect(text).not.toContain('Keine Einträge');
  });
});
