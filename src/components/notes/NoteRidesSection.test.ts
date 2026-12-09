import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, buttonsWithIcon, press, settle, textOf } from '../../test-utils/tree';
import type { FakeCall } from '../../test-utils/fakeSupabase';
import { callsOf } from '../../test-utils/fakeSupabase';

/** The "Fahrten zur Notiz" section of the note dialog. */

const world = vi.hoisted(() => ({
  deleteReaches: true,
  insertError: null as null | { hint?: string; code?: string; message: string },
  ridesAnswer: null as null | (() => Promise<unknown>),
  showToast: vi.fn(),
  fake: null as null | ReturnType<typeof import('../../test-utils/fakeSupabase').createFakeSupabase>,
}));

const RIDE = {
  id: 'r1', note_id: 'n1', from_address: 'Hauptstr. 1', to_address: 'Flughafen', km: 12.5,
  start_at: '2026-05-06T06:00:00.000Z', end_at: '2026-05-06T06:45:00.000Z',
};

vi.mock('../../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.op === 'delete') return { data: world.deleteReaches ? [{ id: 'r1' }] : [], error: null };
    if (call.op === 'insert') return { data: null, error: world.insertError };
    if (call.table === 'driver_note_rides') return { data: world.deleteReaches ? [RIDE] : [RIDE], error: null };
    return { data: [], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../../lib/noteRidesClient', async importOriginal => {
  const original = await importOriginal<typeof import('../../lib/noteRidesClient')>();
  return {
    ...original,
    loadNoteRides: (...args: Parameters<typeof original.loadNoteRides>) =>
      (world.ridesAnswer ? world.ridesAnswer() : original.loadNoteRides(...args)),
  };
});
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../../contexts/LanguageContext', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { NoteRidesSection } = await import('./NoteRidesSection');

async function mount(over: Partial<{ hasVehicle: boolean; mayEdit: boolean }> = {}): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(NoteRidesSection, {
      noteId: 'n1', companyId: 'c1', hasVehicle: true, mayEdit: true, onChanged: () => {}, ...over,
    }));
  });
  await settle();
  return tree;
}

const fields = (tree: ReactTestRenderer) => tree.root.findAll(n => n.type === 'input');
async function type(tree: ReactTestRenderer, values: string[]): Promise<void> {
  const inputs = fields(tree);
  for (const [i, value] of values.entries()) {
    await act(async () => { inputs[i].props.onChange({ target: { value } }); });
  }
}
const toasts = () => world.showToast.mock.calls.map(c => `${c[0]}:${c[1]}`);
const FULL = ['Hauptstr. 1', 'Flughafen', '12,5', '2026-05-06T08:00', '2026-05-06T08:45'];

beforeEach(() => {
  world.deleteReaches = true;
  world.insertError = null;
  world.ridesAnswer = null;
  world.showToast.mockReset();
  world.fake!.calls.length = 0;
});

