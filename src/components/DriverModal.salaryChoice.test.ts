import { createElement, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import type { Driver } from '../types/receipt';

/**
 * The bank salary is one choice between two alternatives (range or full), and the
 * hourly rate is independent of it. What is saved is what was saved before.
 */

const world = vi.hoisted(() => ({
  translation: {
    t: (key: string) => key,
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  return { supabase: createFakeSupabase(() => ({ data: [], error: null })).client };
});
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('./ui', async importOriginal => {
  const original = await importOriginal<typeof import('./ui')>();
  const pass = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    ...original,
    Sheet: pass, SheetBody: pass, SheetContent: pass, SheetDescription: pass,
    SheetFooter: pass, SheetHeader: pass, SheetTitle: pass,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: DriverModal } = await import('./DriverModal');

const driver = (full: boolean) => ({
  id: 'd1', name: 'Test Driver', salary_ratio: 0.5, personalnummer: '00001',
  planning_min_salary: 600, planning_max_salary: 700, planning_hourly_rate: 13.5,
  planning_full_salary: full,
}) as unknown as Driver;

async function open(full: boolean, onSave = vi.fn()): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(DriverModal, { isOpen: true, onClose: vi.fn(), onSave, driver: driver(full), title: 'T' }));
  });
  await settle();
  const toggle = tree.root.findByProps({ 'aria-controls': 'driver-planning-fields' });
  await act(async () => { toggle.props.onClick(); });
  return tree;
}

const input = (tree: ReactTestRenderer, placeholder: string) =>
  tree.root.find(n => n.type === 'input' && n.props.placeholder === placeholder);
const rate = (tree: ReactTestRenderer) => input(tree, 'fleet.hourlyRatePlaceholder');
const min = (tree: ReactTestRenderer) => input(tree, 'fleet.minSalaryPlaceholder');
const max = (tree: ReactTestRenderer) => input(tree, 'fleet.maxSalaryPlaceholder');
const radios = (tree: ReactTestRenderer) =>
  tree.root.findAll(n => n.type === 'input' && n.props.type === 'radio');

async function choose(tree: ReactTestRenderer, mode: 'range' | 'full') {
  const radio = radios(tree)[mode === 'range' ? 0 : 1];
  await act(async () => { radio.props.onChange({ target: { checked: true } }); });
}

async function save(tree: ReactTestRenderer) {
  const form = tree.root.findByType('form');
  await act(async () => { form.props.onSubmit({ preventDefault: vi.fn() }); });
}

const expected = (full: boolean) => ({
  employment_type: 'employee', driver_usage_type: 'regular', planning_target_salary: '',
  planning_min_salary: '600', planning_max_salary: '700', planning_hourly_rate: '13.5',
  planning_priority: '100', planning_full_salary: full, planning_enabled: true,
  can_cover_other_drivers: true, work_window_start: '', work_window_end: '',
  allowed_weekdays: [1, 2, 3, 4, 5], allow_outside_shift_exceptions: false, is_full_day_available: false,
});

describe('DriverModal bank salary choice', () => {
  it.each([false, true])('saves the same planning payload (full = %s)', async full => {
    const onSave = vi.fn();
    const tree = await open(full, onSave);
    await save(tree);
    expect(onSave.mock.calls[0][4]).toEqual(expected(full));
    // Negative control: the comparison can tell the two modes apart.
    expect(onSave.mock.calls[0][4]).not.toEqual(expected(!full));
  });

  it('offers two alternatives bound to planning_full_salary, ahead of the hourly rate', async () => {
    const tree = await open(true);
    expect(radios(tree).map(r => r.props.checked)).toEqual([false, true]);
    const inputs = tree.root.findAll(n => n.type === 'input');
    expect(inputs.indexOf(radios(tree)[1])).toBeLessThan(inputs.indexOf(rate(tree)));
    expect(inputs.indexOf(max(tree))).toBeLessThan(inputs.indexOf(rate(tree)));
  });

  it('keeps the hourly rate enabled in both modes and disables Min/Max only for the full salary', async () => {
    const tree = await open(false);
    expect([min(tree).props.disabled, max(tree).props.disabled, Boolean(rate(tree).props.disabled)])
      .toEqual([false, false, false]);
    await choose(tree, 'full');
    expect([min(tree).props.disabled, max(tree).props.disabled, Boolean(rate(tree).props.disabled)])
      .toEqual([true, true, false]);
  });

  it('keeps a typed hourly rate across switches and saves it', async () => {
    const onSave = vi.fn();
    const tree = await open(false, onSave);
    await act(async () => { rate(tree).props.onChange({ target: { value: '15.25' } }); });
    await choose(tree, 'full');
    expect(rate(tree).props.value).toBe('15.25');
    await choose(tree, 'range');
    expect(rate(tree).props.value).toBe('15.25');
    await save(tree);
    expect(onSave.mock.calls[0][4]).toEqual({ ...expected(false), planning_hourly_rate: '15.25' });
  });
});
