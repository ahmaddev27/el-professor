import { describe, expect, it } from 'vitest';
import { createFakeSupabase } from '../../test-utils/fakeSupabase';
import { loadNoteTripLinks, type NoteTripLinksClient } from './noteTripLinksLoader';

/** The live links of must-include notes: company-scoped, paged, rejected notes left out, a failed read thrown. */

const row = (id: string, noteId: string, tripId: string, status: string | null = null) => ({
  id, note_id: noteId, trip_id: tripId, driver_notes: { verification_status: status },
});

function reader(pages: unknown[][], error = false) {
  let page = 0;
  const fake = createFakeSupabase(() => (error ? { data: null, error: { message: 'boom' } } : { data: pages[page++] ?? [], error: null }));
  return { fake, client: fake.client as unknown as NoteTripLinksClient };
}

describe('loadNoteTripLinks', () => {
  it('asks for the company, must-include notes and live links only, and groups trips by note', async () => {
    const { fake, client } = reader([[row('l1', 'n1', 't1'), row('l2', 'n1', 't2'), row('l3', 'n2', 't3')]]);
    const links = await loadNoteTripLinks('company-1', client);
    expect([...links.entries()]).toEqual([['n1', ['t1', 't2']], ['n2', ['t3']]]);
    expect(fake.calls.map(c => [c.table, c.op])).toEqual([['driver_note_trips', 'select']]);
    expect(fake.calls[0].filters).toEqual(expect.arrayContaining(['eq:company_id', 'eq:driver_notes.note_planning_behavior', 'is:removed_at']));
  });

  it('pages past the 1000 rows PostgREST stops at', async () => {
    const full = Array.from({ length: 1000 }, (_, i) => row(`l${i}`, `n${i}`, `t${i}`));
    const { client } = reader([full, [row('last', 'n-last', 't-last')]]);
    expect((await loadNoteTripLinks('company-1', client)).size).toBe(1001);
  });

  it('leaves out a link on a rejected note and keeps one on a note still waiting', async () => {
    const { client } = reader([[row('l1', 'n1', 't1', 'rejected'), row('l2', 'n2', 't2', 'pending')]]);
    expect([...(await loadNoteTripLinks('company-1', client)).keys()]).toEqual(['n2']);
  });

  it('throws on a failed read instead of reading it as "no links"', async () => {
    const { client } = reader([], true);
    await expect(loadNoteTripLinks('company-1', client)).rejects.toThrow(/boom/);
  });
});
