import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callsOf, createFakeSupabase, type FakeCall } from '../../test-utils/fakeSupabase';
import { textOf } from '../../test-utils/tree';
import type { Proposal } from '../../utils/noteTripProposals';

/**
 * Reidey exports in the dialog: marked, and a withdrawn one is not offered for a new link (owner decision 2,
 * 24.12.2026). No database guard backs that rule, so the dialog is the only wall: a tick on a trip that turns out
 * withdrawn is never saved, a link on another note exempts nothing, and a failed read of the marks offers nothing.
 *
 * Mutation controls (each turns one test red; restore it and the file is green):
 * - save and count `[...selected]` instead of `chosen` in NoteTripsDialog: "a refresh shows withdrawn" fails;
 * - give the ProposalList its old guard (`!mayEdit || saving`, not `busy`): "before its marks arrived" fails;
 * - ask the marks of the window rows only, not the proposals' trips: "before its marks arrived" fails;
 * - exempt a withdrawn trip on any live link (`(index.get(id) ?? []).length > 0`): "another note" fails;
 * - `.catch(() => new Map())` on the `loadTripExportMarks` call: "fails closed" fails;
 * - count `withheld` as 0: "says how many trips it leaves out" fails.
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

// The fake does not read an `in` filter's values, so the marks are cut to the trips the dialog asked about.
vi.mock('../../lib/tripExports', async importOriginal => {
  const original = await importOriginal<typeof import('../../lib/tripExports')>();
  return {
    ...original,
    loadTripExportMarks: async (...args: Parameters<typeof original.loadTripExportMarks>) => {
      const marks = await original.loadTripExportMarks(...args);
      return new Map([...marks].filter(([id]) => args[2].includes(id)));
    },
  };
});

const { NoteTripsDialog } = await import('./NoteTripsDialog');

const COMPANY = 'c0ffee00-0000-4000-8000-000000000001';
const DRIVER = 'd0000000-0000-4000-8000-000000000001';
const NOTE = {
  id: 'n0000000-0000-4000-8000-000000000001', driver_id: DRIVER, driverName: 'Fahrer Eins',
  note_date: '2026-11-03T08:00:00Z', start_date: '2026-11-03', end_date: '2026-11-03', plate: null,
};

const trip = (id: string, start: string) => ({
  id, trip_date: '2026-11-03', start_time: start, end_time: '12:00:00', car_identifier: 'B-XX 1234',
  route_start: 'Start', route_end: 'Ziel', original_driver_id: DRIVER, original_driver_name: 'Fahrer Eins',
  assigned_driver_id: DRIVER, assigned_driver_name: 'Fahrer Eins', is_canceled: false, is_simulated: false,
  assignment_planning_run_id: null, uber_trip_uuid: `u-${id}`,
});

const TRIPS = [trip('t-exported', '08:11:00'), trip('t-withdrawn', '09:22:00')];
const EXPORTS = [
  { uber_trip_uuid: 'u-t-exported', state: 'exported' },
  { uber_trip_uuid: 'u-t-withdrawn', state: 'withdrawn' },
];
type Reply = { data: unknown; error: { message: string } | null };
const proposal = (tripId: string, start: string): Proposal => ({
  ...trip(tripId, start), note_id: NOTE.id, trip_id: tripId, proposal_rank: 1, distance_seconds: 60,
  vehicle_match: 'unchecked', previously_removed: false,
} as unknown as Proposal);

let linkedTripIds: string[] = [];
let links: { tripId: string; noteId: string }[] = [];
let trips: unknown[] = TRIPS;
// Trips only an id lookup finds: outside the note's window, as a proposal can be.
let outsideWindow: unknown[] = [];
let exportsReply: () => Reply | Promise<Reply> = () => ({ data: EXPORTS, error: null });
let calls: FakeCall[];

beforeEach(() => {
  linkedTripIds = [];
  links = [];
  trips = TRIPS;
  outsideWindow = [];
  exportsReply = () => ({ data: EXPORTS, error: null });
  const fake = createFakeSupabase(call => {
    if (call.table === 'fahrtenbuch_trips') {
      return { data: call.filters.includes('in:id') ? [...trips, ...outsideWindow] : trips, error: null };
    }
    if (call.table === 'partner_trip_exports') return exportsReply();
    if (call.table === 'driver_note_trips') {
      const live = [...linkedTripIds.map(tripId => ({ tripId, noteId: NOTE.id })), ...links];
      return { data: live.map(l => ({ id: `l-${l.tripId}`, trip_id: l.tripId, note_id: l.noteId, note: null })), error: null };
    }
    return { data: [], error: null };
  });
  world.fake = fake.client;
  calls = fake.calls;
});

const boxes = (tree: ReactTestRenderer) => tree.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox');
const textIn = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textIn).join('');
const button = (tree: ReactTestRenderer, label: string) =>
  tree.root.find(n => n.type === 'button' && textIn(n) === label);
const insertedTripIds = () => callsOf(calls, 'driver_note_trips', 'insert')
  .flatMap(c => (c.payload as { trip_id: string }[]).map(r => r.trip_id));

async function open(proposals: Proposal[] = []): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(NoteTripsDialog, {
      note: NOTE, companyId: COMPANY, mayEdit: true, proposals, onClose: vi.fn(), onChanged: vi.fn(),
    }));
  });
  return tree;
}

describe('NoteTripsDialog and Reidey exports', () => {
  it('marks an exported trip and does not offer a withdrawn one', async () => {
    const text = textOf(await open());
    expect(text).toContain('Aus Reidey');
    expect(text).toContain('08:11');
    expect(text).not.toContain('09:22');
  });

  it('says how many trips it leaves out as withdrawn, and never calls an all-withdrawn window empty', async () => {
    expect(textOf(await open())).toContain('1 Fahrt hat Reidey zurückgezogen. Sie kann nicht neu zugeordnet werden.');
    trips = [trip('t-withdrawn', '09:22:00')];
    const text = textOf(await open());
    expect(text).toContain('Keine Fahrt kann zugeordnet werden');
    expect(text).not.toContain('Keine Fahrten im Fahrtenbuch');
  });

  it('does not offer a withdrawn trip as a proposal either', async () => {
    const text = textOf(await open([proposal('t-withdrawn', '09:22:00')]));
    expect(text).not.toContain('09:22');
  });

  it('does not exempt a withdrawn trip that only another note links', async () => {
    links = [{ tripId: 't-withdrawn', noteId: 'n-other' }];
    const text = textOf(await open());
    expect(text).toContain('08:11');
    expect(text).not.toContain('09:22');
  });

  it('fails closed when the export marks cannot be read', async () => {
    exportsReply = () => ({ data: null, error: { message: 'down' } });
    const tree = await open([proposal('t-exported', '08:11:00')]);
    const text = textOf(tree);
    expect(text).toContain('Die Fahrten konnten nicht geladen werden. Bitte erneut öffnen.');
    expect(text).not.toContain('08:11');
    expect(text).not.toContain('09:22');
    expect(button(tree, 'Speichern').props.disabled).toBe(true);
  });

  it('saves nothing for a proposal ticked before its marks arrived and then withdrawn', async () => {
    outsideWindow = [{ ...trip('t-late', '07:44:00'), trip_date: '2026-11-20' }];
    let release!: () => void;
    exportsReply = () => new Promise<Reply>(resolve => {
      release = () => resolve({ data: [...EXPORTS, { uber_trip_uuid: 'u-t-late', state: 'withdrawn' }], error: null });
    });
    const tree = await open([proposal('t-late', '07:44:00')]);
    const [box] = boxes(tree);
    // While the marks load the box is disabled, and a tick forced past that is refused.
    expect(box.props.disabled).toBe(true);
    expect(button(tree, 'Speichern').props.disabled).toBe(true);
    await act(async () => { box.props.onChange({ target: { checked: true } }); });
    expect(textOf(tree)).toContain('0 Fahrten ausgewählt');
    await act(async () => { release(); });
    const text = textOf(tree);
    expect(text).not.toContain('07:44');
    expect(text).toContain('0 Fahrten ausgewählt');
    await act(async () => { await button(tree, 'Speichern').props.onClick(); });
    expect(insertedTripIds()).toEqual([]);
  });

  it('saves nothing for a ticked trip that a refresh shows withdrawn', async () => {
    trips = [trip('t-exported', '08:11:00'), trip('t-linked', '10:33:00')];
    linkedTripIds = ['t-linked'];
    const tree = await open();
    const selectable = boxes(tree).filter(b => !b.props.disabled);
    expect(selectable).toHaveLength(1);
    await act(async () => { selectable[0].props.onChange({ target: { checked: true } }); });
    expect(textOf(tree)).toContain('1 Fahrt ausgewählt');
    // Reidey withdraws the ticked trip; removing the other link reloads the marks.
    exportsReply = () => ({ data: [{ uber_trip_uuid: 'u-t-exported', state: 'withdrawn' }], error: null });
    await act(async () => { button(tree, 'Entfernen').props.onClick(); });
    const textarea = tree.root.find(n => n.type === 'textarea');
    await act(async () => { textarea.props.onChange({ target: { value: 'Falsche Fahrt zugeordnet' } }); });
    await act(async () => { await button(tree, 'Schutz aufheben').props.onClick(); });
    const text = textOf(tree);
    expect(text).not.toContain('08:11');
    expect(text).toContain('0 Fahrten ausgewählt');
    expect(button(tree, 'Speichern').props.disabled).toBe(true);
    await act(async () => { await button(tree, 'Speichern').props.onClick(); });
    expect(insertedTripIds()).toEqual([]);
  });

  it('keeps showing a withdrawn trip this note already links, with its badge', async () => {
    linkedTripIds = ['t-withdrawn'];
    const text = textOf(await open());
    expect(text).toContain('09:22');
    expect(text).toContain('Von Reidey zurückgezogen');
  });
});
