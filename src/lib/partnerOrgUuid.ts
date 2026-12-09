import type { supabase } from './supabase';

/**
 * The company's Uber organisation uuid as Reidey reported it, stored on its live
 * connection (`partner_connections.uber_org_uuid`, written only by the connect
 * and update functions). The simulator's Fahrtenbuch report is named with it.
 *
 * The live connection is the row that is not `revoked`, whatever else its
 * `status` says: a pull that failed (the nightly job's included) marks the row
 * `failed` and leaves the id in place, so a read of `active` rows alone
 * reported a stored id as missing (review of 09.12.2026). The Reidey card
 * reads the same row.
 *
 * No live connection and an empty column are a read that found no id
 * (`value: null`): the screen says the id is missing, which the operator can act
 * on. A failed read is not that claim (`read: false`): the screen says the id
 * could not be read. Either way the report keeps its own name, never a crash.
 */
export type UberOrgUuidRead = { readonly read: true; readonly value: string | null } | { readonly read: false };

export async function loadUberOrgUuid(companyId: string, client: typeof supabase): Promise<UberOrgUuidRead> {
  try {
    const { data, error } = await client
      .from('partner_connections')
      .select('uber_org_uuid')
      .eq('company_id', companyId)
      .neq('status', 'revoked')
      .order('connected_at', { ascending: false })
      .limit(1);
    if (error) return { read: false };
    const value = ((data ?? [])[0] as { uber_org_uuid?: unknown } | undefined)?.uber_org_uuid;
    return { read: true, value: typeof value === 'string' && value !== '' ? value : null };
  } catch {
    return { read: false };
  }
}
