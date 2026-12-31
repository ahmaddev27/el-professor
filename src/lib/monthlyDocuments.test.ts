import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PDF_BYTES } from '../../supabase/functions/_shared/monthly-documents-core';
import {
  mayRequestMonthlyDocuments, monthlyDocumentsHintKey, monthlyDocumentsReasonKey, prepareMonthlyFiles,
  type MonthlyDocumentsAccess, type MonthlyFilesDeps,
} from './monthlyDocuments';

const access = (over: Partial<MonthlyDocumentsAccess> = {}): MonthlyDocumentsAccess => ({
  scopeKind: 'own', can: () => true, ledgerInScope: true, ...over,
});

describe('mayRequestMonthlyDocuments', () => {
  it('allows the company itself with both rights and the whole till', () => {
    expect(mayRequestMonthlyDocuments(access())).toBe(true);
  });

  it.each(['support', 'view', 'none'] as const)('refuses a %s context: the declaration is the customer\'s', kind => {
    expect(mayRequestMonthlyDocuments(access({ scopeKind: kind }))).toBe(false);
  });

  it('refuses without any of the three page rights, or without the payouts', () => {
    expect(mayRequestMonthlyDocuments(access({ can: page => page !== 'documents' }))).toBe(false);
    expect(mayRequestMonthlyDocuments(access({ can: page => page !== 'income' }))).toBe(false);
    expect(mayRequestMonthlyDocuments(access({ can: page => page !== 'cash-balance' }))).toBe(false);
    expect(mayRequestMonthlyDocuments(access({ ledgerInScope: false }))).toBe(false);
  });
});

const pdf = (size = 10, logoMissing = false) => ({
  blob: new Blob([new Uint8Array(size)]), fileName: 'x.pdf', logoMissing,
});

describe('prepareMonthlyFiles', () => {
  const deps = {
    drawIncome: vi.fn(), readCashBook: vi.fn(), drawCashBook: vi.fn(),
  };
  const run = (over: Partial<MonthlyFilesDeps<string>> = {}) =>
    prepareMonthlyFiles<string>({ ledgerInScope: true, incomeBlocked: false, ...deps, ...over });

  beforeEach(() => {
    deps.drawIncome.mockReset().mockResolvedValue(pdf());
    deps.readCashBook.mockReset().mockResolvedValue('ledger');
    deps.drawCashBook.mockReset().mockResolvedValue(pdf(20, true));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('makes both files from the ledger it read', async () => {
    const files = await run();
    expect(files).toMatchObject({ ok: true, logoMissing: true });
    expect(deps.drawCashBook).toHaveBeenCalledWith('ledger');
  });

  it('draws nothing without the payouts or without Uber figures', async () => {
    expect(await run({ ledgerInScope: false })).toEqual({ ok: false, reason: 'ledger_out_of_scope' });
    expect(await run({ incomeBlocked: true })).toEqual({ ok: false, reason: 'no_uber_rows' });
    expect(deps.readCashBook).not.toHaveBeenCalled();
    expect(deps.drawIncome).not.toHaveBeenCalled();
  });

  it('a failed read or drawing gives no file at all', async () => {
    deps.readCashBook.mockRejectedValueOnce(new Error('read'));
    expect(await run()).toEqual({ ok: false, reason: 'cash_read_failed' });
    deps.drawCashBook.mockRejectedValueOnce(new Error('draw'));
    expect(await run()).toEqual({ ok: false, reason: 'file_failed' });
  });

  it('refuses two files that are only together over the function\'s limit', async () => {
    deps.drawIncome.mockResolvedValue(pdf(MAX_PDF_BYTES / 2 + 1));
    deps.drawCashBook.mockResolvedValue(pdf(MAX_PDF_BYTES / 2));
    expect(await run()).toEqual({ ok: false, reason: 'too_large' });
  });
});

describe('monthlyDocumentsReasonKey', () => {
  it('names a known refusal and never prints an unknown one', () => {
    expect(monthlyDocumentsReasonKey('rate_limited')).toBe('mdoc.reason.rateLimited');
    expect(monthlyDocumentsReasonKey('constructor')).toBe('mdoc.reason.sendFailed');
  });

  it('warns that the mail may still arrive after a failed send or a lost answer', () => {
    expect(monthlyDocumentsHintKey('send_failed')).toBe('mdoc.hint.mayArriveCheck');
    expect(monthlyDocumentsHintKey('unknown_outcome')).toBe('mdoc.hint.mayArrive');
    expect(monthlyDocumentsHintKey('not_authorized')).toBeNull();
  });
});
