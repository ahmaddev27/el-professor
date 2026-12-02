import { describe, expect, it } from 'vitest';
import {
  awaitingApproval, overdueInvoices, subscriptionEndingSoon, withoutLiveSubscription,
  ENDING_WITHIN_DAYS, type QueueCompany,
} from './platformHome';

/** The home's queue selections (panel r1, 02.12.2026), each held to its rule. */

const NOW = new Date('2026-12-02T10:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString();

let serial = 0;
function company(overrides: Partial<QueueCompany>): QueueCompany {
  serial += 1;
  return {
    id: `c${serial}`,
    name: `Firma ${serial}`,
    status: 'active',
    approval_status: 'approved',
    created_at: '2026-10-01T00:00:00Z',
    subscription_status: 'active',
    subscription_expires_at: null,
    ...overrides,
  };
}

describe('awaitingApproval', () => {
  it('lists pending companies in service, the oldest request first', () => {
    const late = company({ approval_status: 'pending', created_at: '2026-11-30T00:00:00Z' });
    const early = company({ approval_status: 'pending', created_at: '2026-11-01T00:00:00Z' });
    const archived = company({ approval_status: 'pending', status: 'archived' });
    const approved = company({});
    const rejected = company({ approval_status: 'rejected' });
    expect(awaitingApproval([late, early, archived, approved, rejected]).map(c => c.id)).toEqual([early.id, late.id]);
  });
});

describe('subscriptionEndingSoon', () => {
  it('lists approved companies whose live subscription ends within the window, the soonest first', () => {
    const tomorrow = company({ subscription_expires_at: inDays(1) });
    const edge = company({ subscription_expires_at: inDays(ENDING_WITHIN_DAYS) });
    const beyond = company({ subscription_expires_at: inDays(ENDING_WITHIN_DAYS + 1) });
    const openEnded = company({ subscription_expires_at: null });
    const ended = company({ subscription_expires_at: inDays(-1) });
    const pending = company({ approval_status: 'pending', subscription_expires_at: inDays(3) });
    const deleted = company({ status: 'deleted', subscription_expires_at: inDays(3) });
    const inactive = company({ subscription_status: 'inactive', subscription_expires_at: inDays(3) });
    const result = subscriptionEndingSoon([edge, beyond, openEnded, ended, pending, deleted, inactive, tomorrow], NOW);
    expect(result.map(c => c.id)).toEqual([tomorrow.id, edge.id]);
  });

  it('takes the window as an argument', () => {
    const inTen = company({ subscription_expires_at: inDays(10) });
    expect(subscriptionEndingSoon([inTen], NOW, 7)).toEqual([]);
    expect(subscriptionEndingSoon([inTen], NOW, 14)).toEqual([inTen]);
  });
});

describe('withoutLiveSubscription', () => {
  it('lists approved companies in service whose subscription is not live, the latest end first', () => {
    const expired = company({ subscription_status: 'expired', subscription_expires_at: '2026-11-01T00:00:00Z' });
    const lapsed = company({ subscription_status: 'active', subscription_expires_at: inDays(-2) });
    const never = company({ subscription_status: 'inactive', subscription_expires_at: null });
    const live = company({ subscription_expires_at: inDays(5) });
    const openEnded = company({});
    const pending = company({ approval_status: 'pending', subscription_status: 'inactive' });
    const archived = company({ status: 'archived', subscription_status: 'expired' });
    const result = withoutLiveSubscription([never, expired, lapsed, live, openEnded, pending, archived], NOW);
    expect(result.map(c => c.id)).toEqual([lapsed.id, expired.id, never.id]);
  });

  it('agrees with the ending card: no company is in both', () => {
    const rows = [
      company({ subscription_expires_at: inDays(3) }),
      company({ subscription_expires_at: inDays(-3) }),
      company({ subscription_status: 'inactive' }),
    ];
    const ending = new Set(subscriptionEndingSoon(rows, NOW).map(c => c.id));
    for (const c of withoutLiveSubscription(rows, NOW)) expect(ending.has(c.id)).toBe(false);
  });
});

describe('overdueInvoices', () => {
  it('keeps open invoices past their due date, and nothing else', () => {
    const rows = [
      { id: 'a', status: 'open', due_date: '2026-11-15' },
      { id: 'b', status: 'open', due_date: '2026-12-20' },
      { id: 'c', status: 'paid', due_date: '2026-11-01' },
      { id: 'd', status: 'overdue', due_date: '2026-11-01' },
      { id: 'e', status: 'open', due_date: 'not a date' },
    ];
    expect(overdueInvoices(rows, NOW).map(i => i.id)).toEqual(['a']);
  });
});
