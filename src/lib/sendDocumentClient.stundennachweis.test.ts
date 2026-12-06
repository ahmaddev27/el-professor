import { describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: {} }));

import { parseStundennachweisMailAnswer, readStundennachweisMailResponse } from './sendDocumentClient';

describe('parseStundennachweisMailAnswer', () => {
  it('reads a preview', () => {
    expect(parseStundennachweisMailAnswer({
      ok: true, mode: 'preview', month: 11, year: 2026, sheet_count: 2, recipient_count: 3,
      already_mailed: 1, driver_names: ['Anton Muster', 'Zora Beispiel'], limit_bytes: 20971520,
    })).toEqual({
      ok: true, reason: null, month: 11, year: 2026, sheetCount: 2, recipientCount: 3, alreadyMailed: 1,
      driverNames: ['Anton Muster', 'Zora Beispiel'], refusedDriverNames: [], delivered: null, results: [], restored: null,
    });
  });

  it('reads a partial send with its per-mail results and whether the record was put back', () => {
    const answer = parseStundennachweisMailAnswer({
      ok: false, reason: 'partial_delivery', mode: 'send', sheet_count: 1, recipient_count: 2, delivered: 1, restored: true,
      results: [{ to: 'v***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'failed' }],
    });
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe('partial_delivery');
    expect(answer.delivered).toBe(1);
    expect(answer.restored).toBe(true);
    expect(answer.results).toEqual([
      { to: 'v***@example.com', outcome: 'delivered' },
      { to: 'b***@example.com', outcome: 'failed' },
    ]);
  });

  it('reads any outcome but delivered as failed, the old `ok` field included', () => {
    const answer = parseStundennachweisMailAnswer({
      ok: false, reason: 'send_failed', results: [{ to: 'a***@example.com', ok: true }, { to: 'b***@example.com', outcome: 'DELIVERED' }],
    });
    expect(answer.results.map(r => r.outcome)).toEqual(['failed', 'failed']);
  });

  it('keeps the names a refusal is about apart from the sheets', () => {
    const answer = parseStundennachweisMailAnswer({
      ok: false, reason: 'sheet_changed_after_pdf', driverNames: ['Zora Beispiel'],
    });
    expect(answer.reason).toBe('sheet_changed_after_pdf');
    expect(answer.refusedDriverNames).toEqual(['Zora Beispiel']);
    expect(answer.driverNames).toEqual([]);
  });

  it('never reads an unreadable body as sent', () => {
    for (const body of [null, 'OK', [], { ok: 'true' }, { ok: 1 }]) {
      const answer = parseStundennachweisMailAnswer(body);
      expect(answer.ok).toBe(false);
      expect(answer.reason).toBe('send_failed');
    }
  });

  it('drops a count that is not a whole non-negative number', () => {
    const answer = parseStundennachweisMailAnswer({ ok: true, sheet_count: -1, recipient_count: 1.5, already_mailed: '2' });
    expect([answer.sheetCount, answer.recipientCount, answer.alreadyMailed]).toEqual([0, 0, 0]);
  });
});

describe('readStundennachweisMailResponse (FIX 2: the HTTP status and an unreadable answer)', () => {
  const gatewayBodies: unknown[] = [
    null,
    'Bad Gateway',
    { message: 'An invalid response was received from the upstream server' },
    { code: 'WORKER_LIMIT', message: 'Worker failed to respond' },
    { ok: false },
    { ok: false, reason: '' },
    { ok: 'true' },
  ];

  it('calls a send whose answer is not the function\'s own an unknown outcome, never a failure', () => {
    for (const status of [502, 503, 504, 546, 500, 200]) {
      for (const body of gatewayBodies) {
        const answer = readStundennachweisMailResponse('send', status, body);
        expect(answer.ok).toBe(false);
        expect(answer.reason).toBe('unknown_outcome');
      }
    }
  });

  it('calls a send that broke on the network an unknown outcome, because it may have left', () => {
    expect(readStundennachweisMailResponse('send', null, null).reason).toBe('unknown_outcome');
  });

  it('calls a send refused by the gateway with a 4xx a failed send: the function never ran', () => {
    for (const status of [401, 403, 404, 413, 429]) {
      expect(readStundennachweisMailResponse('send', status, { message: 'refused' }).reason).toBe('send_failed');
    }
  });

  it('reads the function\'s own answer whatever the status', () => {
    expect(readStundennachweisMailResponse('send', 409, { ok: false, reason: 'recently_mailed' }).reason).toBe('recently_mailed');
    expect(readStundennachweisMailResponse('send', 500, { ok: false, reason: 'record_failed' }).reason).toBe('record_failed');
    const sent = readStundennachweisMailResponse('send', 200, {
      ok: true, delivered: 2, recipient_count: 2,
      results: [{ to: 'a***@example.com', outcome: 'delivered' }, { to: 'b***@example.com', outcome: 'delivered' }],
    });
    expect(sent.ok).toBe(true);
    expect(sent.delivered).toBe(2);
  });

  it('keeps a preview\'s failures as they were: nothing was sent', () => {
    expect(readStundennachweisMailResponse('preview', null, null).reason).toBe('network');
    expect(readStundennachweisMailResponse('preview', 504, null).reason).toBe('send_failed');
    expect(readStundennachweisMailResponse('preview', 200, { ok: true, recipient_count: 1 }).ok).toBe(true);
  });
});
