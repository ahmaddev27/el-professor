/**
 * Reads a company's live note–trip links (`public.driver_note_trips`,
 * `removed_at IS NULL`). The one read every screen and loader uses to learn
 * which trips are protected (geschützte Fahrten).
 *
 * Links are few — tens per company, never thousands — so this reads all of a
 * company's live links, paged anyway because PostgREST stops at 1000 rows in
 * silence. The SELECT policy is the tenant shape, so RLS confines it to the
 * company the session may read; the explicit `company_id` filter is the
 * `effectiveCompanyId` the screen is showing.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchAllPaginated } from '../utils/fetchAllPaginated';
import {
  indexProtectedTripLinks,
  type ProtectedTripLink,
} from '../utils/protectedTrips';

interface LinkRow {
  id: string;
  trip_id: string;
  note_id: string;
  link_method?: string | null;
  note: { note_type: string | null; driver_id: string | null; verification_status: string | null } | null;
}

export async function loadProtectedTripLinks(
  client: SupabaseClient,
  companyId: string,
  options: { tripIds?: readonly string[]; label?: string } = {},
): Promise<ProtectedTripLink[]> {
  const rows = await fetchAllPaginated<LinkRow>(
    (from, to) => {
      let q = client
        .from('driver_note_trips')
        .select('id, trip_id, note_id, link_method, note:driver_notes(note_type, driver_id, verification_status)')
        .eq('company_id', companyId)
        .is('removed_at', null);
      if (options.tripIds) q = q.in('trip_id', [...options.tripIds]);
      return q.order('id', { ascending: true }).range(from, to) as unknown as PromiseLike<{
        data: LinkRow[] | null;
        error: { message: string } | null;
      }>;
    },
    { label: options.label },
  );
  return rows.map(r => ({
    linkId: r.id,
    tripId: r.trip_id,
    noteId: r.note_id,
    noteType: r.note?.note_type ?? null,
    noteDriverId: r.note?.driver_id ?? null,
    noteVerificationStatus: r.note?.verification_status ?? null,
    linkMethod: r.link_method ?? null,
  }));
}

/** Trip id → live links, for a company. */
export async function loadProtectedTripIndex(
  client: SupabaseClient,
  companyId: string,
  options: { tripIds?: readonly string[]; label?: string } = {},
): Promise<Map<string, ProtectedTripLink[]>> {
  return indexProtectedTripLinks(await loadProtectedTripLinks(client, companyId, options));
}
