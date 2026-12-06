/*
 * The window and plate functions tested here (`isWithinProposalWindow`,
 * `proposalPlateKey`, `vehicleAllowed`) are browser twins of the SQL, not
 * production code: no screen calls them, and the database alone decides which
 * trips are proposed. The real control of those rules, with a mutation control
 * per rule, is tests/rls/partner-note-ride-start.sql. The twins stay so a
 * reader can see the rules in TypeScript and so a change to them is noticed.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PROPOSAL_CHUNK, PROPOSAL_LIMIT, PROPOSAL_MAX_NOTES, PROPOSAL_WINDOW_MINUTES,
  chunkNoteIds, createProposalLoader, groupProposals, isWithinProposalWindow, proposalCount,
  proposalDisabledReason, proposalLabelKey, proposalNoteIds, proposalPlateKey, vehicleAllowed,
  type Proposal,
} from './noteTripProposals';
import { fetchNoteTripProposals } from '../lib/noteTripsClient';
import type { SupabaseClient } from '@supabase/supabase-js';

const MIGRATION = readFileSync('supabase/migrations/20261206160000_partner_note_ride_start.sql', 'utf8');

function row(over: Partial<Proposal> = {}): Proposal {
  return {
    note_id: 'n1', trip_id: 't1', proposal_rank: 1, distance_seconds: 60, vehicle_match: 'same_car',
    previously_removed: false, trip_date: '2026-11-03', start_at: '2026-11-03T07:15:00Z',
    start_time: '08:15:00', end_time: '08:45:00', car_identifier: 'B-XX 1234',
    route_start: 'Start', route_end: 'Ziel', original_driver_id: 'd1', original_driver_name: 'Fahrer Eins',
    assigned_driver_id: 'd1', assigned_driver_name: 'Fahrer Eins', is_canceled: false, is_simulated: false,
    assignment_planning_run_id: null, ...over,
  };
}

describe('constants against the migration', () => {
  it('match the database defaults and cap', () => {
    expect(MIGRATION).toContain(`c_max_notes    constant integer := ${PROPOSAL_MAX_NOTES};`);
    expect(MIGRATION).toContain(`p_window_minutes integer DEFAULT ${PROPOSAL_WINDOW_MINUTES}`);
    expect(MIGRATION).toContain(`p_limit          integer DEFAULT ${PROPOSAL_LIMIT}`);
    expect(PROPOSAL_CHUNK * PROPOSAL_LIMIT).toBeLessThan(1000);
  });
});

describe('grouping', () => {
  it('groups by note and sorts by rank', () => {
    const map = groupProposals([
      row({ trip_id: 'b', proposal_rank: 2 }), row({ trip_id: 'a', proposal_rank: 1 }),
      row({ note_id: 'n2', trip_id: 'c' }),
    ]);
    expect(map.get('n1')?.map(p => p.trip_id)).toEqual(['a', 'b']);
    expect(proposalCount(map, 'n1')).toBe(2);
    expect(proposalCount(map, 'n2')).toBe(1);
    expect(proposalCount(map, 'none')).toBe(0);
  });
});

describe('chunking', () => {
  it('splits 101 ids into 50, 50, 1 and drops duplicates keeping order', () => {
    const ids = Array.from({ length: 101 }, (_, i) => `id${i}`);
    expect(chunkNoteIds(ids).map(c => c.length)).toEqual([50, 50, 1]);
    expect(chunkNoteIds(['b', 'a', 'b'])).toEqual([['b', 'a']]);
    expect(chunkNoteIds([])).toEqual([]);
  });
});

describe('labels and disabled reasons', () => {
  it('names each vehicle match', () => {
    expect(proposalLabelKey('same_car')).toBe('noteTrips.proposal.match.sameCar');
    expect(proposalLabelKey('same_plate')).toBe('noteTrips.proposal.match.samePlate');
    expect(proposalLabelKey('unchecked')).toBe('noteTrips.proposal.match.unchecked');
  });

  it('allows an unchanged trip and gives PR 1 reasons for the others', () => {
    expect(proposalDisabledReason(row(), 'd1')).toBeNull();
    expect(proposalDisabledReason(row({ is_canceled: true }), 'd1')).toBe('noteTrips.problem.canceled');
    expect(proposalDisabledReason(row({ is_simulated: true }), 'd1')).toBe('noteTrips.problem.simulated');
    expect(proposalDisabledReason(row({ assigned_driver_id: 'd2' }), 'd1')).toBe('noteTrips.problem.reassigned');
    expect(proposalDisabledReason(row({ original_driver_id: 'd2', assigned_driver_id: 'd2' }), 'd1'))
      .toBe('noteTrips.warn.otherDriver');
  });
});

describe('window twin', () => {
  const ride = Date.parse('2026-11-03T07:00:00Z');
  const edge = ride + 90 * 60_000;
  it('is inclusive at both edges and out one second beyond', () => {
    expect(isWithinProposalWindow(edge, ride)).toBe(true);
    expect(isWithinProposalWindow(ride - 90 * 60_000, ride)).toBe(true);
    expect(isWithinProposalWindow(edge + 1000, ride)).toBe(false);
  });
  it('mutation control: a strict comparator flips the edge', () => {
    const strict = (d: number, w: number) => d < w;
    expect(isWithinProposalWindow(edge, ride, 90, strict)).toBe(false);
    expect(isWithinProposalWindow(edge, ride)).not.toBe(isWithinProposalWindow(edge, ride, 90, strict));
  });
});

describe('plate twin', () => {
  it('reads the SQL key', () => {
    expect(proposalPlateKey('B-XX 1234')).toBe('bxx1234');
    expect(proposalPlateKey('b xx-1234')).toBe('bxx1234');
    expect(proposalPlateKey('  ')).toBeNull();
    expect(proposalPlateKey('null')).toBeNull();
    expect(proposalPlateKey('\\n')).toBeNull();
    expect(proposalPlateKey('1234')).toBeNull();
    expect(proposalPlateKey(null)).toBeNull();
  });

  const note = { carId: 'c1', plate: 'B-XX 1234' };
  it('allows the note car, an equal or unknown plate, and refuses another plate or car', () => {
    expect(vehicleAllowed(note, { carId: 'c1', plate: 'K-ZZ 9' })).toBe(true);
    expect(vehicleAllowed(note, { carId: null, plate: 'b-xx-1234' })).toBe(true);
    expect(vehicleAllowed(note, { carId: null, plate: null })).toBe(true);
    expect(vehicleAllowed(note, { carId: null, plate: 'K-ZZ 9' })).toBe(false);
    expect(vehicleAllowed(note, { carId: 'c2', plate: 'B-XX 1234' })).toBe(false);
    expect(vehicleAllowed({ carId: null, plate: null }, { carId: 'c2', plate: 'K-ZZ 9' })).toBe(true);
  });

  it('mutation control: dropping the plate term lets the wrong plate through', () => {
    const withoutPlate = (n: typeof note, t: { carId: string | null }) => n.carId === null || t.carId === n.carId || t.carId === null;
    const wrong = { carId: null, plate: 'K-ZZ 9' };
    expect(withoutPlate(note, wrong)).toBe(true);
    expect(vehicleAllowed(note, wrong)).toBe(false);
  });
});

describe('which notes are asked', () => {
  const notes = [
    { id: 'ride', ride_start_at: '2026-11-03T07:15:00Z' },
    { id: 'linked', ride_start_at: '2026-11-03T07:15:00Z' },
    { id: 'none', ride_start_at: null },
  ];
  it('asks for a note with a ride start and no live link', () => {
    expect(proposalNoteIds(notes, new Map([['linked', 1]]))).toEqual(['ride']);
  });
  it('asks for every note with a ride start when the links are unknown', () => {
    expect(proposalNoteIds(notes, null)).toEqual(['ride', 'linked']);
  });
});

type Answer = { ok: true; rows: Proposal[] } | { ok: false };

/** A fetch whose answers the test releases by hand, in any order. */
function controlledFetch() {
  const pending: { ids: string[]; settle: (a: Answer) => void }[] = [];
  const fetch = (ids: string[]) => new Promise<Answer>(settle => { pending.push({ ids, settle }); });
  return { fetch, pending };
}

