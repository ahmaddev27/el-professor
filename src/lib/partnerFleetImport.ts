/**
 * The fleet import's reading side: what the pull and the two import RPCs
 * answered, turned into something a screen can state without guessing.
 *
 * ## An unreadable answer is a failure, never "0 created"
 *
 * `parseImportResult` returns null for anything that does not carry the
 * counts, and the screen shows its error state for null. A zero the code
 * invented because a field was missing would read as "nothing to import",
 * which is a claim.
 */
import type { TranslationKey } from '../i18n';
import type { BackfillProgress, EarningsOutcome } from './uberBackfill';

export type ImportScope = 'drivers' | 'vehicles';

/**
 * Why one partner link was not turned into a driver or a car.
 *
 * `limit_reached` is UNREACHABLE as of `20261026110000` and is kept
 * deliberately. The two import RPCs never called the fleet-cap triggers; they
 * caught them, by the German text of the message
 * (`IF SQLERRM LIKE 'Fahrerlimit%'` / `'Fahrzeuglimit%'`), and that migration
 * drops both triggers. Nothing else in the database raises P0001 with either
 * sentence, so the server can no longer produce this reason and
 * `import.skip.limitReached` is a label for an outcome that cannot occur.
 *
 * It stays for two reasons and neither is inertia: the `EXCEPTION` blocks still
 * re-raise every OTHER P0001, so deleting them would turn a future trigger's
 * per-row refusal into a whole-batch failure; and a row that has been skipped
 * for this reason may still be stored in an older `partner_*_links` history, so
 * a build that could not name it would render `unknown`. Retiring the code and
 * its two dictionary entries is a follow-up, not this change — and it is listed
 * as one, rather than left to be rediscovered.
 */
export type SkipReason =
  | 'name_missing' | 'name_taken' | 'name_ambiguous' | 'name_inactive' | 'unlinked' | 'limit_reached'
  | 'plate_missing' | 'plate_duplicate' | 'plate_unavailable';

export interface SkippedRow {
  linkId: string;
  /** The partner's own name for the driver, or their plate. */
  label: string;
  reason: SkipReason | 'unknown';
}

export interface ImportResult {
  created: number;
  linked: number;
  /**
   * The company's links still waiting for a person after the run (drivers
   * only). Null when the answer carried neither `pending` nor a `skipped_count`
   * to stand in for it: a count nobody sent is not shown as zero.
   */
  pending: number | null;
  /**
   * Cars whose empty Fahrzeugtyp the vehicle import filled from the partner's
   * make and model. Null for drivers, and for an answer from before the field
   * existed: a count nobody sent is not shown as zero.
   */
  typed: number | null;
  skipped: SkippedRow[];
}

const SKIP_KEYS: Record<SkipReason, TranslationKey> = {
  name_missing: 'import.skip.nameMissing',
  name_taken: 'import.skip.nameTaken',
  name_ambiguous: 'import.skip.nameAmbiguous',
  name_inactive: 'import.skip.nameInactive',
  unlinked: 'import.skip.unlinked',
  limit_reached: 'import.skip.limitReached',
  plate_missing: 'import.skip.plateMissing',
  plate_duplicate: 'import.skip.plateDuplicate',
  plate_unavailable: 'import.skip.plateUnavailable',
};

export function skipReasonKey(reason: SkippedRow['reason'], scope: ImportScope): TranslationKey {
  if (reason !== 'unknown') return SKIP_KEYS[reason];
  return scope === 'drivers' ? 'import.skip.unknownDriver' : 'import.skip.unknownVehicle';
}

/** The pull function's reasons; most send the operator to Einstellungen. */
const PULL_KEYS: Record<string, TranslationKey> = {
  not_connected: 'partner.pull.error.notConnected',
  seal_unreadable: 'partner.pull.error.sealUnreadable',
  token_rejected: 'partner.pull.error.tokenRejected',
  partner_unavailable: 'partner.pull.error.partnerUnavailable',
  not_authorized: 'partner.pull.error.notAuthorized',
  vehicles_unavailable: 'import.error.vehiclesUnavailable',
  seal_key_missing: 'partner.pull.error.notConfigured',
  endpoint_missing: 'partner.pull.error.notConfigured',
  endpoint_unparsable: 'partner.pull.error.notConfigured',
  endpoint_not_https: 'partner.pull.error.notConfigured',
  endpoint_has_credentials: 'partner.pull.error.notConfigured',
  endpoint_private_host: 'partner.pull.error.notConfigured',
  endpoint_unexpected_port: 'partner.pull.error.notConfigured',
  endpoint_has_path: 'partner.pull.error.notConfigured',
};

