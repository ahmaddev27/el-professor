import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from '../../test-utils/fakeSupabase';
import { textOf } from '../../test-utils/tree';
import type { Proposal } from '../../utils/noteTripProposals';

/** Reidey exports in the dialog: marked, and a withdrawn one is not offered for a new link. */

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
const proposal = (tripId: string, start: string): Proposal => ({
  ...trip(tripId, start), note_id: NOTE.id, trip_id: tripId, proposal_rank: 1, distance_seconds: 60,
  vehicle_match: 'unchecked', previously_removed: false,
} as unknown as Proposal);

let linkedTripIds: string[] = [];

beforeEach(() => {
  linkedTripIds = [];
  world.fake = createFakeSupabase(call => {
    if (call.table === 'fahrtenbuch_trips') return { data: TRIPS, error: null };
    if (call.table === 'partner_trip_exports') return { data: EXPORTS, error: null };
    if (call.table === 'driver_note_trips') {
      return { data: linkedTripIds.map(id => ({ id: `l-${id}`, trip_id: id, note_id: NOTE.id, note: null })), error: null };
    }
    return { data: [], error: null };
  }).client;
});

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

  it('does not offer a withdrawn trip as a proposal either', async () => {
    const text = textOf(await open([proposal('t-withdrawn', '09:22:00')]));
    expect(text).not.toContain('09:22');
  });

  it('keeps showing a withdrawn trip this note already links, with its badge', async () => {
    linkedTripIds = ['t-withdrawn'];
    const text = textOf(await open());
    expect(text).toContain('09:22');
    expect(text).toContain('Von Reidey zurückgezogen');
  });
});