/** Two requests, the newer one answered first, then the older one. */
async function outOfOrder(newestOnly: boolean) {
  const { fetch, pending } = controlledFetch();
  const installed: (Map<string, Proposal[]> | null)[] = [];
  const load = createProposalLoader(fetch, p => { installed.push(p); }, { newestOnly });
  const first = load(['old']);
  const second = load(['new']);
  pending[1].settle({ ok: true, rows: [row({ note_id: 'new', trip_id: 'fresh' })] });
  await second;
  pending[0].settle({ ok: true, rows: [row({ note_id: 'old', trip_id: 'stale' })] });
  await first;
  return installed;
}

describe('the proposals loader', () => {
  it('installs the newest answer and drops a slower, older one', async () => {
    const installed = await outOfOrder(true);
    expect(installed).toHaveLength(1);
    expect([...installed[0]!.keys()]).toEqual(['new']);
  });

  it('mutation control: without the guard the stale answer overwrites the newer one', async () => {
    const installed = await outOfOrder(false);
    expect([...installed[installed.length - 1]!.keys()]).toEqual(['old']);
  });

  it('installs no answer, not an empty one, when the read fails', async () => {
    const { fetch, pending } = controlledFetch();
    const installed: (Map<string, Proposal[]> | null)[] = [];
    const load = createProposalLoader(fetch, p => { installed.push(p); });
    const done = load(['n1']);
    pending[0].settle({ ok: false });
    await done;
    expect(installed).toEqual([null]);
  });

  it('asks nothing for no notes and installs an empty answer', async () => {
    const { fetch, pending } = controlledFetch();
    const installed: (Map<string, Proposal[]> | null)[] = [];
    await createProposalLoader(fetch, p => { installed.push(p); })([]);
    expect(pending).toHaveLength(0);
    expect(installed.map(m => m?.size)).toEqual([0]);
  });
});

describe('the proposals read in chunks', () => {
  function client(failOnCall: number | null) {
    const calls: { p_note_ids: string[]; p_window_minutes: number; p_limit: number }[] = [];
    const rpc = async (_name: string, args: (typeof calls)[number]) => {
      calls.push(args);
      if (calls.length === failOnCall) return { data: null, error: { message: 'boom' } };
      return { data: args.p_note_ids.map(id => row({ note_id: id, trip_id: `t-${id}` })), error: null };
    };
    return { client: { rpc } as unknown as SupabaseClient, calls };
  }
  const ids = Array.from({ length: 51 }, (_, i) => `n${i}`);

  it('asks 50 notes at a time with the default window and limit', async () => {
    const { client: c, calls } = client(null);
    const result = await fetchNoteTripProposals(c, ids);
    expect(result.ok && result.rows.length).toBe(51);
    expect(calls.map(a => a.p_note_ids.length)).toEqual([50, 1]);
    expect(calls.every(a => a.p_window_minutes === 90 && a.p_limit === 10)).toBe(true);
  });

  it('fails the whole answer when a later chunk fails, so no partial list is shown as whole', async () => {
    const { client: c } = client(2);
    const result = await fetchNoteTripProposals(c, ids);
    expect(result.ok).toBe(false);
  });
});
