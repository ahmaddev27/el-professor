import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PROPOSAL_CHUNK, PROPOSAL_LIMIT, PROPOSAL_MAX_NOTES, PROPOSAL_WINDOW_MINUTES,
  chunkNoteIds, groupProposals, isWithinProposalWindow, proposalCount, proposalDisabledReason,
  proposalLabelKey, proposalPlateKey, vehicleAllowed, type Proposal,
} from './noteTripProposals';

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
