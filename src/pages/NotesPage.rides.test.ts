import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsWithIcon, press, settle, textOf } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * Notizen: the row line "n Fahrten laut Notiz" and the dialog's ride section.
 *
 * `driver_notes` is gated by the Notizen page right. For a role without it the
 * UPDATE or DELETE meets a USING clause that hides the row, and PostgREST
 * answers 200 with zero rows: the screen used to toast "gespeichert" or
 * "gelöscht" over a note that had not changed.
 */

const world = vi.hoisted(() => ({
  mayEdit: true,
  rides: [] as unknown[],
  failRides: false,
  /** Whether UPDATE and DELETE reach the row (the role holds the right). */
  writeReaches: true,
  showToast: vi.fn(),
  exported: [] as Array<{ columns: Array<{ key: string }>; rows: Array<Record<string, unknown>> }[]>,
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

const NOTE = {
  id: 'n1', driver_id: 'd1', note_date: '2026-10-13T08:00:00.000Z', note_text: 'Reifenwechsel fällig',
  created_at: '2026-10-13T08:00:00.000Z', note_type: 'general', note_planning_behavior: 'neutral',
  is_full_day: true, start_time: null, end_time: null, start_date: '2026-10-13', end_date: '2026-10-13',
  car_id: 'car1', drivers: { name: 'Anna' }, cars: null,
};

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.op === 'update' || call.op === 'delete') {
      return { data: world.writeReaches ? [{ id: 'n1' }] : [], error: null };
    }
    const rows: Record<string, unknown[]> = {
      driver_notes: [NOTE], drivers: [{ id: 'd1', name: 'Anna' }],
      driver_note_rides: world.rides,
    };
    if (call.table === 'driver_note_rides' && world.failRides) return { data: null, error: { message: 'boom' } };
    return { data: rows[call.table] ?? [], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ can: () => world.mayEdit }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/ExportPickerContext', () => ({
  useColumnPickerExport: () => ({ sheets: (_k: string, _f: string, sheets: never) => { world.exported.push(sheets); } }),
}));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../hooks/usePartnerCatchUp', () => ({
  usePartnerCatchUp: () => ({ catchUp: async () => false, fetching: false, available: false }),
}));
vi.mock('../components/ui', async importOriginal => {
  const original = await importOriginal<typeof import('../components/ui')>();
  const pass = ({ children }: { children?: unknown }) => createElement('div', null, children as never);
  return {
    ...original,
    // Radix portals cannot be rendered by react-test-renderer: an open dialog
    // draws its children inline, a closed one nothing.
    Dialog: ({ open, children }: { open: boolean; children?: unknown }) =>
      open ? createElement('div', null, children as never) : null,
    DialogContent: pass, DialogHeader: pass, DialogFooter: pass, DialogTitle: pass, DialogDescription: pass,
    // ConfirmDialog's contract, kept: confirm calls onConfirm() then onClose(),
    // cancel calls onClose() alone.
    ConfirmDialog: (p: { open: boolean; onConfirm: () => void; onClose: () => void; confirmLabel: string; cancelLabel?: string; description?: string }) =>
      p.open
        ? createElement('div', null,
            createElement('p', null, p.description),
            createElement('button', { onClick: p.onClose }, p.cancelLabel ?? 'common.cancel'),
            createElement('button', { onClick: () => { p.onConfirm(); p.onClose(); } }, p.confirmLabel))
        : null,
  };
});

const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
Object.assign(globalThis, { window: eventTarget(), document: { ...eventTarget(), visibilityState: 'visible' } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { NotesPage } = await import('./NotesPage');

async function mount(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(NotesPage)); });
  await settle();
  return tree;
}


const toasts = () => world.showToast.mock.calls.map(c => `${c[0]}:${c[1]}`);

beforeEach(() => {
  world.mayEdit = true;
  world.rides = [];
  world.failRides = false;
  world.exported.length = 0;
  world.showToast.mockReset();
  world.fake!.calls.length = 0;
});

describe('NotesPage: rides typed on a note', () => {
  it('counts them once for the page, with one read and no per-note query', async () => {
    world.rides = [{ id: 'r1', note_id: 'n1' }, { id: 'r2', note_id: 'n1' }];
    const tree = await mount();
    expect(textOf(tree)).toContain('notes.rides.count.other');
    const reads = world.fake!.calls.filter(c => c.table === 'driver_note_rides' && c.op === 'select');
    expect(reads).toHaveLength(1);
  });

  it('says nothing for a note with none', async () => {
    const tree = await mount();
    expect(textOf(tree)).not.toContain('notes.rides.count');
  });

  it('opens the ride section in the dialog of a note with a vehicle', async () => {
    const withCar = await mount();
    await press(buttonsWithIcon(withCar, 'pencil')[0]);
    expect(textOf(withCar)).toContain('notes.rides.title');
    expect(textOf(withCar)).toContain('notes.rides.add');
    expect(textOf(withCar)).not.toContain('notes.rides.needVehicle');
  });

  it('a failed count read claims nothing', async () => {
    world.rides = [{ id: 'r1', note_id: 'n1' }];
    world.failRides = true;
    const tree = await mount();
    expect(textOf(tree)).not.toContain('notes.rides.count');
    expect(toasts()).toEqual([]);
  });

  const exportRides = async (): Promise<unknown> => {
    const tree = await mount();
    await press(buttonsWithIcon(tree, 'download')[0]);
    await settle();
    return world.exported[0][0].rows[0].rides;
  };

  it('exports the count of a note, and 0 for a note with none when the read worked', async () => {
    world.rides = [{ id: 'r1', note_id: 'n1' }, { id: 'r2', note_id: 'n1' }];
    expect(await exportRides()).toBe(2);
    world.rides = [];
    world.exported.length = 0;
    expect(await exportRides()).toBe(0);
  });

  it('exports an empty cell, not 0, for every note when the counts read failed', async () => {
    world.failRides = true;
    expect(await exportRides()).toBeNull();
  });

  it('warns in the delete confirmation that the rides of the note go with it, and only when it has any', async () => {
    world.rides = [{ id: 'r1', note_id: 'n1' }];
    const withRides = await mount();
    await press(buttonsWithIcon(withRides, 'trash')[0]);
    expect(textOf(withRides)).toContain('notes.deleteWithRides');
    world.rides = [];
    const without = await mount();
    await press(buttonsWithIcon(without, 'trash')[0]);
    expect(textOf(without)).toContain('notes.deleteConfirm');
    expect(textOf(without)).not.toContain('notes.deleteWithRides');
  });
});
