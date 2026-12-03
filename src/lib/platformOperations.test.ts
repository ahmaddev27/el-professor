import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseCompanyOperations,
  parsePartnerConnectionPage,
  parseUberPullStatusRow,
  uberHistoryStateKey,
  OPERATIONS_PAGE_SIZE,
} from './platformOperations';
import { uberPullOutcomeKey } from './uberPullOutcomeLabels';

/**
 * The operations read models' answers, parsed (panel phase 2). What this holds
 * them to: a count the answer did not carry is unknown, never zero; a summary
 * that cannot be read refuses the page rather than claiming "0 / 0"; the
 * company page's three rows are each null where the company is not in that
 * list; and the client asks each function by its name with the arguments the
 * migration declares.
 */

const rpc = vi.hoisted(() => vi.fn());
vi.mock('./supabase', () => ({ supabase: { rpc } }));

const { fetchCompanyOperations, fetchPartnerConnections, fetchUberHistory, fetchUberPullStatus } =
  await import('./platformOperationsClient');

describe('parseUberPullStatusRow', () => {
  it('keeps the columns it knows and reads a missing count as unknown', () => {
    const row = parseUberPullStatusRow({
      company_id: 'c1', company_name: 'Firma', paused: true, last_success_day: '2026-12-01',
      days_failed: 2, days_with_gap: undefined, unlinked_count: -1, pending_links: '3',
    });
    expect(row).toEqual({
      company_id: 'c1', company_name: 'Firma', paused: true, last_success_day: '2026-12-01',
      days_failed: 2, days_with_gap: null, unlinked_count: null, pending_links: null,
    });
  });

  it('reads paused only from a true', () => {
    expect(parseUberPullStatusRow({ paused: 'true' }).paused).toBe(false);
  });
});

describe('parsePartnerConnectionPage', () => {
  const page = (summary: unknown) => ({
    ok: true, total: 1, limit: OPERATIONS_PAGE_SIZE, offset: 0, summary,
    items: [{ company_id: 'c1', company_name: 'Firma', connected: false, connected_since: null, last_pull_at: null, last_pull_outcome: null }],
  });

  it('carries the summary over every company', () => {
    const parsed = parsePartnerConnectionPage(page({ companies: 12, connected: 9 }));
    expect(parsed.ok && parsed.summary).toEqual({ companies: 12, connected: 9 });
  });

  it('refuses a page whose summary cannot be read, rather than show 0 / 0', () => {
    expect(parsePartnerConnectionPage(page(undefined))).toEqual({ ok: false, reason: 'malformed' });
    expect(parsePartnerConnectionPage(page({ companies: 12 }))).toEqual({ ok: false, reason: 'malformed' });
  });

  it('passes a refusal through', () => {
    expect(parsePartnerConnectionPage({ ok: false, reason: 'not_authorized' })).toEqual({ ok: false, reason: 'not_authorized' });
  });
});

describe('parseCompanyOperations', () => {
  it('reads the three rows, each null where the company is not in that list', () => {
    const parsed = parseCompanyOperations({
      ok: true, company_id: 'c1', days: 7,
      uber_pull: null, history: null,
      connection: { company_id: 'c1', company_name: 'Firma', connected: false },
    });
    expect(parsed).toMatchObject({ ok: true, companyId: 'c1', days: 7, uberPull: null, history: null });
    expect(parsed.ok && parsed.connection?.connected).toBe(false);
  });

  it('passes a refusal through and refuses a broken answer', () => {
    expect(parseCompanyOperations({ ok: false, reason: 'not_authorized' })).toEqual({ ok: false, reason: 'not_authorized' });
    expect(parseCompanyOperations({ ok: true, days: 7 })).toEqual({ ok: false, reason: 'malformed' });
    expect(parseCompanyOperations(null)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('the words for codes', () => {
  it('names the four history phases and leaves an unknown one raw', () => {
    expect(uberHistoryStateKey('wait_approval')).toBe('admin.ops.history.state.wait_approval');
    expect(uberHistoryStateKey('something_new')).toBeNull();
  });

  it('names a known outcome, and neither a crash nor an unknown code', () => {
    expect(uberPullOutcomeKey('imported_with_gap')).toBe('settings.uberPull.outcome.imported_with_gap');
    expect(uberPullOutcomeKey(null)).toBeNull();
    expect(uberPullOutcomeKey('toString')).toBeNull();
  });
});

describe('the client asks each function by name, with the migration\'s arguments', () => {
  beforeEach(() => {
    rpc.mockReset().mockResolvedValue({ data: { ok: false, reason: 'not_authorized' }, error: null });
  });

  it('the pull status: seven days, one page from the start', async () => {
    await fetchUberPullStatus();
    expect(rpc).toHaveBeenCalledWith('platform_uber_pull_status_list', { p_days: 7, p_limit: 100, p_offset: 0 });
  });

  it('the history and the connection: one page from the start', async () => {
    await fetchUberHistory();
    await fetchPartnerConnections();
    expect(rpc).toHaveBeenNthCalledWith(1, 'platform_uber_history_list', { p_limit: 100, p_offset: 0 });
    expect(rpc).toHaveBeenNthCalledWith(2, 'platform_partner_connection_list', { p_limit: 100, p_offset: 0 });
  });

  it('one company: its id and nothing else', async () => {
    await fetchCompanyOperations('c1');
    expect(rpc).toHaveBeenCalledWith('platform_company_operations', { p_company_id: 'c1' });
  });

  it('returns a refusal as a value and throws on a transport error', async () => {
    await expect(fetchUberHistory()).resolves.toEqual({ ok: false, reason: 'not_authorized' });
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(fetchUberHistory()).rejects.toThrow('boom');
  });
});
