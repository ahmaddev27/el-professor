import { describe, expect, it } from 'vitest';
import { createFakeSupabase } from '../test-utils/fakeSupabase';
import { countNotWritten, NOT_WRITTEN_OUTCOMES } from '../utils/tripExports';
import { fetchOfferedProposals, loadNotWrittenExports, loadTripExportMarks } from './tripExports';

const COMPANY = 'c0ffee00-0000-4000-8000-000000000001';

const client = (answers: Record<string, unknown[] | Error>) => {
  const fake = createFakeSupabase(call => {
    const answer = answers[call.table] ?? [];
    return answer instanceof Error ? { data: null, error: answer } : { data: answer, error: null };
  });
  return { ...fake, supabase: fake.client as never };
};

const TRIPS = [
  { id: 't-exported', uber_trip_uuid: 'u1' },
  { id: 't-withdrawn', uber_trip_uuid: 'u2' },
  { id: 't-old-pull', uber_trip_uuid: 'u3' },
  { id: 't-uploaded', uber_trip_uuid: null },
];
const EXPORTS = [{ uber_trip_uuid: 'u1', state: 'exported' }, { uber_trip_uuid: 'u2', state: 'withdrawn' }];

describe('loadTripExportMarks', () => {
  it('marks only the trips that have an export record, matched by the Uber trip id', async () => {
    const { supabase } = client({ fahrtenbuch_trips: TRIPS, partner_trip_exports: EXPORTS });
    const marks = await loadTripExportMarks(supabase, COMPANY, TRIPS.map(trip => trip.id));
    expect([...marks]).toEqual([['t-exported', 'exported'], ['t-withdrawn', 'withdrawn']]);
  });

  it('asks nothing for no trips and throws a failed read', async () => {
    const quiet = client({});
    expect((await loadTripExportMarks(quiet.supabase, COMPANY, [])).size).toBe(0);
    expect(quiet.calls).toEqual([]);
    const broken = client({ fahrtenbuch_trips: TRIPS, partner_trip_exports: new Error('down') });
    await expect(loadTripExportMarks(broken.supabase, COMPANY, ['t-exported'])).rejects.toThrow('down');
  });
});

describe('fetchOfferedProposals', () => {
  const proposals = [
    { note_id: 'n1', trip_id: 't-exported', proposal_rank: 1 },
    { note_id: 'n1', trip_id: 't-withdrawn', proposal_rank: 2 },
    { note_id: 'n1', trip_id: 't-uploaded', proposal_rank: 3 },
  ];

  it('drops a withdrawn trip and marks an exported one', async () => {
    const { supabase } = client({
      'rpc:note_trip_proposals': proposals, fahrtenbuch_trips: TRIPS, partner_trip_exports: EXPORTS,
    });
    const result = await fetchOfferedProposals(supabase, COMPANY, ['n1']);
    expect(result.ok && result.rows.map(row => [row.trip_id, row.reidey_export])).toEqual([
      ['t-exported', 'exported'], ['t-uploaded', undefined],
    ]);
  });

  it('answers nothing at all when the export records cannot be read', async () => {
    const { supabase } = client({
      'rpc:note_trip_proposals': proposals, fahrtenbuch_trips: TRIPS, partner_trip_exports: new Error('down'),
    });
    expect((await fetchOfferedProposals(supabase, COMPANY, ['n1'])).ok).toBe(false);
  });
});

describe('not-written exports', () => {
  it('counts by reason and leaves out what needs no notice', () => {
    const rows = ['day_uploaded', 'not_storable', 'day_uploaded', 'written', 'removed', null]
      .map(outcome => ({ outcome }));
    expect(countNotWritten(rows)).toEqual([
      { outcome: 'day_uploaded', count: 2 }, { outcome: 'not_storable', count: 1 },
    ]);
  });

  it('reads the company\'s exported rows with a not-written outcome only', async () => {
    const { supabase, calls } = client({ partner_trip_exports: [{ outcome: 'failed' }] });
    expect(await loadNotWrittenExports(supabase, COMPANY)).toEqual([{ outcome: 'failed', count: 1 }]);
    expect(calls[0].filters).toEqual(expect.arrayContaining(['eq:company_id', 'eq:state', 'in:outcome']));
  });

  // The fake records a filter's column only; a wrong state or outcome list would silence the notice, which then
  // reads as "everything arrived". Control: `.eq('state', 'withdrawn')` or `.in('outcome', ['written'])` turns it red.
  it('filters on state exported and on exactly the not-written outcomes', async () => {
    const asked: unknown[][] = [];
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'in', 'order']) {
      builder[method] = (...args: unknown[]) => { asked.push([method, ...args]); return builder; };
    }
    builder.range = () => Promise.resolve({ data: [{ outcome: 'failed' }], error: null });
    await loadNotWrittenExports({ from: () => builder } as never, COMPANY);
    expect(asked).toContainEqual(['eq', 'company_id', COMPANY]);
    expect(asked).toContainEqual(['eq', 'state', 'exported']);
    expect(asked).toContainEqual(['in', 'outcome', [...NOT_WRITTEN_OUTCOMES]]);
    expect([...NOT_WRITTEN_OUTCOMES].sort()).toEqual(['day_uploaded', 'failed', 'not_storable', 'refused_simulated_week', 'retries_exhausted']);
  });
});
