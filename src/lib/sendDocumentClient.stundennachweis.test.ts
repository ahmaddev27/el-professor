import { describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: {} }));

import { parseStundennachweisMailAnswer } from './sendDocumentClient';

describe('parseStundennachweisMailAnswer', () => {
  it('reads a preview', () => {
    expect(parseStundennachweisMailAnswer({
      ok: true, mode: 'preview', month: 11, year: 2026, sheet_count: 2, recipient_count: 3,
      already_mailed: 1, driver_names: ['Anton Muster', 'Zora Beispiel'], limit_bytes: 20971520,
    })).toEqual({
      ok: true, reason: null, month: 11, year: 2026, sheetCount: 2, recipientCount: 3, alreadyMailed: 1,
      driverNames: ['Anton Muster', 'Zora Beispiel'], refusedDriverNames: [], delivered: null, results: [], recorded: null,
    });
  });

  it('reads a partial send with its per-mail results', () => {
    const answer = parseStundennachweisMailAnswer({
      ok: false, mode: 'send', sheet_count: 1, recipient_count: 2, delivered: 1, recorded: true,
      results: [{ to: 'v***@example.com', ok: true }, { to: 'b***@example.com', ok: false }],
    });
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe('send_failed');
    expect(answer.delivered).toBe(1);
    expect(answer.results).toEqual([{ to: 'v***@example.com', ok: true }, { to: 'b***@example.com', ok: false }]);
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
