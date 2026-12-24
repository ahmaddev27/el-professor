import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { callsOf, createFakeSupabase } from '../../test-utils/fakeSupabase';

/**
 * The dialog opens with its filters taken from the note. A filter that hides
 * rides must say so: an empty or short list must never read as "the Fahrtenbuch
 * has no such ride".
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
/** A window across midnight that leaves 03:01 to 05:59 out. */
const NOTE = {
  id: 'n0000000-0000-4000-8000-000000000001', driver_id: DRIVER, driverName: 'Fahrer Eins',
  note_date: '2026-11-02T23:00:00Z', start_date: '2026-11-03', end_date: '2026-11-03', plate: null,
  startTime: '06:00', endTime: '03:00',
};

function trip(id: string, start: string, end: string) {
  return {
    id, trip_date: '2026-11-03', start_time: start, end_time: end, car_identifier: 'B-XX 1234',
    route_start: 'Start', route_end: 'Ziel', original_driver_id: DRIVER, original_driver_name: 'Fahrer Eins',
    assigned_driver_id: DRIVER, assigned_driver_name: 'Fahrer Eins', is_canceled: false, is_simulated: false,
    assignment_planning_run_id: null,
  };
}

const INSIDE = trip('t-inside', '01:00:00', '01:15:00');
const OUTSIDE = trip('t-outside', '04:00:00', '04:15:00');

let calls: ReturnType<typeof createFakeSupabase>['calls'];

function serve(trips: ReturnType<typeof trip>[]) {
  const fake = createFakeSupabase(call => ({ data: call.table === 'fahrtenbuch_trips' ? trips : [], error: null }));
  world.fake = fake.client;
  calls = fake.calls;
}

beforeEach(() => serve([INSIDE, OUTSIDE]));

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function open(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(NoteTripsDialog, {
      note: NOTE, companyId: COMPANY, mayEdit: true, onClose: vi.fn(), onChanged: vi.fn(),
    }));
  });
  return tree;
}

const showAll = (tree: ReactTestRenderer) =>
  tree.root.findAll(n => n.type === 'button' && textOf(n) === 'Alle Fahrten anzeigen');

describe('NoteTripsDialog filter disclosure', () => {
  it('says how many rides the seeded filter hides and shows them on request', async () => {
    const tree = await open();
    expect(textOf(tree.root)).toContain('Der Filter blendet 1 von 2 Fahrten aus.');
    expect(textOf(tree.root)).not.toContain('04:00–04:15');

    await act(async () => { showAll(tree)[0].props.onClick(); });

    expect(textOf(tree.root)).toContain('04:00–04:15');
    expect(textOf(tree.root)).not.toContain('Der Filter blendet');
    const boxes = tree.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox');
    expect(boxes.every(b => b.props.checked === false)).toBe(true);
    expect(callsOf(calls, 'driver_note_trips', 'insert')).toHaveLength(0);
  });

  it('does not claim the Fahrtenbuch is empty when the filter hides every ride', async () => {
    serve([OUTSIDE]);
    const tree = await open();
    expect(textOf(tree.root)).toContain('Keine Fahrt passt zum Filter');
    expect(textOf(tree.root)).not.toContain('Keine Fahrten im Fahrtenbuch');
    expect(showAll(tree)).toHaveLength(1);
  });

  it('keeps the plain empty state when there really is no ride', async () => {
    serve([]);
    const tree = await open();
    expect(textOf(tree.root)).toContain('Keine Fahrten im Fahrtenbuch');
    expect(textOf(tree.root)).not.toContain('Der Filter blendet');
    expect(showAll(tree)).toHaveLength(0);
  });
});
