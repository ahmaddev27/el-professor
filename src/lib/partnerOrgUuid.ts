import type { supabase } from './supabase';

/**
 * The company's Uber organisation uuid as Reidey reported it, stored on its live
 * connection (`partner_connections.uber_org_uuid`, written only by the connect
 * and update functions). The simulator's Fahrtenbuch report is named with it.
 *
 * A failed read, no live connection and an empty column all answer null: the
 * report then keeps its own name and the screen says the id is missing, which is
 * a claim the operator can act on, never a crash.
 */
export async function loadUberOrgUuid(companyId: string, client: typeof supabase): Promise<string | null> {
  try {
    const { data, error } = await client
      .from('partner_connections')
      .select('uber_org_uuid')
      .eq('company_id', companyId)
      .eq('status', 'active')
      .order('connected_at', { ascending: false })
      .limit(1);
    if (error) return null;
    const value = ((data ?? [])[0] as { uber_org_uuid?: unknown } | undefined)?.uber_org_uuid;
    return typeof value === 'string' && value !== '' ? value : null;
  } catch {
    return null;
  }
}
