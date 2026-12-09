import { describe, expect, it } from 'vitest';
import { createFakeSupabase } from '../../test-utils/fakeSupabase';
import { loadNoteRides, type NoteRidesLoaderClient } from './noteRidesLoader';

/** The reads behind a month's typed rides: read-only, paged, company and window, a rejected note left out, a failed read reported. */

const ROW = {
  id: 'nr-1', note_id: 'note-1', from_address: 'Hauptstraße 5', to_address: 'Bahnhofstraße 12', km: '7.35',
  start_at: '2026-09-08T08:00:00Z', end_at: '2026-09-08T08:40:00Z',
  driver_notes: { driver_id: 'drv-1', car_id: 'car-1', verification_status: null },
};

function reader(pages: unknown[][], error = false) {
  let page = 0;
  const fake = createFakeSupabase(() => (error ? { data: null, error: { message: 'boom' } } : { data: pages[page++] ?? [], error: null }));
  return { fake, client: fake.client as unknown as NoteRidesLoaderClient };
}

describe('loadNoteRides', () => {
  it('reads the company, the month and its two-day reach, read-only, and returns the ride as typed', async () => {
    const { fake, client } = reader([[ROW]]);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.problems).toEqual([]);
    expect(read.rides).toEqual([{
      id: 'nr-1', noteId: 'note-1', driverId: 'drv-1', carId: 'car-1', fromAddress: 'Hauptstraße 5', toAddress: 'Bahnhofstraße 12',
      km: 7.35, startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z'),
    }]);
    expect(fake.calls.map(c => [c.table, c.op])).toEqual([['driver_note_rides', 'select']]);
    expect(fake.calls[0].filters).toEqual(expect.arrayContaining(['eq:company_id', 'gte:start_at', 'lte:start_at']));
    expect(fake.calls[0].filters).toContain('gte:start_at');
  });

  it('pages past the 1000 rows PostgREST stops at', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => ({ ...ROW, id: `nr-${i}` }));
    const { client } = reader([full, [{ ...ROW, id: 'nr-last' }]]);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.rides).toHaveLength(1001);
  });

  it('leaves out a ride on a rejected note, and keeps one on a note still waiting', async () => {
    const rejected = { ...ROW, id: 'nr-2', driver_notes: { driver_id: 'drv-1', car_id: 'car-1', verification_status: 'rejected' } };
    const waiting = { ...ROW, id: 'nr-3', driver_notes: { driver_id: 'drv-1', car_id: 'car-1', verification_status: 'pending' } };
    const { client } = reader([[ROW, rejected, waiting]]);
    expect((await loadNoteRides('company-1', 2026, 9, client)).rides.map(r => r.id)).toEqual(['nr-1', 'nr-3']);
  });

  it('reports a ride it cannot use, and never drops it silently', async () => {
    const noDriver = { ...ROW, id: 'nr-4', driver_notes: { driver_id: null, car_id: 'car-1', verification_status: null } };
    const badTime = { ...ROW, id: 'nr-5', start_at: 'not a time' };
    const { client } = reader([[ROW, noDriver, badTime]]);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.rides.map(r => r.id)).toEqual(['nr-1']);
    expect(read.problems).toHaveLength(2);
    expect(read.problems.join(' ')).toContain('nr-4');
    expect(read.problems.join(' ')).toContain('nr-5');
  });

  it('a failed read is a problem and no rides, never an empty month', async () => {
    const { client } = reader([], true);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.rides).toEqual([]);
    expect(read.problems).toHaveLength(1);
  });
});
