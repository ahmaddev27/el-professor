import { createElement, type ComponentType, type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { settle } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * The owner's report of 14.12.2026: saving a car with a SECOND driver toasted
 * "a vehicle with this plate exists". The real error was 23505 on
 * car_driver_assignments' unique_car_role (the browser never named a role), and
 * the catch mapped every 'duplicate key' to the plate message. The drivers now
 * go through one RPC, and only a failure of the `cars` write may name a plate.
 */

const world = vi.hoisted(() => ({
  rpcAnswer: { data: { success: true } as unknown, error: null as null | { message: string } },
  carInsertError: null as null | { message: string },
  showToast: vi.fn(),
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'rpc:set_car_driver_assignments') return world.rpcAnswer;
    if (call.table === 'cars' && call.op === 'insert') {
      return world.carInsertError ? { data: null, error: world.carInsertError } : { data: { id: 'new-car' }, error: null };
    }
    if (call.op === 'update') return { data: [{ id: 'c1' }], error: null };
    return { data: [{ id: 'd1', name: 'Fahrer A' }, { id: 'd2', name: 'Fahrer B' }], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: world.showToast }) }));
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

const { default: CarModal } = await import('./CarModal');
const { assignmentFailureKey } = await import('../lib/carDriverAssignmentsClient');

const TWO = [{ id: 'd1', name: 'Fahrer A' }, { id: 'd2', name: 'Fahrer B' }];
const CAR = { id: 'c1', kennzeichen: 'XX-TE-1', tuev_gueltig_bis: '2027-05-01', letzte_hu: null, drivers: TWO };
const onSuccess = vi.fn();

async function fillPlate(tree: ReactTestRenderer): Promise<void> {
  const plate = tree.root.findAll(n => n.type === 'input' && n.props.type !== 'checkbox' && n.props.value === '')[0];
  await act(async () => { plate.props.onChange({ target: { value: 'XX-NE-1' } }); });
}

async function submit(
  props: Record<string, unknown>,
  before?: (tree: ReactTestRenderer) => Promise<void>,
): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(createElement(CarModal as unknown as ComponentType<Record<string, unknown>>, { onClose: vi.fn(), onSuccess, ...props }));
  });
  await settle();
  if (before) await before(tree);
  const form = tree.root.findAll(n => n.type === 'form')[0];
  await act(async () => { await form.props.onSubmit({ preventDefault() {} }); });
  await settle();
  return tree;
}

const toasts = () => world.showToast.mock.calls.map(c => `${c[0]}:${c[1]}`);
const directAssignmentWrites = () =>
  world.fake!.calls.filter(c => c.table === 'car_driver_assignments' && c.op !== 'select');
const rpcCalls = () => world.fake!.calls.filter(c => c.table === 'rpc:set_car_driver_assignments');

beforeEach(() => {
  world.rpcAnswer = { data: { success: true }, error: null };
  world.carInsertError = null;
  world.showToast.mockReset();
  onSuccess.mockReset();
  world.fake!.calls.length = 0;
});

describe('CarModal: a car with two drivers', () => {
  it('replaces the drivers through one RPC and writes car_driver_assignments directly never', async () => {
    await submit({ car: CAR });
    expect(rpcCalls()).toHaveLength(1);
    expect(rpcCalls()[0].payload).toEqual({ p_car_id: 'c1', p_driver_ids: ['d1', 'd2'] });
    expect(directAssignmentWrites()).toHaveLength(0);
    expect(toasts()).toEqual(['success:fleet.carUpdated']);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('names a refused assignment as a driver problem, never as a plate collision, and stays open', async () => {
    world.rpcAnswer = { data: { success: false, reason: 'assignment_conflict' }, error: null };
    await submit({ car: CAR });
    expect(toasts()).toEqual(['error:fleet.driverAssignmentFailed']);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('does not read a duplicate-key transport error from the RPC as a plate collision', async () => {
    world.rpcAnswer = {
      data: null,
      error: { message: 'duplicate key value violates unique constraint "unique_car_role"' },
    };
    await submit({ car: CAR });
    expect(toasts()).toEqual(['error:fleet.driverAssignmentFailed']);
    expect(toasts().join()).not.toContain('kennzeichenExists');
  });

  it('keeps the plate message for a collision of the cars write itself', async () => {
    world.carInsertError = { message: 'duplicate key value violates unique constraint "cars_kennzeichen_key"' };
    await submit({ car: null }, fillPlate);
    expect(toasts()).toEqual(['error:fleet.kennzeichenExists']);
    expect(rpcCalls()).toHaveLength(0);
  });

  it('assigns both drivers of a new car through the RPC; a refusal closes the sheet, since the car exists', async () => {
    world.rpcAnswer = { data: { success: false, reason: 'assignment_conflict' }, error: null };
    await submit({ car: null }, async tree => {
      await fillPlate(tree);
      for (const box of tree.root.findAll(n => n.type === 'input' && n.props.type === 'checkbox')) {
        await act(async () => { box.props.onChange(); });
      }
    });
    expect(rpcCalls()[0].payload).toEqual({ p_car_id: 'new-car', p_driver_ids: ['d1', 'd2'] });
    expect(toasts()).toEqual(['error:fleet.driverAssignmentFailed']);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe('assignmentFailureKey', () => {
  it('maps the RPC reasons to messages', () => {
    expect(assignmentFailureKey('too_many_drivers')).toBe('fleet.maxTwoDrivers');
    expect(assignmentFailureKey('not_authorized')).toBe('common.writeRefused');
    expect(assignmentFailureKey('assignment_conflict')).toBe('fleet.driverAssignmentFailed');
    expect(assignmentFailureKey('request_failed')).toBe('fleet.driverAssignmentFailed');
  });
});
