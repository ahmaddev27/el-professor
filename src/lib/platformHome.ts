import { subscriptionIsActive } from '../utils/planState';

/*
  The panel's home (panel r1, 02.12.2026) is a queue of what needs someone
  today, and every card on it is one of these selections over a list the panel
  already reads. They are pure so a test can hold each one to its rule without
  rendering the page, and so the rule is written once.

  None of them reads anything: the company rows are `companies` as
  usePlatformCompanies reads it (readable by `companies.read`, decision D14),
  the invoice rows are one page of platform_invoices_list. A selection over a
  list that was not read is not an empty selection, which is why the page asks
  `companiesKnown` before it draws any of the company cards.
*/

/** The columns of a company row the queue reads. */
export interface QueueCompany {
  id: string;
  name: string;
  status: string;
  approval_status: string | null;
  created_at: string;
  subscription_status: string | null;
  subscription_expires_at: string | null;
}

/** How far ahead the "ending soon" card looks. */
export const ENDING_WITHIN_DAYS = 30;

/** How many rows a card shows before it links to the page that holds the rest. */
export const QUEUE_PREVIEW_ROWS = 3;

const DAY_MS = 24 * 60 * 60 * 1000;

/** An archived or deleted company is out of service; nothing about it needs anyone today. */
function inService(company: QueueCompany): boolean {
  return company.status !== 'archived' && company.status !== 'deleted';
}

/** Companies waiting for a platform decision, the oldest request first. */
export function awaitingApproval<T extends QueueCompany>(companies: readonly T[]): T[] {
  return companies
    .filter(c => c.approval_status === 'pending' && inService(c))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * Approved companies whose live subscription ends within `days`, the soonest
 * first. An open-ended subscription (no expiry) never ends and is never listed;
 * one already past its end is not "ending", it is in the next card.
 */
export function subscriptionEndingSoon<T extends QueueCompany>(
  companies: readonly T[],
  now: Date = new Date(),
  days: number = ENDING_WITHIN_DAYS,
): T[] {
  const horizon = now.getTime() + days * DAY_MS;
  return companies
    .filter(c => inService(c) && c.approval_status === 'approved')
    .filter(c => subscriptionIsActive(c.subscription_status, c.subscription_expires_at, now))
    .filter(c => {
      if (!c.subscription_expires_at) return false;
      const end = new Date(c.subscription_expires_at).getTime();
      return !Number.isNaN(end) && end <= horizon;
    })
    .sort((a, b) => (a.subscription_expires_at ?? '').localeCompare(b.subscription_expires_at ?? ''));
}

/**
 * Approved companies in service with no live subscription, judged by the
 * browser's one copy of the server's rule (`subscriptionIsActive`): such a
 * company reads and writes nothing (get_active_company_id), so it is a customer
 * who cannot work. A company still waiting for approval, or rejected, is not
 * here; the first is in the approvals card and the second is not a customer.
 * The one whose subscription ended most recently comes first.
 */
export function withoutLiveSubscription<T extends QueueCompany>(
  companies: readonly T[],
  now: Date = new Date(),
): T[] {
  return companies
    .filter(c => inService(c) && c.approval_status === 'approved')
    .filter(c => !subscriptionIsActive(c.subscription_status, c.subscription_expires_at, now))
    .sort((a, b) => (b.subscription_expires_at ?? '').localeCompare(a.subscription_expires_at ?? ''));
}

/** The columns of an invoice row the queue reads. */
export interface QueueInvoice {
  id: string;
  status: string;
  due_date: string;
}

/**
 * The open invoices on a page whose due date has passed. The rule is the
 * billing page's and the summary's `overdue_count`: status `open` past its due
 * date. The count on the card is the summary's, platform-wide; these are only
 * the first rows of the page the card was given.
 */
export function overdueInvoices<T extends QueueInvoice>(items: readonly T[], now: Date = new Date()): T[] {
  return items.filter(i => {
    if (i.status !== 'open') return false;
    const due = new Date(i.due_date).getTime();
    return !Number.isNaN(due) && due < now.getTime();
  });
}
