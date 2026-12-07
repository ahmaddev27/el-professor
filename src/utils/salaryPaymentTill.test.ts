import { vi } from 'vitest';
vi.mock('../lib/supabase', () => ({ supabase: {} }));
import { describe, expect, it } from 'vitest';
import {
  cashMovementEntries,
  summarizeCashLedger,
  type CashLedgerLabels,
  type CashMovementRow,
} from './cashLedger';
import { decidePaymentWrite, paymentFieldLock } from './salaryPaymentWrite';
import { paymentRowOffersTill } from './salaryPaymentReceiptRow';
import { tillResultFromRpc } from '../lib/salaryPaymentTill';

const labels: CashLedgerLabels = {
  bargeldIncome: 'in', beleg: 'Beleg', gehaltsquittung: 'GQ', gehaltsquittungStorno: 'Storno',
  manualIn: 'ein', manualOut: 'aus', salaryPayment: 'Gehaltszahlung', other: 'x',
};

const row = (over: Partial<CashMovementRow>): CashMovementRow => ({
  id: 'm1', direction: 'out', amount: '300.00', movement_date: '2026-03-15',
  source_type: 'salary_payment', source_id: 'p1', description: 'Gehaltszahlung', ...over,
});

describe('a salary_payment movement in the till', () => {
  it('is labelled and counted as a payout', () => {
    const [entry] = cashMovementEntries([row({})], labels);
    expect(entry.source).toBe('salary_payment');
    const sum = summarizeCashLedger([entry]);
    expect(sum.balanceCents).toBe(-30000);
    expect(sum.salaryPayoutCents).toBe(30000);
  });
  it('control: an unknown source type is not a payout', () => {
    const sum = summarizeCashLedger(cashMovementEntries([row({ source_type: 'other_kind' })], labels));
    expect(sum.salaryPayoutCents).toBe(0);
  });
});

describe('a payment in the till is locked', () => {
  const base = { payment_type: 'cash' as const, source_type: 'manual', amount: 300 };
  it('refuses an edit with in_till_locked', () => {
    expect(decidePaymentWrite({ origin: 'edit', existing: { ...base, in_till: true } } as never))
      .toEqual({ kind: 'refused', refusal: 'in_till_locked' });
  });
  it('control: the same payment out of the till updates', () => {
    expect(decidePaymentWrite({ origin: 'edit', existing: { ...base, in_till: false } } as never))
      .toEqual({ kind: 'update' });
  });
  it('locks the fields while in the till', () => {
    expect(paymentFieldLock({ ...base, in_till: true } as never)).toBe('in_till');
    expect(paymentFieldLock({ ...base, in_till: false } as never)).not.toBe('in_till');
  });
});

describe('who is offered the Kassenbuch switch', () => {
  const ctx = { scope: 'own_company', mayEditSalaries: true } as const;
  it('a manual cash payment of the own company with edit rights', () => {
    expect(paymentRowOffersTill({ payment_type: 'cash', source_type: 'manual' }, ctx)).toBe(true);
  });
  it.each([
    ['bank', { payment_type: 'bank', source_type: 'manual' }, ctx],
    ['gehaltsquittung', { payment_type: 'cash', source_type: 'gehaltsquittung' }, ctx],
    ['bar zurück', { payment_type: 'cash', source_type: 'weekly_cash_difference' }, ctx],
    ['other company', { payment_type: 'cash', source_type: 'manual' }, { scope: 'other_company', mayEditSalaries: true }],
    ['no edit right', { payment_type: 'cash', source_type: 'manual' }, { scope: 'own_company', mayEditSalaries: false }],
  ])('not for %s', (_n, payment, context) => {
    expect(paymentRowOffersTill(payment as never, context as never)).toBe(false);
  });
});

describe('reading the RPC answer', () => {
  it('ok with in_till is a success', () => {
    expect(tillResultFromRpc({ ok: true, in_till: true }, null)).toEqual({ ok: true, inTill: true });
  });
  it('a refusal value carries its reason', () => {
    expect(tillResultFromRpc({ ok: false, reason: 'not_cash' }, null)).toEqual({ ok: false, reason: 'not_cash' });
  });
  it('a raised hint is read, a bare 42501 is not_authorized, no code is no_response', () => {
    expect(tillResultFromRpc(null, { code: '42501', hint: 'platform_session_not_allowed' }))
      .toEqual({ ok: false, reason: 'platform_session_not_allowed' });
    expect(tillResultFromRpc(null, { code: '42501' })).toEqual({ ok: false, reason: 'not_authorized' });
    expect(tillResultFromRpc(null, {})).toEqual({ ok: false, reason: 'no_response' });
  });
  it('control: an object that is not the documented answer is never a success', () => {
    expect(tillResultFromRpc({ ok: true }, null)).toEqual({ ok: false, reason: 'unexpected' });
    expect(tillResultFromRpc([], null)).toEqual({ ok: false, reason: 'unexpected' });
  });
});
