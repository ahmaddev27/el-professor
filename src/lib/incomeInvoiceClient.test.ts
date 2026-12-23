import { describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: {} }));

const { forgetRequestId, parsePreview, readAnswer, requestIdFor } = await import('./incomeInvoiceClient');

const identity = (answer: Record<string, unknown>) => answer;

describe('reading an RPC answer', () => {
  it('maps a refusal value to its reason', () => {
    expect(readAnswer({ ok: false, reason: 'figures_changed' }, null, identity))
      .toEqual({ ok: false, reason: 'figures_changed' });
  });

  it('tells a platform refusal, a network failure and a foreign answer apart', () => {
    expect(readAnswer(null, { code: '42501', hint: 'platform_session_not_allowed' }, identity))
      .toEqual({ ok: false, reason: 'platform_session_not_allowed' });
    expect(readAnswer(null, {}, identity)).toEqual({ ok: false, reason: 'no_response' });
    expect(readAnswer(null, { code: 'XX000' }, identity)).toEqual({ ok: false, reason: 'unexpected' });
    expect(readAnswer(null, null, identity)).toEqual({ ok: false, reason: 'unexpected' });
    expect(readAnswer({ ok: false, reason: 'something_new' }, null, identity))
      .toEqual({ ok: false, reason: 'unexpected' });
  });

  it('reads a preview', () => {
    const figures = { bargeld_cents: 1, umsatz_cents: 2, trinkgeld_cents: 3, aktionen_cents: 4 };
    const preview = parsePreview({
      segments: [{ start: '2026-12-07', end: '2026-12-13', ...figures, uber_rows: 5, hand_rows_excluded: 0, days_without_uber: 1 }],
      cut_rows: [], hand: { rows: 0, ...figures }, uber_rows: 5, unmatched_rows: 0, days_without_uber: ['2026-12-09'],
      overlapping: [{ number: 7, period_start: '2026-12-01', period_end: '2026-12-02' }],
      completed_day: '2026-12-23', latest_issuable_day: '2026-12-16', issuable_from: '2026-12-21', history: 'none',
      letterhead: { name: 'Muster GmbH' }, letterhead_complete: false, next_number: null,
    });
    expect(preview.segments[0].aktionenCents).toBe(4);
    expect(preview.overlapping[0]).toEqual({ number: 7, start: '2026-12-01', end: '2026-12-02' });
    expect(preview.nextNumber).toBeNull();
    expect(preview.letterhead.streetLine).toBeNull();
  });
});

describe('the request id of an attempt', () => {
  const values = new Map<string, string>();
  const store = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };

  it('is reused until the database has answered', () => {
    const first = requestIdFor('a', store);
    expect(requestIdFor('a', store)).toBe(first);
    forgetRequestId('a', store);
    expect(requestIdFor('a', store)).not.toBe(first);
  });

  it('survives a reload through the store and storage that refuses', () => {
    values.set('el-professor.income-invoice.b', 'kept');
    expect(requestIdFor('b', store)).toBe('kept');
    const refusing = { getItem: () => { throw new Error('no'); }, setItem: () => { throw new Error('no'); }, removeItem: () => {} };
    const id = requestIdFor('c', refusing);
    expect(requestIdFor('c', refusing)).toBe(id);
  });
});
