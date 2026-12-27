import type { supabase } from '../../lib/supabase';
import { fetchAllPaginated } from '../fetchAllPaginated';

/**
 * The company's live links of notes that must be in the plan
 * (`driver_note_trips`, `removed_at is null`): note id to the ids of the trips
 * it links. Read-only, paged (PostgREST stops at 1000 rows without a word),
 * through the caller's client. A link on a note a reviewer rejected is left
 * out, the way a rejected note is not listed. A failed read throws: a month
 * built without a link it did not hear about places a note on the wrong day.
 */
export type NoteTripLinksClient = Pick<typeof supabase, 'from'>;

interface LinkRow {
  id: string;
  note_id: string;
  trip_id: string;
  driver_notes: { verification_status: string | null } | { verification_status: string | null }[] | null;
}

type Page = PromiseLike<{ data: LinkRow[] | null; error: { message: string } | null }>;

const COLUMNS = 'id, note_id, trip_id, driver_notes!inner(verification_status)';

export async function loadNoteTripLinks(companyId: string, client: NoteTripLinksClient): Promise<Map<string, string[]>> {
  const rows = await fetchAllPaginated<LinkRow>((from, to) =>
    client.from('driver_note_trips').select(COLUMNS)
      .eq('company_id', companyId)
      .eq('driver_notes.note_planning_behavior', 'must_include_in_plan')
      .is('removed_at', null)
      .order('id').range(from, to) as unknown as Page);
  const links = new Map<string, string[]>();
  for (const row of rows) {
    const note = Array.isArray(row.driver_notes) ? row.driver_notes[0] : row.driver_notes;
    if (note?.verification_status === 'rejected') continue;
    links.set(row.note_id, [...(links.get(row.note_id) ?? []), row.trip_id]);
  }
  return links;
}
