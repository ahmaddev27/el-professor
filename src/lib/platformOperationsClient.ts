/**
 * The operations read models, called (panel phase 2, 20261203120000).
 *
 * One `supabase.rpc` each — a POST, because the models are VOLATILE and record
 * their own read — handed to the pure parsers in `platformOperations.ts`. A
 * transport or privilege failure throws; a refusal the function decided
 * (`not_authorized`) comes back as a value, so its `denied` row is kept and
 * the screen can say why.
 */
import { supabase } from './supabase';
import { parsePlatformReadPage, type PlatformReadRefusal, type PlatformReadResult } from './platformReadModels';
import {
  OPERATIONS_PAGE_SIZE,
  OPERATIONS_PULL_DAYS,
  parseCompanyOperations,
  parsePartnerConnectionPage,
  parseUberHistoryRow,
  parseUberPullStatusRow,
  type CompanyOperations,
  type PartnerConnectionPage,
  type UberHistoryRow,
  type UberPullStatusRow,
} from './platformOperations';

async function call(fn: string, args: Record<string, unknown>): Promise<unknown> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data;
}

/** The first page of the morning pull's state, problems first. */
export async function fetchUberPullStatus(): Promise<PlatformReadResult<UberPullStatusRow>> {
  const data = await call('platform_uber_pull_status_list', {
    p_days: OPERATIONS_PULL_DAYS, p_limit: OPERATIONS_PAGE_SIZE, p_offset: 0,
  });
  return parsePlatformReadPage(data, parseUberPullStatusRow, OPERATIONS_PAGE_SIZE);
}

/** The first page of unfinished history rebuilds, those waiting for a yes first. */
export async function fetchUberHistory(): Promise<PlatformReadResult<UberHistoryRow>> {
  const data = await call('platform_uber_history_list', { p_limit: OPERATIONS_PAGE_SIZE, p_offset: 0 });
  return parsePlatformReadPage(data, parseUberHistoryRow, OPERATIONS_PAGE_SIZE);
}

/** The first page of the Reidey connection, the unconnected first, with the summary over every company. */
export async function fetchPartnerConnections(): Promise<PartnerConnectionPage | PlatformReadRefusal> {
  const data = await call('platform_partner_connection_list', { p_limit: OPERATIONS_PAGE_SIZE, p_offset: 0 });
  return parsePartnerConnectionPage(data);
}

/** The three rows of one company, in one call and one audit row. */
export async function fetchCompanyOperations(companyId: string): Promise<CompanyOperations | PlatformReadRefusal> {
  const data = await call('platform_company_operations', { p_company_id: companyId });
  return parseCompanyOperations(data);
}
