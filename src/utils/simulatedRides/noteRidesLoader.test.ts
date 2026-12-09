import { describe, expect, it } from 'vitest';
import { createFakeSupabase } from '../../test-utils/fakeSupabase';
import { loadNoteRides, noteRideReadWindow, type NoteRidesLoaderClient } from './noteRidesLoader';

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
  it('reads the company and the month, read-only, and returns the ride as typed', async () => {
    const { fake, client } = reader([[ROW]]);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.problems).toEqual([]);
    expect(read.rides).toEqual([{
      id: 'nr-1', noteId: 'note-1', driverId: 'drv-1', carId: 'car-1', fromAddress: 'Hauptstraße 5', toAddress: 'Bahnhofstraße 12',
      km: 7.35, startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z'),
    }]);
    expect(fake.calls.map(c => [c.table, c.op])).toEqual([['driver_note_rides', 'select']]);
    expect(fake.calls[0].filters).toEqual(expect.arrayContaining(['eq:company_id', 'gte:start_at', 'lt:start_at']));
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
    expect(read.problems.map(p => p.text).join(' ')).toContain('nr-4');
    expect(read.problems.map(p => p.text).join(' ')).toContain('nr-5');
    expect(read.problems.map(p => p.key)).toEqual(['engine.noteRides.problem.noDriver', 'engine.noteRides.problem.unreadable']);
  });

  it('a failed read is a problem and no rides, never an empty month', async () => {
    const { client } = reader([], true);
    const read = await loadNoteRides('company-1', 2026, 9, client);
    expect(read.rides).toEqual([]);
    expect(read.problems).toHaveLength(1);
  });

  it('asks for exactly the month\'s operating-day span, as instants', async () => {
    const bounds: Record<string, unknown> = {};
    const chain: Record<string, unknown> = new Proxy({}, {
      get: (_t, prop: string) => {
        if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: [], error: null });
        return (...args: unknown[]) => { if (prop === 'gte' || prop === 'lt' || prop === 'lte') bounds[prop] = args[1]; return chain; };
      },
    });
    await loadNoteRides('company-1', 2026, 2, { from: () => ({ select: () => chain }) } as unknown as NoteRidesLoaderClient);
    // 04:00 Berlin on 1 February is 03:00Z (CET); on 1 March the same.
    expect(bounds).toEqual({ gte: '2026-02-01T03:00:00.000Z', lt: '2026-03-01T03:00:00.000Z' });
  });
});

describe('noteRideReadWindow', () => {
  const inside = (iso: string, w: { from: string; to: string }) => Date.parse(iso) >= Date.parse(w.from) && Date.parse(iso) < Date.parse(w.to);

  it('puts 03:59 on the 1st of the next month in this month and 04:00 in the next', () => {
    const feb = noteRideReadWindow(2026, 2)!;
    expect(inside('2026-03-01T02:59:00Z', feb)).toBe(true);
    expect(inside('2026-03-01T03:00:00Z', feb)).toBe(false);
    const mar = noteRideReadWindow(2026, 3)!;
    expect(inside('2026-03-01T03:00:00Z', mar)).toBe(true);
    expect(inside('2026-03-01T02:59:00Z', mar)).toBe(false);
  });

  it('takes the hour from the settings, the year from December and the zone offset from the date (summer time)', () => {
    expect(noteRideReadWindow(2026, 12)).toEqual({ from: '2026-12-01T03:00:00.000Z', to: '2027-01-01T03:00:00.000Z' });
    expect(noteRideReadWindow(2026, 7)).toEqual({ from: '2026-07-01T02:00:00.000Z', to: '2026-08-01T02:00:00.000Z' });
    expect(noteRideReadWindow(2026, 7, { operatingDayStartHour: 6 })!.from).toBe('2026-07-01T04:00:00.000Z');
  });

  it('has no window for a setting the generator refuses', () => {
    expect(noteRideReadWindow(2026, 7, { timeZone: 'Nowhere/Land' })).toBeNull();
  });
});
