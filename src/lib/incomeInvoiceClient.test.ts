import { describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: {} }));

const { parsePreview, readAnswer } = await import('./incomeInvoiceClient');

const identity = (answer: Record<string, unknown>) => answer;

describe('reading an RPC answer', () => {
  it('maps a refusal value to its reason', () => {
    expect(readAnswer({ ok: false, reason: 'range_too_long' }, null, identity))
      .toEqual({ ok: false, reason: 'range_too_long' });
  });

  it('tells a refusal, a network failure and a foreign answer apart', () => {
    expect(readAnswer(null, { code: '42501' }, identity)).toEqual({ ok: false, reason: 'not_authorized' });
    expect(readAnswer(null, {}, identity)).toEqual({ ok: false, reason: 'no_response' });
    expect(readAnswer(null, { code: 'XX000' }, identity)).toEqual({ ok: false, reason: 'unexpected' });
    expect(readAnswer(null, null, identity)).toEqual({ ok: false, reason: 'unexpected' });
    expect(readAnswer({ ok: false, reason: 'something_new' }, null, identity))
      .toEqual({ ok: false, reason: 'unexpected' });
  });

  it('answers unexpected when an ok answer cannot be read, instead of throwing', () => {
    expect(readAnswer({ ok: true }, null, parsePreview)).toEqual({ ok: false, reason: 'unexpected' });
  });

  it('reads a preview and ignores what the export no longer uses', () => {
    const figures = { bargeld_cents: 1, umsatz_cents: 2, trinkgeld_cents: 3, aktionen_cents: 4 };
    const preview = parsePreview({
      segments: [{ start: '2026-12-07', end: '2026-12-13', ...figures, uber_rows: 5, hand_rows_excluded: 0, days_without_uber: 1 }],
      cut_rows: [{ start: '2026-12-01', end: '2026-12-08' }], hand: { rows: 0, ...figures }, uber_rows: 5, unmatched_rows: 0,
      days_without_uber: ['2026-12-09'], overlapping: [{ number: 7 }],
      completed_day: '2026-12-23', latest_issuable_day: '2026-12-16', issuable_from: '2026-12-21', history: 'none',
      letterhead: { name: 'Muster GmbH' }, letterhead_complete: false, next_number: 3,
    });
    expect(preview.segments[0].aktionenCents).toBe(4);
    expect(preview.cutRows).toEqual([{ start: '2026-12-01', end: '2026-12-08' }]);
    expect(preview.completedDay).toBe('2026-12-23');
    expect(preview.letterhead.streetLine).toBeNull();
    expect(Object.keys(preview)).not.toContain('overlapping');
    expect(Object.keys(preview)).not.toContain('nextNumber');
  });
});
