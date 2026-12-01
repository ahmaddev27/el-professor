import type { supabase } from '../../lib/supabase';
import { fetchAllPaginated } from '../fetchAllPaginated';
import { TARIFF_TRIP_COLUMNS, tariffWindow, type TariffTripRow } from './fareTariff';

/**
 * The read behind `measureFareTariff`: the company's real, completed trips of
 * the tariff window, through the caller's own client and session (RLS decides
 * what is readable), paged because PostgREST stops at 1000 rows without an
 * error. Read-only; no migration and no RPC, because six months of a fleet's
 * rides are a few pages of narrow rows and an aggregate RPC would be a second
 * place where the window and the exclusions are written down.
 *
 * The server filters only shorten the answer: `readTariffTrips` judges every
 * row again, so nothing here decides what the tariff is measured from.
 */

export type TariffLoaderClient = Pick<typeof supabase, 'from'>;

type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;

export async function loadTariffTripRows(
  companyId: string,
  year: number,
  month: number,
  client: TariffLoaderClient,
): Promise<TariffTripRow[]> {
  const window = tariffWindow(year, month);
  if (!window) throw new Error(`fareTariffLoader: ${year}-${month} is not a calendar month`);
  const span = window.query;
  return fetchAllPaginated<TariffTripRow>((from, to) =>
    client.from('fahrtenbuch_trips').select(TARIFF_TRIP_COLUMNS)
      .eq('company_id', companyId).eq('is_simulated', false)
      .eq('is_canceled', false).eq('trip_status', 'completed')
      .gte('trip_date', span.from).lte('trip_date', span.to)
      .order('id').range(from, to) as unknown as Page<TariffTripRow>);
}
