import { describe, expect, it, vi } from 'vitest';

vi.mock('./supabase', () => ({ supabase: { rpc: vi.fn() } }));

const { parseApproveAnswer, parseUberHistoryReport } = await import('./uberHistoryApproval');
import { validReport } from '../components/income/uberHistoryFixtures';

describe('parseUberHistoryReport', () => {
  it('reads a waiting plan', () => {
    const r = parseUberHistoryReport(validReport());
    expect(r.kind).toBe('waiting');
    if (r.kind === 'waiting') {
      expect(r.fingerprint).toBe('a'.repeat(64));
      expect(r.view.replaced.centsInserted).toBe(123400);
      expect(r.view.weeks[0].monday).toBe('2026-03-02');
    }
  });

  it('treats no plan and every other phase as nothing', () => {
    expect(parseUberHistoryReport({ ok: true, planned: false })).toEqual({ kind: 'nothing' });
    for (const phase of ['measure', 'stage', 'apply', 'done']) {
      expect(parseUberHistoryReport({ ok: true, planned: true, phase, approved: false, fingerprint: null, view: null })).toEqual({ kind: 'nothing' });
    }
  });

  it('fails on a refusal, a missing view, a bad fingerprint and made-up fields', () => {
    expect(parseUberHistoryReport({ ok: false, reason: 'not_authorized' }).kind).toBe('failed');
    expect(parseUberHistoryReport(null).kind).toBe('failed');
    expect(parseUberHistoryReport({ ...validReport(), view: null }).kind).toBe('failed');
    expect(parseUberHistoryReport({ ...validReport(), fingerprint: 'XYZ' }).kind).toBe('failed');
    expect(parseUberHistoryReport({ ...validReport(), fingerprint: null }).kind).toBe('failed');
    const missing = validReport();
    delete (missing.view as Record<string, unknown>).hand_held;
    expect(parseUberHistoryReport(missing).kind).toBe('failed');
    const text = validReport();
    (text.view as { days_total: unknown }).days_total = '12';
    expect(parseUberHistoryReport(text).kind).toBe('failed');
    const fraction = validReport();
    (fraction.view.replaced as { cents_deleted: unknown }).cents_deleted = 1.5;
    expect(parseUberHistoryReport(fraction).kind).toBe('failed');
    const noTypeCount = validReport();
    delete (noTypeCount.view as Record<string, unknown>).kept_type_missing;
    expect(parseUberHistoryReport(noTypeCount).kind).toBe('failed');
    const noChangedCount = validReport();
    delete (noChangedCount.view as Record<string, unknown>).weeks_changed_since_approval;
    expect(parseUberHistoryReport(noChangedCount).kind).toBe('failed');
    const badKey = validReport();
    delete (badKey.view.hand_held as Record<string, unknown>).differs;
    expect(parseUberHistoryReport(badKey).kind).toBe('failed');
  });
});

describe('parseApproveAnswer', () => {
  it('reads the closed reasons', () => {
    expect(parseApproveAnswer({ ok: true, reason: 'approved' })).toEqual({ kind: 'answered', ok: true, reason: 'approved' });
    expect(parseApproveAnswer({ ok: false, reason: 'report_changed' })).toEqual({ kind: 'answered', ok: false, reason: 'report_changed' });
  });

  it('fails on an unknown reason, a contradiction or garbage', () => {
    expect(parseApproveAnswer({ ok: false, reason: 'whatever' }).kind).toBe('failed');
    expect(parseApproveAnswer({ ok: true, reason: 'not_waiting' }).kind).toBe('failed');
    expect(parseApproveAnswer({ ok: false, reason: 'approved' }).kind).toBe('failed');
    expect(parseApproveAnswer('x').kind).toBe('failed');
    expect(parseApproveAnswer(null).kind).toBe('failed');
  });
});
