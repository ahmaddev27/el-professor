/**
 * The note dialog's one question to Reidey: "fetch the trips that were
 * exported since the last fetch" (edge function `trip-exports-fetch`, owner
 * 26.12.2026). The function decides whether it asks Reidey at all (one pause
 * of 60 s after the last try) and answers with what it did; this module reads
 * that answer and never throws.
 */
export type TripExportsFetchState =
  | 'fetched' | 'recent' | 'busy'
  | 'not_connected' | 'token_rejected' | 'seal_unreadable' | 'unavailable'
  /** 401 or 403: the session, its company or the Notizen edit right was refused. */
  | 'refused';

export interface TripExportsFetchOutcome {
  state: TripExportsFetchState;
  /** Feed entries applied by this call; a reason to read the list again. */
  entries: number;
}

const OK_STATES: ReadonlySet<string> = new Set(['fetched', 'recent', 'busy']);
const FAILED_STATES: ReadonlySet<string> = new Set(['not_connected', 'token_rejected', 'seal_unreadable', 'unavailable']);
const UNAVAILABLE: TripExportsFetchOutcome = { state: 'unavailable', entries: 0 };

const entriesOf = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** The answer of one call, as `functions.invoke` returns it. */
export function tripExportsOutcomeOf(data: unknown, error: unknown): TripExportsFetchOutcome {
  if (error) {
    const status = (error as { context?: { status?: unknown } } | null)?.context?.status;
    return status === 401 || status === 403 ? { state: 'refused', entries: 0 } : UNAVAILABLE;
  }
  const answer = data as { ok?: unknown; state?: unknown; reason?: unknown; entries?: unknown } | null;
  if (answer?.ok === true && typeof answer.state === 'string' && OK_STATES.has(answer.state)) {
    return { state: answer.state as TripExportsFetchState, entries: entriesOf(answer.entries) };
  }
  if (answer?.ok === false && typeof answer.reason === 'string' && FAILED_STATES.has(answer.reason)) {
    return { state: answer.reason as TripExportsFetchState, entries: entriesOf(answer.entries) };
  }
  return UNAVAILABLE;
}

/** What this module needs of the Supabase client (the real one, or a test's stand-in). */
export interface FunctionsCaller {
  functions: { invoke(name: string, options?: { method?: 'POST' }): Promise<{ data: unknown; error: unknown }> };
}

/**
 * How long the browser waits for one answer: a little above the longest time the
 * function itself may run (`WORKER_LIFETIME_MS`, 60 s, in
 * `supabase/functions/_shared/trip-exports-core.ts`, which also keeps its own
 * safety margin inside it). A dead network or a laptop that slept leaves the
 * call open for ever, and the dialog would never ask again. A test reads the
 * core's value and compares.
 */
export const ASK_LIMIT_MS = 65_000;

export async function askReideyForTrips(client: FunctionsCaller): Promise<TripExportsFetchOutcome> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const limit = new Promise<TripExportsFetchOutcome>((resolve) => {
    timer = setTimeout(() => resolve(UNAVAILABLE), ASK_LIMIT_MS);
  });
  const call = (async (): Promise<TripExportsFetchOutcome> => {
    try {
      const { data, error } = await client.functions.invoke('trip-exports-fetch', { method: 'POST' });
      return tripExportsOutcomeOf(data, error);
    } catch {
      return UNAVAILABLE;
    }
  })();
  try {
    // A late answer after the limit settles `call` into nothing: the race has already been decided.
    return await Promise.race([call, limit]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