export function pullReasonKey(reason: string | undefined): TranslationKey {
  return (reason ? PULL_KEYS[reason] : undefined) ?? 'import.error.pullGeneric';
}

/** The import RPCs' stable HINTs. */
export function importErrorKey(hint: unknown): TranslationKey {
  if (hint === 'platform_session_not_allowed') return 'import.error.platformSession';
  if (hint === 'not_authorized') return 'import.error.notAuthorized';
  return 'import.error.importGeneric';
}

const KNOWN_REASONS = new Set<string>(Object.keys(SKIP_KEYS));

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

export function parseImportResult(data: unknown, scope: ImportScope): ImportResult | null {
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) return null;
  const created = count(row.created);
  const linked = count(row.linked);
  if (created === null || linked === null || !Array.isArray(row.skipped)) return null;

  const skipped: SkippedRow[] = row.skipped.map(entry => {
    const item = entry as Record<string, unknown>;
    const reason = typeof item.reason === 'string' && KNOWN_REASONS.has(item.reason)
      ? (item.reason as SkipReason) : 'unknown';
    const label = scope === 'drivers' ? item.name : item.plate;
    return {
      linkId: String(item.link_id ?? ''),
      label: typeof label === 'string' ? label : '',
      reason,
    };
  });
  return {
    created, linked,
    pending: scope === 'drivers' ? pendingCount(row) : null,
    typed: scope === 'vehicles' ? count(row.typed) : null,
    skipped,
  };
}

/**
 * `pending` is what the 27.11.2026 import answers; the answer before it only
 * had `skipped_count`, which for the roster was the same set of links.
 */
function pendingCount(row: Record<string, unknown>): number | null {
  return count(row.pending) ?? count(row.skipped_count);
}

// ── One button, every leg (14.10.2026) ──────────────────────────────────────
//
// The legs run in this order and each is independent: a leg that fails is
// recorded and the next one still runs. What a leg does (the pull, then the
// import RPC, and how each answer is read) is the former card's `run`, moved
// here unchanged so a test can drive it.

export const IMPORT_LEGS: readonly ImportScope[] = ['drivers', 'vehicles'];

export const IMPORT_RPC: Record<ImportScope, string> = {
  drivers: 'partner_drivers_import',
  vehicles: 'partner_vehicles_import',
};

/** What `partner-pull` counted. A figure the answer did not carry stays null. */
export interface PullCounts {
  seen: number | null;
  new: number | null;
  departed: number | null;
  returned: number | null;
  truncated: boolean;
}

export type LegOutcome =
  | { scope: ImportScope; status: 'done'; seen: number; pull: PullCounts; result: ImportResult }
  | { scope: ImportScope; status: 'failed'; reason: TranslationKey }
  /** The partner does not offer this yet. Not a failure of the data or the click. */
  | { scope: ImportScope; status: 'unavailable'; reason: TranslationKey };

export interface ImportDeps {
  pull(scope: ImportScope): Promise<{ data: unknown; error: unknown }>;
  importRpc(rpc: string): Promise<{ data: unknown; error: unknown }>;
}

export function parsePullCounts(answer: Record<string, unknown> | null): PullCounts {
  return {
    seen: count(answer?.seen),
    new: count(answer?.new),
    departed: count(answer?.departed),
    returned: count(answer?.returned),
    truncated: answer?.truncated === true,
  };
}

