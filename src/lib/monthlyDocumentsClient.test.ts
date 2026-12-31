import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readMonthlyDocumentsResponse, requestMonthlyDocuments } from './monthlyDocumentsClient';

const world = vi.hoisted(() => ({ token: 'token' as string | null }));

vi.mock('./supabase', () => ({
  supabase: {
    auth: {
      getSession: async () => ({ data: { session: world.token ? { access_token: world.token } : null } }),
    },
  },
}));

const send = () => requestMonthlyDocuments({
  month: '2026-11', recipient: 'steuer@example.com', confirmed: true,
  income: new Blob(['%PDF-1']), cash: new Blob(['%PDF-2']),
});

describe('readMonthlyDocumentsResponse', () => {
  it('reads the function\'s own answers', () => {
    expect(readMonthlyDocumentsResponse(200, { ok: true, to: 'steuer@example.com' })).toEqual({ ok: true });
    expect(readMonthlyDocumentsResponse(429, { ok: false, reason: 'rate_limited' }))
      .toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('reads a gateway answer as unknown, unless it refused before the function ran', () => {
    expect(readMonthlyDocumentsResponse(504, { message: 'timeout' })).toEqual({ ok: false, reason: 'unknown_outcome' });
    expect(readMonthlyDocumentsResponse(null, null)).toEqual({ ok: false, reason: 'unknown_outcome' });
    expect(readMonthlyDocumentsResponse(404, null)).toEqual({ ok: false, reason: 'refused' });
    expect(readMonthlyDocumentsResponse(401, { message: 'expired' })).toEqual({ ok: false, reason: 'not_authenticated' });
    expect(readMonthlyDocumentsResponse(413, null)).toEqual({ ok: false, reason: 'too_large' });
  });
});

describe('requestMonthlyDocuments', () => {
  const fetchFake = vi.fn();

  beforeEach(() => {
    world.token = 'token';
    fetchFake.mockReset().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchFake);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends the month, the address, the declaration and the two files', async () => {
    expect(await send()).toEqual({ ok: true });
    expect(JSON.parse(fetchFake.mock.calls[0][1].body)).toEqual({
      kind: 'monthly_documents', month: '2026-11', recipient_email: 'steuer@example.com',
      confirmed: true, confirmation_version: 'notes-complete-v1',
      income_pdf: btoa('%PDF-1'), cash_pdf: btoa('%PDF-2'),
    });
  });

  it('sends nothing without a session', async () => {
    world.token = null;
    expect(await send()).toEqual({ ok: false, reason: 'not_authenticated' });
    expect(fetchFake).not.toHaveBeenCalled();
  });

  it('a broken connection is an unknown outcome', async () => {
    fetchFake.mockRejectedValue(new Error('offline'));
    expect(await send()).toEqual({ ok: false, reason: 'unknown_outcome' });
  });
});
