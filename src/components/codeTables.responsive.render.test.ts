import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * The two code tables of /admin/codes at a phone's width (panel r2, 03.12.2026).
 *
 * Both were cut at the right edge at 1280 px and unusable at 375 px. Now each
 * sits in an `overflow-x-auto` frame (never `overflow-hidden`, which hid the
 * actions column on a phone), and below `sm` its secondary columns are hidden
 * and repeated in the first cell, so a row is one line with its actions in reach.
 *
 * What this pins, per table:
 *   - every header and the cell under it share one visibility rule, so a column
 *     can never be hidden in the header and drawn in the body, or the reverse;
 *   - below `sm` exactly the listed columns are drawn;
 *   - the first cell carries the hidden columns' content in a `sm:hidden` block;
 *   - no ancestor of the table clips it.
 */

const COMPANY = 'Beispiel Taxi GmbH';
const ACTIVATION_ROW = {
  id: 'a1', code_last4: '4711', company_id: 'c1', target_email: null, duration_type: '1_monat',
  custom_days: null, custom_expires_at: null, expires_at: '2026-10-02T10:00:00Z', used_at: null,
  used_company_id: null, revoked_at: null, status: 'expired', created_at: '2026-10-01T10:00:00Z',
  deleted_at: null, hidden_at: null, hidden_reason: null,
};
const REFERRAL_ROW = {
  id: 'r1', ref_code: 'PARTNER1', name: 'Beispiel Partner', description: null, is_active: true,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
};

const world = vi.hoisted(() => ({
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'activation_codes') return { data: [ACTIVATION_ROW], error: null };
    if (call.table === 'companies') return { data: [{ id: 'c1', name: COMPANY }], error: null };
    if (call.table === 'referrals') return { data: [REFERRAL_ROW], error: null };
    return { data: [], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('../contexts/LanguageContext', () => {
  const value = {
    language: 'de',
    t: (key: string) => key,
    tPlural: (k: { one: string }) => k.one,
  };
  return { useTranslation: () => value };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.stubGlobal('window', { confirm: () => true, addEventListener: () => {}, removeEventListener: () => {} });

const { default: Activation } = await import('./ActivationCodesManagement');
const { default: Referrals } = await import('./ReferralCodesManagement');

beforeEach(() => { /* the fake answers the same rows for every case */ });

async function render(element: ReturnType<typeof createElement>): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(element); });
  await settle();
  return tree;
}

const classOf = (node: ReactTestInstance): string => String(node.props.className ?? '');
const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

/** The smallest Tailwind screen at which a cell is drawn: 'base', 'sm', 'lg' or '2xl'. */
function visibleFrom(className: string): string {
  const classes = className.split(/\s+/);
  if (!classes.includes('hidden')) return 'base';
  const shown = classes.find(c => /^(sm|md|lg|xl|2xl):table-cell$/.test(c));
  if (!shown) throw new Error(`a cell hidden at every width: "${className}"`);
  return shown.split(':')[0];
}

function tableOf(tree: ReactTestRenderer) {
  const table = tree.root.find(node => node.type === 'table');
  const headers = table.findAll(node => node.type === 'th');
  const body = table.find(node => node.type === 'tbody');
  const firstRow = body.findAll(node => node.type === 'tr')[0];
  const cells = firstRow.findAll(node => node.type === 'td' && node.parent === firstRow);
  return { table, headers, cells };
}

function ancestorsOf(node: ReactTestInstance): ReactTestInstance[] {
  const out: ReactTestInstance[] = [];
  for (let at = node.parent; at; at = at.parent) out.push(at);
  return out;
}

function expectResponsive(tree: ReactTestRenderer, onPhone: number[], stackedText: string): void {
  const { table, headers, cells } = tableOf(tree);
  expect(cells).toHaveLength(headers.length);
  headers.forEach((header, i) => {
    expect(visibleFrom(classOf(cells[i])), `column ${i}`).toBe(visibleFrom(classOf(header)));
  });
  const phone = headers.map((h, i) => (visibleFrom(classOf(h)) === 'base' ? i : -1)).filter(i => i >= 0);
  expect(phone).toEqual(onPhone);

  const stacked = cells[0].findAll(node => typeof node.type === 'string' && classOf(node).split(/\s+/).includes('sm:hidden'));
  expect(stacked).toHaveLength(1);
  expect(textOf(stacked[0])).toContain(stackedText);

  const frames = ancestorsOf(table).map(classOf);
  expect(frames.some(c => c.split(/\s+/).includes('overflow-x-auto'))).toBe(true);
  expect(frames.some(c => /\boverflow-hidden\b/.test(c))).toBe(false);
}

describe('the code tables at a phone\'s width', () => {
  it('Aktivierungscodes: code and actions on the phone, company, status and expiry stacked under the code', async () => {
    const tree = await render(createElement(Activation, { companies: [] }));
    expectResponsive(tree, [0, 8], COMPANY);
    const { cells } = tableOf(tree);
    const stacked = cells[0].find(node => classOf(node).split(/\s+/).includes('sm:hidden'));
    expect(textOf(stacked)).toContain('activation.expiredShort');
    // The action buttons carry their names, since they are icons only.
    const actions = cells[8].findAll(node => node.type === 'button');
    expect(actions.length).toBeGreaterThan(0);
    for (const button of actions) expect(button.props['aria-label'], 'an action without a name').toBeTruthy();
  });

  it('Empfehlungscodes: code, status and actions on the phone, name, usages and date stacked under the code', async () => {
    const tree = await render(createElement(Referrals, { companies: [], companiesKnown: true }));
    expectResponsive(tree, [0, 3, 5], REFERRAL_ROW.name);
    const { cells } = tableOf(tree);
    for (const button of cells[5].findAll(node => node.type === 'button')) {
      expect(button.props['aria-label'], 'an action without a name').toBeTruthy();
    }
  });
});