describe('NoteRidesSection', () => {
  it('lists a ride with its route, km, times and h:mm duration, the arrow an icon that mirrors', async () => {
    const tree = await mount();
    const text = textOf(tree);
    expect(text).toContain('Hauptstr. 1');
    expect(text).toContain('12,5');
    expect(text).toContain('0:45');
    const arrow = tree.root.findAll(n => n.type === 'svg' && String(n.props.className).includes('rtl:-scale-x-100'));
    expect(arrow.length).toBeGreaterThan(0);
  });

  it('adds with the typed values: km as a number, instants as Berlin wall time', async () => {
    const tree = await mount();
    await type(tree, FULL);
    await press(buttonsLabelled(tree, 'notes.rides.add')[0]);
    const insert = callsOf(world.fake!.calls, 'driver_note_rides', 'insert')[0];
    expect(insert.payload).toEqual({
      from_address: 'Hauptstr. 1', to_address: 'Flughafen', km: 12.5,
      start_at: '2026-05-06T06:00:00.000Z', end_at: '2026-05-06T06:45:00.000Z',
      company_id: 'c1', note_id: 'n1',
    });
    expect(toasts()).toEqual(['success:notes.rides.added']);
  });

  it('sends nothing for an incomplete form and says why', async () => {
    const tree = await mount();
    await type(tree, ['Hauptstr. 1', '', '12,5', '2026-05-06T08:00', '2026-05-06T08:45']);
    await press(buttonsLabelled(tree, 'notes.rides.add')[0]);
    expect(callsOf(world.fake!.calls, 'driver_note_rides', 'insert')).toHaveLength(0);
    expect(toasts()).toEqual(['error:notes.rides.problem.required']);
  });

  it('refuses an end that is not after the start before it asks the database', async () => {
    const tree = await mount();
    await type(tree, ['a', 'b', '1', '2026-05-06T08:00', '2026-05-06T08:00']);
    await press(buttonsLabelled(tree, 'notes.rides.add')[0]);
    expect(toasts()).toEqual(['error:notes.rides.problem.order']);
  });

  it('removes through deleteChecked, and a refused delete shows the refusal, not a success', async () => {
    world.deleteReaches = false;
    const tree = await mount();
    await press(buttonsWithIcon(tree, 'trash')[0]);
    expect(callsOf(world.fake!.calls, 'driver_note_rides', 'delete')).toHaveLength(1);
    expect(toasts()).toEqual(['error:common.writeRefused']);
  });

  it('toasts success when the delete reached the row', async () => {
    const tree = await mount();
    await press(buttonsWithIcon(tree, 'trash')[0]);
    expect(toasts()).toEqual(['success:notes.rides.removed']);
  });

  it('draws no form and no remove button without the edit right', async () => {
    const tree = await mount({ mayEdit: false });
    expect(textOf(tree)).toContain('Hauptstr. 1');
    expect(fields(tree)).toHaveLength(0);
    expect(buttonsWithIcon(tree, 'trash')).toHaveLength(0);
  });

  it('a carless note still lists its rides and can delete one, with no add form and the line in its place', async () => {
    const tree = await mount({ hasVehicle: false });
    expect(textOf(tree)).toContain('Hauptstr. 1');
    expect(textOf(tree)).toContain('notes.rides.needVehicle');
    expect(fields(tree)).toHaveLength(0);
    expect(buttonsLabelled(tree, 'notes.rides.add')).toHaveLength(0);
    await press(buttonsWithIcon(tree, 'trash')[0]);
    expect(callsOf(world.fake!.calls, 'driver_note_rides', 'delete')).toHaveLength(1);
    expect(toasts()).toEqual(['success:notes.rides.removed']);
  });

  it('shows the year in the list, as DD.MM.YYYY HH:mm in Berlin time', async () => {
    const tree = await mount();
    expect(textOf(tree)).toContain('06.05.2026 08:00');
    expect(textOf(tree)).toContain('06.05.2026 08:45');
  });

  it('maps a check violation and a privilege error to sentences, and anything else to the generic one', async () => {
    const cases: Array<[{ hint?: string; code?: string; message: string }, string]> = [
      [{ code: '23514', message: 'new row violates check constraint "driver_note_rides_km_check"' }, 'notes.rides.problem.rule'],
      [{ code: '42501', message: 'permission denied for table x' }, 'notes.rides.problem.denied'],
      [{ hint: 'note_ride_immutable_link', message: 'raw' }, 'notes.rides.problem.immutable'],
      [{ hint: 'company_mismatch', message: 'raw' }, 'notes.rides.problem.company'],
      [{ message: 'duplicate key value violates something' }, 'notes.rides.addFailed'],
    ];
    for (const [error, key] of cases) {
      world.showToast.mockReset();
      world.insertError = error;
      const tree = await mount();
      await type(tree, FULL);
      await press(buttonsLabelled(tree, 'notes.rides.add')[0]);
      expect(toasts()).toEqual([`error:${key}`]);
    }
  });

  it('a slow answer for a note that was left does not overwrite the list of the note now shown', async () => {
    let release!: () => void;
    world.ridesAnswer = () => new Promise(res => { release = () => res([{ ...RIDE, id: 'old', from_address: 'Alter Ort' }]); });
    const tree = await mount();
    world.ridesAnswer = null;
    await act(async () => {
      tree.update(createElement(NoteRidesSection, { noteId: 'n2', companyId: 'c1', hasVehicle: true, mayEdit: true, onChanged: () => {} }));
    });
    await settle();
    await act(async () => { release(); });
    await settle();
    expect(textOf(tree)).toContain('Hauptstr. 1');
    expect(textOf(tree)).not.toContain('Alter Ort');
  });

  it('names the database refusal for a note that lost its vehicle', async () => {
    world.insertError = { hint: 'note_without_vehicle', message: 'x' };
    const tree = await mount();
    await type(tree, FULL);
    await press(buttonsLabelled(tree, 'notes.rides.add')[0]);
    expect(toasts()).toEqual(['error:notes.rides.needVehicle']);
  });
});
