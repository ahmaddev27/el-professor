import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { de } from '../i18n';
import { mailedSinceSaved } from '../../supabase/functions/_shared/send-document-core';
import {
  isMailableSheet,
  mailedCurrentSheet,
  stundennachweisMailOffersPerSheet,
  stundennachweisMailReasonKey,
} from './stundennachweisMail';

describe('stundennachweisMailReasonKey', () => {
  it('names a sentence for every reason the function sends', () => {
    const reasons = [
      'invalid_request', 'unknown_kind', 'too_many_sheets', 'no_company', 'account_not_active',
      'company_not_active', 'not_authorized', 'not_authenticated', 'sheet_not_found', 'mixed_months',
      'sheet_not_from_monatsplanung', 'sheet_without_pdf', 'sheet_changed_after_pdf', 'pdf_path_invalid',
      'pdf_missing', 'no_recipients', 'recently_mailed', 'too_large', 'send_failed', 'not_configured',
      'network', 'company_state_unavailable', 'permission_unavailable', 'sheets_unavailable',
      'recipients_unavailable', 'partial_delivery', 'record_failed', 'unknown_outcome',
    ];
    for (const reason of reasons) {
      const key = stundennachweisMailReasonKey(reason);
      expect(key, reason).not.toBe('stn.mail.reason.generic');
      expect(de[key], reason).toBeTruthy();
    }
  });

  it('names a sentence for every reason the kind\'s own source can answer', () => {
    // Read from the function's source, so a reason added there without a
    // sentence here fails rather than reading as the generic failure.
    const sources = [
      '../../supabase/functions/send-document/stundennachweis.ts',
      '../../supabase/functions/_shared/send-document-core.ts',
    ].map(path => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
    const reasons = new Set([...sources.matchAll(/reason: ["']([a-z_]+)["']/g)].map(m => m[1]));
    expect(reasons.size).toBeGreaterThan(15);
    expect(reasons).toContain('record_failed');
    expect(reasons).toContain('partial_delivery');
    for (const reason of reasons) {
      expect(stundennachweisMailReasonKey(reason), reason).not.toBe('stn.mail.reason.generic');
    }
  });

  it('reads an unknown or missing reason as the generic failure', () => {
    expect(stundennachweisMailReasonKey('something_new')).toBe('stn.mail.reason.generic');
    expect(stundennachweisMailReasonKey(null)).toBe('stn.mail.reason.generic');
    expect(stundennachweisMailReasonKey('toString')).toBe('stn.mail.reason.generic');
  });
});

describe('stundennachweisMailOffersPerSheet', () => {
  it('offers single sends for a month too large or partly unsendable', () => {
    expect(stundennachweisMailOffersPerSheet('too_large', 2)).toBe(true);
    expect(stundennachweisMailOffersPerSheet('sheet_changed_after_pdf', 3)).toBe(true);
  });

  it('never for one sheet, nor for a refusal that holds for every sheet', () => {
    expect(stundennachweisMailOffersPerSheet('too_large', 1)).toBe(false);
    expect(stundennachweisMailOffersPerSheet('not_authorized', 4)).toBe(false);
    expect(stundennachweisMailOffersPerSheet('no_recipients', 4)).toBe(false);
    expect(stundennachweisMailOffersPerSheet(null, 4)).toBe(false);
  });
});

describe('isMailableSheet', () => {
  it('is a Monatsplanung sheet with a stored PDF', () => {
    expect(isMailableSheet({ generation_source: 'monatsplanung', pdf_storage_path: 'c/2026/11/x.pdf' })).toBe(true);
    expect(isMailableSheet({ generation_source: 'fahrtenbuch', pdf_storage_path: 'c/2026/11/x.pdf' })).toBe(false);
    expect(isMailableSheet({ generation_source: 'monatsplanung', pdf_storage_path: '' })).toBe(false);
    expect(isMailableSheet({ generation_source: 'monatsplanung', pdf_storage_path: null })).toBe(false);
    expect(isMailableSheet({})).toBe(false);
  });
});

describe('mailedCurrentSheet', () => {
  const cases: Array<[string | null, string | null]> = [
    ['2026-12-06T10:00:00Z', '2026-12-06T09:00:00Z'],
    ['2026-12-06T10:00:00Z', '2026-12-06T10:00:00Z'],
    ['2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z'],
    [null, '2026-12-06T10:00:00Z'],
    ['2026-12-06T10:00:00Z', null],
    ['not a time', '2026-12-06T10:00:00Z'],
    ['2026-12-06T10:00:00Z', 'not a time'],
  ];

  it('gives the function\'s answer in every case', () => {
    for (const [mailed, generated] of cases) {
      expect(mailedCurrentSheet(mailed, generated), `${mailed} / ${generated}`)
        .toBe(mailedSinceSaved({ mailed_at: mailed, generated_at: generated }));
    }
  });

  it('a sheet saved again after its mail reads as not sent', () => {
    expect(mailedCurrentSheet('2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z')).toBe(false);
    expect(mailedCurrentSheet('2026-12-06T10:00:00Z', '2026-12-06T09:00:00Z')).toBe(true);
  });
});
