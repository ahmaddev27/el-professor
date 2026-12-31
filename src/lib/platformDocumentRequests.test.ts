import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  documentMonth,
  parseDocumentRequestRow,
  unresolvedRequests,
  type DocumentRequestRow,
} from './platformDocumentRequests';

/**
 * The panel's list of monthly document requests (20261231120000). What this
 * holds it to: a status the build does not know is unknown and never sent, a
 * notification outcome it cannot read is not claimed as sent, a failed request
 * a later one made good is no longer open, and the client asks the function by
 * its name with the arguments the migration declares.
 */

const rpc = vi.hoisted(() => vi.fn());
vi.mock('./supabase', () => ({ supabase: { rpc } }));

const { fetchDocumentRequests, setFahrtenbuchStatus } = await import('./platformDocumentRequestsClient');

const row = (over: Record<string, unknown>): DocumentRequestRow => parseDocumentRequestRow({
  id: 'r1', company_id: 'c1', company_name: 'Firma', month: '2026-11-01',
  recipient_email: 'buero@example.com', status: 'sent', requested_at: '2026-12-02T10:00:00Z',
  sent_at: '2026-12-02T10:00:05Z', failure_code: null, notify_outcome: 'sent',
  fahrtenbuch_status: 'open', fahrtenbuch_changed_at: null, ...over,
});

describe('parseDocumentRequestRow', () => {
  it('keeps the columns the model answers', () => {
    expect(row({})).toEqual({
      id: 'r1', company_id: 'c1', company_name: 'Firma', month: '2026-11-01',
      recipient_email: 'buero@example.com', status: 'sent', requested_at: '2026-12-02T10:00:00Z',
      sent_at: '2026-12-02T10:00:05Z', failure_code: null, notify_outcome: 'sent',
      fahrtenbuch_status: 'open', fahrtenbuch_changed_at: null,
    });
  });

  it('reads a status it does not know as unknown, never as sent', () => {
    expect(row({ status: 'queued' }).status).toBe('unknown');
    expect(row({ status: undefined }).status).toBe('unknown');
  });

  it('claims no notification it cannot read', () => {
    expect(row({ notify_outcome: 'maybe' }).notify_outcome).toBeNull();
    expect(row({ notify_outcome: 'not_configured' }).notify_outcome).toBe('not_configured');
  });
});

describe('the Fahrtenbuch state', () => {
  it('reads the three states, and calls an unreadable one neither open nor sent', () => {
    expect(row({ fahrtenbuch_status: 'in_progress' }).fahrtenbuch_status).toBe('in_progress');
    expect(row({ fahrtenbuch_status: 'done' }).fahrtenbuch_status).toBeNull();
    expect(row({ fahrtenbuch_status: undefined }).fahrtenbuch_status).toBeNull();
  });

  it('is written by its function, and the answer is what the database stored', async () => {
    rpc.mockReset().mockResolvedValue({
      data: { success: true, fahrtenbuch_status: 'sent', fahrtenbuch_changed_at: '2026-12-31T20:00:00Z' }, error: null,
    });
    await expect(setFahrtenbuchStatus('r1', 'sent')).resolves.toEqual({
      fahrtenbuch_status: 'sent', fahrtenbuch_changed_at: '2026-12-31T20:00:00Z',
    });
    expect(rpc).toHaveBeenCalledWith('platform_monthly_document_request_set_fahrtenbuch', {
      p_request_id: 'r1', p_status: 'sent',
    });
  });

  it('throws a refusal', async () => {
    rpc.mockReset().mockResolvedValue({ data: { success: false, reason: 'denied', error: 'Nein' }, error: null });
    await expect(setFahrtenbuchStatus('r1', 'sent')).rejects.toThrow('Nein');
  });
});

describe('unresolvedRequests', () => {
  it('selects failed and unknown, not sent or running', () => {
    const rows = [
      row({ id: 'a', status: 'failed' }), row({ id: 'b', status: 'unknown', month: '2026-10-01' }),
      row({ id: 'c', status: 'sending', month: '2026-09-01' }), row({ id: 'd', month: '2026-08-01' }),
    ];
    expect(unresolvedRequests(rows).map(r => r.id)).toEqual(['a', 'b']);
  });

  it('drops a failure a newer request of the same company and month made good', () => {
    const newestFirst = [row({ id: 'ok' }), row({ id: 'old', status: 'failed' })];
    expect(unresolvedRequests(newestFirst)).toEqual([]);
  });

  it('keeps a failure newer than the last success', () => {
    const newestFirst = [row({ id: 'new', status: 'failed' }), row({ id: 'ok' })];
    expect(unresolvedRequests(newestFirst).map(r => r.id)).toEqual(['new']);
  });
});

describe('documentMonth', () => {
  it('reads the month of a stored first day, and nothing else', () => {
    expect(documentMonth('2026-11-01')).toEqual({ year: 2026, index: 10 });
    expect(documentMonth('2026-13-01')).toBeNull();
    expect(documentMonth('')).toBeNull();
  });
});

describe('fetchDocumentRequests', () => {
  beforeEach(() => {
    rpc.mockReset().mockResolvedValue({ data: { ok: false, reason: 'not_authorized' }, error: null });
  });

  it('asks for one page of a hundred, by zero-based page', async () => {
    await fetchDocumentRequests(2);
    expect(rpc).toHaveBeenCalledWith('platform_monthly_document_requests_list', { p_limit: 100, p_offset: 200 });
  });

  it('returns a refusal as a value and throws on a transport error', async () => {
    await expect(fetchDocumentRequests(0)).resolves.toEqual({ ok: false, reason: 'not_authorized' });
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(fetchDocumentRequests(0)).rejects.toThrow('boom');
  });

  it('refuses an answer without items rather than show an empty list', async () => {
    rpc.mockResolvedValueOnce({ data: { ok: true, total: 0 }, error: null });
    await expect(fetchDocumentRequests(0)).resolves.toEqual({ ok: false, reason: 'malformed' });
  });
});
