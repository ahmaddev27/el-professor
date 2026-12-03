import { describe, expect, it } from 'vitest';
import {
  awaitingApproval, overdueInvoices, subscriptionEndingSoon, withoutLiveSubscription,
  historyAwaitingApproval, notConnected, pageHoldsEverySelected, pullRowHasProblem, uberPullWithGaps, unlinkedDrivers,
  ENDING_WITHIN_DAYS, type QueueCompany, type QueuePullRow,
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

/*
  The operations cards (panel phase 2, 03.12.2026). Rows come from the
  operations read models, so names here are invented and every count is a
  plain number.
*/

function pullRow(name: string, over: Partial<QueuePullRow>): QueuePullRow {
  return {
    company_id: `id-${name}`, company_name: name, paused: false,
    days_failed: 0, days_with_gap: 0, unlinked_count: 0, pending_links: 0,
    ...over,
  };
}

describe('uberPullWithGaps', () => {
  it('lists companies with a failed or gapped day, the most days first, and nothing else', () => {
    const rows = [
      pullRow('Ruhig', {}),
      pullRow('Eine Lücke', { days_with_gap: 1 }),
      pullRow('Drei', { days_failed: 2, days_with_gap: 1 }),
      pullRow('Nur pausiert', { paused: true }),
      pullRow('Nur unverknüpft', { unlinked_count: 4 }),
    ];
    expect(uberPullWithGaps(rows).map(row => row.company_name)).toEqual(['Drei', 'Eine Lücke']);
  });

  it('reads an unknown count as nothing to show, never as a problem', () => {
    expect(uberPullWithGaps([pullRow('Unbekannt', { days_failed: null, days_with_gap: null })])).toEqual([]);
  });

  it('breaks a tie by name', () => {
    const rows = [pullRow('Beta', { days_failed: 1 }), pullRow('Alpha', { days_with_gap: 1 })];
    expect(uberPullWithGaps(rows).map(row => row.company_name)).toEqual(['Alpha', 'Beta']);
  });
});

describe('unlinkedDrivers', () => {
  it('lists unplaced earners and pending proposals together, the most first', () => {
    const rows = [
      pullRow('Ruhig', {}),
      pullRow('Vorschlag', { pending_links: 1 }),
      pullRow('Beides', { unlinked_count: 2, pending_links: 1 }),
      pullRow('Nur Lücke', { days_with_gap: 3 }),
    ];
    expect(unlinkedDrivers(rows).map(row => row.company_name)).toEqual(['Beides', 'Vorschlag']);
  });
});

describe('historyAwaitingApproval', () => {
  it('lists only plans waiting for the company\'s yes, the oldest first', () => {
    const rows = [
      { company_id: 'a', company_name: 'Später', state: 'wait_approval', since: '2026-12-02T06:00:00Z' },
      { company_id: 'b', company_name: 'Misst', state: 'measure', since: '2026-11-01T06:00:00Z' },
      { company_id: 'c', company_name: 'Früher', state: 'wait_approval', since: '2026-12-01T06:00:00Z' },
      { company_id: 'd', company_name: 'Wendet an', state: 'apply', since: '2026-11-20T06:00:00Z' },
    ];
    expect(historyAwaitingApproval(rows).map(row => row.company_name)).toEqual(['Früher', 'Später']);
  });
});

describe('notConnected', () => {
  it('lists the companies with no live credential, by name', () => {
    const rows = [
      { company_id: 'a', company_name: 'Zeta', connected: false },
      { company_id: 'b', company_name: 'Verbunden', connected: true },
      { company_id: 'c', company_name: 'Alpha', connected: false },
    ];
    expect(notConnected(rows).map(row => row.company_name)).toEqual(['Alpha', 'Zeta']);
  });
});

describe('pullRowHasProblem', () => {
  it('is the statement\'s sort key: paused, failed, gap, unlinked or pending', () => {
    expect(pullRowHasProblem(pullRow('x', {}))).toBe(false);
    for (const over of [{ paused: true }, { days_failed: 1 }, { days_with_gap: 1 }, { unlinked_count: 1 }, { pending_links: 1 }]) {
      expect(pullRowHasProblem(pullRow('x', over)), JSON.stringify(over)).toBe(true);
    }
  });
});

describe('pageHoldsEverySelected', () => {
  const problem = (row: { bad: boolean }) => row.bad;

  it('is complete when the page holds the whole list', () => {
    expect(pageHoldsEverySelected([{ bad: true }, { bad: true }], 2, problem)).toBe(true);
  });

  it('is complete when the page already reached the rows the database sorts after the problems', () => {
    expect(pageHoldsEverySelected([{ bad: true }, { bad: false }], 250, problem)).toBe(true);
  });

  it('is a floor when every row of a short page is a problem and more rows exist', () => {
    expect(pageHoldsEverySelected([{ bad: true }, { bad: true }], 250, problem)).toBe(false);
  });

  it('is a floor for an empty page of a list that is not empty', () => {
    expect(pageHoldsEverySelected([], 3, problem)).toBe(false);
  });

  it('is complete for an empty list', () => {
    expect(pageHoldsEverySelected([], 0, problem)).toBe(true);
  });
});