/**
 * The reason a failed `partner-pull` call carried.
 *
 * Every non-2xx answer of an edge function reaches supabase-js as a
 * `FunctionsHttpError` with `data: null`; the function's own `{ok:false, reason}`
 * is only in the body of `error.context`, a fetch `Response`. Reading `data`
 * alone turned every refusal (token rejected, not connected, partner down) into
 * the generic "could not be fetched" sentence. The body is read from a clone so
 * a caller that already consumed it still works, and anything unreadable (a
 * network failure, Kong's own 502, a body that is not JSON) answers undefined,
 * which stays the generic sentence.
 */
export async function pullFailureReason(error: unknown): Promise<string | undefined> {
  const context = (error as { context?: unknown } | null)?.context as
    { clone?: () => { json: () => Promise<unknown> }; json?: () => Promise<unknown> } | undefined;
  try {
    const body = context?.clone ? await context.clone().json() : await context?.json?.();
    const reason = (body as { reason?: unknown } | null)?.reason;
    return typeof reason === 'string' ? reason : undefined;
  } catch {
    return undefined;
  }
}

function failedPull(scope: ImportScope, reason: string | undefined): LegOutcome {
  const key = pullReasonKey(reason);
  return reason === 'vehicles_unavailable'
    ? { scope, status: 'unavailable', reason: key }
    : { scope, status: 'failed', reason: key };
}

export async function runImportLeg(scope: ImportScope, deps: ImportDeps): Promise<LegOutcome> {
  // A throw after the pull came from the import RPC, whose transaction may have
  // committed before the answer was lost, so "nothing was changed" would be a
  // claim this leg cannot make.
  let pulledOk = false;
  try {
    const pulled = await deps.pull(scope);
    if (pulled.error) return failedPull(scope, await pullFailureReason(pulled.error));
    const answer = pulled.data as Record<string, unknown> | null;
    if (!answer?.ok) return failedPull(scope, typeof answer?.reason === 'string' ? answer.reason : undefined);
    pulledOk = true;
    const imported = await deps.importRpc(IMPORT_RPC[scope]);
    if (imported.error) {
      return { scope, status: 'failed', reason: importErrorKey((imported.error as { hint?: unknown }).hint) };
    }
    const result = parseImportResult(imported.data, scope);
    const pull = parsePullCounts(answer);
    return result
      ? { scope, status: 'done', seen: pull.seen ?? 0, pull, result }
      : { scope, status: 'failed', reason: 'import.error.importGeneric' };
  } catch {
    return { scope, status: 'failed', reason: pulledOk ? 'import.error.importGeneric' : 'import.error.pullGeneric' };
  }
}

export type EarningsLeg = { scope: 'earnings'; earnings: EarningsOutcome };
export type FleetOutcome = LegOutcome | EarningsLeg;

/** Runs the earnings leg; progress goes to `report`. */
export type EarningsRunner = (report: (p: BackfillProgress) => void) => Promise<EarningsOutcome>;

/**
 * Sequential on purpose: one request at a time against the partner and the
 * database. Drivers come first because the earnings are written against the
 * driver links they create; a leg that failed does not stop the next one.
 */
export async function runFleetImport(
  deps: ImportDeps, earnings?: EarningsRunner, report: (p: BackfillProgress) => void = () => {},
): Promise<FleetOutcome[]> {
  const outcomes: FleetOutcome[] = [];
  for (const scope of IMPORT_LEGS) outcomes.push(await runImportLeg(scope, deps));
  if (earnings) outcomes.push({ scope: 'earnings', earnings: await earnings(report) });
  return outcomes;
}

function legSucceeded(o: FleetOutcome): boolean {
  if (o.scope !== 'earnings') return o.status === 'done';
  // A gap (an earner with no earnings) is deliberately not a clean success.
  return o.earnings.status === 'done' || o.earnings.status === 'nothing';
}

/** `success` only when every leg imported; anything else is never reported as one. */
export function overallStatus(outcomes: readonly FleetOutcome[]): 'success' | 'partial' | 'failed' {
  const done = outcomes.filter(legSucceeded).length;
  if (done === outcomes.length && done > 0) return 'success';
  // A gap imported everything Reidey sent: partial, never failed and never success.
  const gap = outcomes.some(o => o.scope === 'earnings' && o.earnings.status === 'gap');
  return done > 0 || gap ? 'partial' : 'failed';
}
