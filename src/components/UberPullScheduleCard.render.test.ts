import { createElement } from 'react';
import { readFileSync } from 'node:fs';
import { act, create } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { settle, textOf } from '../test-utils/tree';
import type { FakeCall } from '../test-utils/fakeSupabase';

/**
 * The Uber pull is the platform's job (owner, 30.11.2026): the card shows what
 * runs and what became of it, and has no control and no write.
 */

const world = vi.hoisted(() => ({
  scheduleEnabled: true,
  fake: null as null | ReturnType<typeof import('../test-utils/fakeSupabase').createFakeSupabase>,
  translation: {
    t: (key: string, vars?: Record<string, unknown>) => (vars ? `${key}(${JSON.stringify(vars)})` : key),
    tPlural: (keys: { one: string; other: string }, count: number) => (count === 1 ? keys.one : keys.other),
  },
}));

const world2 = vi.hoisted(() => ({ run: null as null | Record<string, unknown> }));

const RUN = {
  id: 'r1', day_key: '2026-11-29', occurrence_day: '2026-11-30', outcome: 'unchanged', detail: null,
  rows_written: 0, rows_deleted: 0, driver_count: 3, unmatched: [], skipped: [], placed_drivers: null,
  held_back: [
    { name: 'Max Muster', reason: 'manual_rows' },
    { name: 'Erika Beispiel', reason: 'week_imported' },
    { name: 'Nobody', reason: 'something_else' },
  ],
};

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase } = await import('../test-utils/fakeSupabase');
  world.fake = createFakeSupabase((call: FakeCall) => {
    if (call.table === 'uber_pull_schedules') return { data: { enabled: world.scheduleEnabled }, error: null };
    return { data: [world2.run ?? RUN], error: null };
  });
  return { supabase: world.fake.client };
});
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: UberPullScheduleCard } = await import('./UberPullScheduleCard');

async function mount() {
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(createElement(UberPullScheduleCard, {})); });
  await settle();
  return tree;
}

describe('UberPullScheduleCard', () => {
  it('has no switch, no time field and no save button', async () => {
    const tree = await mount();
    expect(tree.root.findAll(n => n.type === 'input' || n.type === 'form' || n.type === 'button')).toHaveLength(0);
  });

  it('only ever reads the schedule', async () => {
    await mount();
    const schedule = world.fake!.calls.filter(c => c.table === 'uber_pull_schedules');
    expect(schedule.length).toBeGreaterThan(0);
    expect(world.fake!.calls.every(c => c.op === 'select')).toBe(true);
    const source = readFileSync(new URL('./UberPullScheduleCard.tsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\.(upsert|insert|update|delete)\(/);
  });

  it('names the held-back drivers and drops a reason it does not know', async () => {
    const text = textOf(await mount());
    expect(text).toContain('settings.uberPull.outcome.unchanged');
    expect(text).toContain('Max Muster');
    expect(text).toContain('Erika Beispiel');
    expect(text).not.toContain('Nobody');
    expect(text).toContain('30.11.2026');
  });

  it('says so when the platform paused the pull, and not otherwise', async () => {
    world.scheduleEnabled = false;
    expect(textOf(await mount())).toContain('settings.uberPull.auto.paused');
    world.scheduleEnabled = true;
    expect(textOf(await mount())).not.toContain('settings.uberPull.auto.paused');
  });

  describe('earners the day was written without', () => {
    const GAP = { ...RUN, outcome: 'imported_with_gap', held_back: [] };

    it('names them with a short reason each and points to the Fahrer page', async () => {
      world2.run = { ...GAP, unlinked: [
        { name: 'Anna Alt', reason: 'name_ambiguous' },
        { name: 'Bora Neu', reason: 'a_reason_from_the_future' },
      ] };
      const text = textOf(await mount());
      world2.run = null;
      expect(text).toContain('Anna Alt (settings.uberPull.unlinkedReason.name_ambiguous)');
      expect(text).toContain('Bora Neu (settings.uberPull.unlinkedReason.not_linked)');
      expect(text).toContain('settings.uberPull.runs.unlinkedFix');
    });

    it('lists an earner booked without a driver apart from the gap, and a held one only as held', async () => {
      world2.run = {
        ...GAP,
        unmatched: [
          { name: 'Erika Beispiel', trips: 7, booked: true },
          { name: 'Otto Normal', trips: 2, booked: true },
          { name: 'Lena Lücke', trips: 4 },
        ],
        held_back: [{ name: 'Otto Normal', reason: 'driver_rows_unreported' }],
      };
      const text = textOf(await mount());
      world2.run = null;
      expect(text).toContain('settings.uberPull.runs.bookedWithoutDriver({"names":"Erika Beispiel (7)"})');
      expect(text).toContain('settings.uberPull.runs.gapNames({"names":"Lena Lücke (4)"})');
      expect(text).toContain('settings.uberPull.runs.heldDriverRows({"name":"Otto Normal"})');
    });

    it('a day whose earners were all booked shows the booked line and no gap names', async () => {
      world2.run = {
        ...RUN, outcome: 'imported', held_back: [],
        unmatched: [{ name: 'Erika Beispiel', trips: null, booked: true }],
      };
      const text = textOf(await mount());
      world2.run = null;
      expect(text).toContain('settings.uberPull.runs.bookedWithoutDriver({"names":"Erika Beispiel"})');
      expect(text).not.toContain('settings.uberPull.runs.gapNames');
    });

    it('renders without the list when the value is malformed', async () => {
      for (const bad of ['oops', { name: 'x' }, [null, { name: 3 }, { reason: 'rejected' }]]) {
        world2.run = { ...GAP, unlinked: bad };
        const text = textOf(await mount());
        expect(text).toContain('settings.uberPull.outcome.imported_with_gap');
        expect(text).not.toContain('settings.uberPull.runs.unlinkedNames');
      }
      world2.run = null;
    });
  });
});
