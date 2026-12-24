import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle, textOf } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * Notizen: the ride a note came with, and who linked its trips.
 *
 * A note from the Reidey app carries the ride it was written about; the line
 * says so with the order time and the route, and a note without a ride says
 * nothing. A link the system made from the order time wears its own badge, a
 * link a person made does not.
 */

const world = vi.hoisted(() => ({
  notes: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  /** Extra answers by table or `rpc:<name>`. */
  extra: {} as Record<string, unknown[]>,
  mayEdit: true,
  showToast: vi.fn(),
  /** What an UPDATE answers: rows touched, or an error. */
  updateError: null as null | { message: string },
  touches: true,
  storage: [] as string[],
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

const baseNote = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'n1', driver_id: 'd1', note_date: '2026-10-13T08:00:37.000Z', note_text: 'Hinweis',
  created_at: '2026-10-13T08:00:37.000Z', note_type: 'general', note_planning_behavior: 'neutral',
  is_full_day: true, start_time: null, end_time: null, start_date: '2026-10-13', end_date: '2026-10-13',
  car_id: null, drivers: { name: 'Anna' }, cars: null, created_by: 'u1',
  entry_source: 'manual', received_at: '2026-10-13T08:00:37.000Z', verification_status: 'unverified',
  occurred_at: null, reported_at: null, evidence_path: null, latitude: null, longitude: null,
  location_accuracy_m: null, change_log: [], ...patch,
});

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.op === 'update') {
      if (world.updateError) return { data: null, error: world.updateError };
      return { data: world.touches ? [{ id: 'n1' }] : [], error: null };
    }
    if (call.op === 'delete') return { data: [{ id: 'n1' }], error: null };
    const rows: Record<string, unknown[]> = {
      driver_notes: world.notes,
      drivers: [{ id: 'd1', name: 'Anna' }],
      driver_note_trips: world.links,
      user_profiles: [{ user_id: 'u1', full_name: 'Berta Beispiel', email: 'b@example.com' }],
    };
    return { data: world.extra[call.table] ?? rows[call.table] ?? [], error: null };
  });
  const storage = {
    from: (bucket: string) => ({
      upload: async (path: string, _body: unknown, options: { contentType: string }) => {
        world.storage.push(`upload:${bucket}:${path}:${options.contentType}`);
        return { error: null };
      },
      remove: async (paths: string[]) => {
        world.storage.push(`remove:${bucket}:${paths.join(',')}`);
        return { error: null };
      },
      createSignedUrl: async () => ({ data: null, error: { message: 'no' } }),
    }),
  };
  return { supabase: { ...world.fake.client, storage } };
});
vi.mock('../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ can: () => world.mayEdit }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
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
    ConfirmDialog: (p: { open: boolean; onConfirm: () => void; onClose: () => void; confirmLabel: string; cancelLabel?: string }) =>
      p.open
        ? createElement('div', null,
            createElement('button', { onClick: p.onClose }, p.cancelLabel ?? 'common.cancel'),
            createElement('button', { onClick: () => { p.onConfirm(); p.onClose(); } }, p.confirmLabel))
        : null,
  };
});

const eventTarget = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
Object.assign(globalThis, { window: eventTarget(), document: { ...eventTarget(), visibilityState: 'visible' } });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { NotesPage } = await import('./NotesPage');

const RIDE = {
  ride_offer_uuid: 'offer-1', ride_ordered_at: '2026-10-13T08:00:00.000Z', ride_requested_at: null,
  ride_start_at: null, ride_from: 'Musterweg 1', ride_to: 'Beispielplatz 2',
};

const link = (method: string): Record<string, unknown> => ({
  id: 'l1', trip_id: 't1', note_id: 'n1', link_method: method,
  note: { note_type: 'general', driver_id: 'd1', verification_status: 'unverified' },
});

async function show(note: Record<string, unknown>, links: Record<string, unknown>[] = []): Promise<string> {
  world.notes = [note];
  world.links = links;
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(createElement(NotesPage)); });
  await settle();
  return textOf(tree);
}

describe('Notizen: ride reference and automatic link', () => {
  beforeEach(() => { world.notes = []; world.links = []; world.extra = {}; world.mayEdit = true; });

  it('shows the ride a note came with: Berlin time and the route', async () => {
    const text = await show(baseNote(RIDE));
    expect(text).toContain('notes.trips.rideReidey.route');
    expect(text).toContain('13.10.2026, 10:00');
    expect(text).toContain('Musterweg 1');
    expect(text).toContain('Beispielplatz 2');
  });

  const proposalWithExport = (state: string) => {
    world.extra = {
      'rpc:note_trip_proposals': [{ note_id: 'n1', trip_id: 't1', proposal_rank: 1 }],
      fahrtenbuch_trips: [{ id: 't1', uber_trip_uuid: 'u1' }],
      partner_trip_exports: [{ uber_trip_uuid: 'u1', state }],
    };
    return show(baseNote({ ...RIDE, ride_start_at: '2026-10-13T08:00:00.000Z' }));
  };

  it('counts a proposed export and not a withdrawn one', async () => {
    expect(await proposalWithExport('exported')).toContain('notes.trips.proposals.one');
    expect(await proposalWithExport('withdrawn')).not.toContain('notes.trips.proposals');
  });

  it('shows no such line for a note without a ride', async () => {
    const text = await show(baseNote());
    expect(text).not.toContain('notes.trips.rideReidey');
  });

  it('marks an automatic link, and not a manual one', async () => {
    expect(await show(baseNote(RIDE), [link('automatic_reidey')])).toContain('noteTrips.state.automatic');
    expect(await show(baseNote(RIDE), [link('manual')])).not.toContain('noteTrips.state.automatic');
  });
});
