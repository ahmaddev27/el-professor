/**
 * The document requests read model, called (20261231120000). One
 * `supabase.rpc`, a POST, because the model is VOLATILE and records its own
 * read. A transport failure throws; a refusal the function decided comes back
 * as a value, so its `denied` row is kept and the screen can say why.
 */
import { supabase } from './supabase';
import { DIRECTORY_PAGE_SIZE, directoryOffset, parsePlatformReadPage, type PlatformReadResult } from './platformReadModels';
import {
  parseDocumentRequestRow, parseFahrtenbuchState,
  type DocumentRequestRow, type FahrtenbuchState, type FahrtenbuchStatus,
} from './platformDocumentRequests';
import { callPlatformRpc } from './platformRpc';

/** One page of the requests, newest first; `pageIndex` counts from zero. */
export async function fetchDocumentRequests(pageIndex: number): Promise<PlatformReadResult<DocumentRequestRow>> {
  const { data, error } = await supabase.rpc('platform_monthly_document_requests_list', {
    p_limit: DIRECTORY_PAGE_SIZE, p_offset: directoryOffset(pageIndex),
  });
  if (error) throw new Error(error.message);
  return parsePlatformReadPage(data, parseDocumentRequestRow);
}

/** Records whether the Fahrtenbuch went out; sends nothing. Throws what `callPlatformRpc` throws. */
export async function setFahrtenbuchStatus(requestId: string, status: FahrtenbuchStatus): Promise<FahrtenbuchState> {
  return parseFahrtenbuchState(await callPlatformRpc('platform_monthly_document_request_set_fahrtenbuch', {
    p_request_id: requestId, p_status: status,
  }));
}
