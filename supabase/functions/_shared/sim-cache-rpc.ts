/**
 * The one place the simulator's shared cache reaches the database: a service-role
 * client used ONLY for the four sim_* cache RPCs (sim_route_legs_lookup/store,
 * sim_geocode_lookup/store), which are granted to service_role alone. Deno side
 * (npm: import), so no test loads it; the logic around it is in
 * sim-route-cache-flow.ts and sim-geocode-cache.ts.
 *
 * Without SUPABASE_URL or the service key the answer is null and the cache is off.
 */
import { createClient } from 'npm:@supabase/supabase-js@2';
import type { RpcCall } from './sim-route-cache-flow.ts';

export function simCacheRpc(): RpcCall | null {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (url === '' || key === '') return null;
  const client = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  return async (name, args, timeoutMs) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const { data, error } = await client.rpc(name, args).abortSignal(controller.signal);
      return { data, error };
    } finally {
      clearTimeout(timer);
    }
  };
}
