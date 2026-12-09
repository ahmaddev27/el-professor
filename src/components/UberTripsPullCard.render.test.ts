import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Language } from '../i18n';
import { createFakeSupabase, callsOf, type FakeCall } from '../test-utils/fakeSupabase';
import { settle, textOf } from '../test-utils/tree';

/**
 * The Uber trips pull on the Fahrtenbuch page: the last-run card (drawn only
 * with a live Reidey connection, a failed read says so), the "Uber-Abruf"
 * badge on a pulled import, and the `day_pulled` sentence. Real dictionaries.
 * Invented rows only.
 */

vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world: {
  language: Language; connections: unknown[]; runs: unknown[]; connFail: boolean; runsFail: boolean; calls: FakeCall[];
} = { language: 'de', connections: [], runs: [], connFail: false, runsFail: false, calls: [] };

const fake = createFakeSupabase((call) => {
  if (call.table === 'partner_connections') {
    return world.connFail ? { data: null, error: { message: 'x' } } : { data: world.connections, error: null };
  }
  if (call.table === 'uber_trip_pull_runs') {
    return world.runsFail ? { data: null, error: { message: 'x' } } : { data: world.runs, error: null };
  }
  return { data: [], error: null };
});
world.calls = fake.calls;

vi.mock('../lib/supabase', () => ({ supabase: fake.client }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/LanguageContext', async () => {
  const { translate, translatePlural } = await import('../i18n');
  return {
    useTranslation: () => ({
      language: world.language,
      setLanguage: () => {},
      t: (key: never, vars?: never) => translate(world.language, key, vars),
      tPlural: (keys: never, count: number, vars?: never) => translatePlural(world.language, keys, count, vars),
    }),
  };
});

const { UberTripsPullCard, summariseRuns } = await import('./UberTripsPullCard');
const { UberPullBadge } = await import('./UberPullBadge');
const { UBER_TRIPS_OUTCOME_KEYS, OPEN_RUN_STALE_MS } = await import('../lib/uberTripsOutcomeLabels');
const { translate } = await import('../i18n');

const run = (
  day: string, outcome: string | null, held: Array<{ reason?: string }> | null = null, occurrence = '2026-12-08',
  claimedAt: string | null = null,
) => ({
  day_key: day, occurrence_day: occurrence, outcome, claimed_at: claimedAt, held_back: held,
});

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

async function render(language: Language = 'de') {
  world.language = language;
  fake.calls.length = 0;
  let tree!: ReturnType<typeof create>;
  await act(async () => { tree = create(createElement(UberTripsPullCard)); });
  await settle();
  return tree;
}

afterEach(() => {
  Object.assign(world, { connections: [], runs: [], connFail: false, runsFail: false, language: 'de' });
});

describe('UberTripsPullCard', () => {
  it('is not drawn without a live connection, and never reads the runs then', async () => {
    world.runs = [run('2026-12-07', 'imported')];
    const tree = await render();
    expect(textOf(tree)).toBe('');
    expect(callsOf(fake.calls, 'uber_trip_pull_runs', 'select')).toHaveLength(0);
  });

  it('control: the same runs with a connection draw the card', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'imported')];
    const text = textOf(await render());
    expect(text).toContain('Uber-Abruf der Fahrten');
    expect(text).toContain('07.12.2026');
    expect(text).toContain('Geladen');
  });

  it('says the trips pull and the earnings pull share one pause, in every language', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'imported')];
    expect(textOf(await render('de'))).toContain('teilen sich eine Pause');
    expect(textOf(await render('en'))).toContain('share one pause');
    const ar = textOf(await render('ar'));
    expect(ar).toContain('(Uber-Abruf)');
    expect(ar).not.toContain('imp.pull.card.sharedPause');
  });

  it('control: the shared pause sentence is not drawn without a connection', async () => {
    world.runs = [run('2026-12-07', 'imported')];
    expect(textOf(await render('de'))).not.toContain('teilen sich eine Pause');
  });

  it('names the held-back days with their reason, and only the newest morning', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [
      run('2026-12-07', 'imported'),
      run('2026-12-06', 'day_uploaded', [{ reason: 'day_uploaded' }]),
      run('2026-12-05', 'partner_not_ready', [{ reason: 'partner_not_ready' }]),
      run('2026-12-04', 'partner_not_ready', [{ reason: 'partner_not_ready' }], '2026-12-07'),
    ];
    const text = textOf(await render());
    expect(text).toContain('06.12.2026');
    expect(text).toContain('Für diesen Tag liegt ein hochgeladenes Fahrtenbuch vor.');
    expect(text).toContain('05.12.2026');
    expect(text).toContain('Uber hat den Bericht für diesen Tag noch nicht erzeugt.');
    expect(text).not.toContain('04.12.2026');
  });

  it('an open run reads as running, never as an outcome', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', null)];
    expect(textOf(await render())).toContain('läuft');
  });

  it('an open run claimed minutes ago reads as running (control for the interrupted label)', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', null, null, '2026-12-08', minutesAgo(9))];
    const text = textOf(await render());
    expect(text).toContain('läuft');
    expect(text).not.toContain('abgebrochen');
  });

  it('an open run claimed over ten minutes ago reads as interrupted, in every language', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', null, null, '2026-12-08', minutesAgo(11))];
    const de = textOf(await render('de'));
    expect(de).toContain('abgebrochen');
    expect(de).not.toContain('läuft');
    expect(textOf(await render('en'))).toContain('interrupted');
    expect(textOf(await render('ar'))).toContain(translate('ar', 'imp.pull.card.interrupted'));
  });

  it('a settled run is never called interrupted, however old its claim', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'imported', null, '2026-12-08', minutesAgo(600))];
    expect(textOf(await render())).not.toContain('abgebrochen');
  });

  it('the stale limit is the database\'s ten minutes', () => {
    const sql = readFileSync('supabase/migrations/20261209100000_uber_trips_pull.sql', 'utf8');
    expect(sql).toMatch(/uber_trip_open_run_stale_after\(\)[\s\S]{0,200}interval '10 minutes'/);
    expect(OPEN_RUN_STALE_MS).toBe(10 * 60 * 1000);
  });

  it('a day held back for a simulated week says why', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'refused', [{ reason: 'simulated_week' }])];
    const text = textOf(await render());
    expect(text).toContain('simulierte Fahrten');
    expect(text).toContain('07.12.2026');
  });

  it('a run with trips to review counts them and says nothing was discarded', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'imported'), rows_needs_review: 3 }];
    const text = textOf(await render());
    expect(text).toContain('3');
    expect(text).toContain('Fahrten zur Prüfung');
    expect(text).toContain('nichts wurde verworfen');
  });

  it('one trip to review reads in the singular', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'imported'), rows_needs_review: 1 }];
    expect(textOf(await render())).toContain('Fahrt zur Prüfung');
  });

  it('a run with nothing to review draws no count (control)', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'imported'), rows_needs_review: 0 }];
    expect(textOf(await render())).not.toContain('zur Prüfung');
  });

  it('a day held for a status without a rule names the word, the count and says nothing was stored', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [
      { ...run('2026-12-07', 'unknown_status'), detail: '2|reserved' },
      { ...run('2026-12-06', 'imported') },
    ];
    const text = textOf(await render());
    expect(text).toContain('Status ohne Regel, Tag zurückgehalten');
    expect(text).toContain('Tage mit einem Status ohne Regel');
    expect(text).toContain('07.12.2026');
    expect(text).toContain('reserved');
    expect(text).toContain('Fahrten mit diesem Status');
    expect(text).toContain('Uber nennt diesen Status in seiner Dokumentation');
    expect(text).toContain('Nichts wurde gespeichert');
  });

  it('a word Uber does not document says so, and one trip reads in the singular', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'unknown_status'), detail: '1|brand_new_word' }];
    const text = textOf(await render());
    expect(text).toContain('brand_new_word');
    expect(text).toContain('Fahrt mit diesem Status');
    expect(text).toContain('steht nicht in Ubers Dokumentation');
    expect(text).not.toContain('Uber nennt diesen Status in seiner Dokumentation');
  });

  it('an unreadable detail still names the day and the outcome, no count and no word', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'unknown_status'), detail: 'x|' }];
    const text = textOf(await render());
    expect(text).toContain('07.12.2026');
    expect(text).toContain('Status ohne Regel, Tag zurückgehalten');
    expect(text).not.toContain('mit diesem Status');
  });

  it('control: only the newest morning lists its held days, and an imported day lists none', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [
      run('2026-12-07', 'imported'),
      { ...run('2026-12-05', 'unknown_status', null, '2026-12-07'), detail: '3|reserved' },
    ];
    expect(textOf(await render())).not.toContain('Tage mit einem Status ohne Regel');
  });

  it('the held-day sentences read in English and in Arabic with Latin digits', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [{ ...run('2026-12-07', 'unknown_status'), detail: '12|failed' }];
    expect(textOf(await render('en'))).toContain('Days with a status that has no rule');
    const ar = textOf(await render('ar'));
    expect(ar).toContain('أيام فيها حالة بلا قاعدة');
    expect(ar).toContain('12');
    expect(ar).not.toMatch(/[٠-٩]/);
  });

  it('reads the detail column with the runs (source)', () => {
    const src = readFileSync(new URL('./UberTripsPullCard.tsx', import.meta.url), 'utf8');
    expect(src).toContain(".select('day_key, occurrence_day, outcome, detail,");
  });

  it('no run yet says so', async () => {
    world.connections = [{ id: 'c1' }];
    expect(textOf(await render())).toContain('Es ist noch kein Abruf gelaufen.');
  });

  it('a failed run read shows the failure and no all-clear', async () => {
    world.connections = [{ id: 'c1' }];
    world.runsFail = true;
    const text = textOf(await render());
    expect(text).toContain('konnte nicht gelesen werden');
    expect(text).not.toContain('noch kein Abruf');
  });

  it('a failed connection read shows the failure too, not nothing', async () => {
    world.connFail = true;
    expect(textOf(await render())).toContain('konnte nicht gelesen werden');
  });

  it('reads the runs newest first and bounded', async () => {
    world.connections = [{ id: 'c1' }];
    await render();
    const call = callsOf(fake.calls, 'uber_trip_pull_runs', 'select')[0];
    expect(call.filters).toContain('eq:company_id');
    expect(call.filters.filter((f) => f.startsWith('order:'))).toHaveLength(2);
    expect(call.filters).toContain('limit:40');
  });

  it('every outcome has a word in every language, none is a raw key', async () => {
    for (const language of ['de', 'en', 'ar'] as const) {
      for (const key of Object.values(UBER_TRIPS_OUTCOME_KEYS)) {
        const word = translate(language, key);
        expect(word, `${language} ${key}`).not.toBe(key);
        expect(word).not.toMatch(/[٠-٩]/);
      }
    }
  });

  it('an unknown outcome prints raw rather than nothing', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'brand_new_code')];
    expect(textOf(await render())).toContain('brand_new_code');
  });

  it('renders in Arabic with Latin digits', async () => {
    world.connections = [{ id: 'c1' }];
    world.runs = [run('2026-12-07', 'imported')];
    const text = textOf(await render('ar'));
    expect(text).toContain('07.12.2026');
    expect(text).toContain('تم التحميل');
  });
});

describe('summariseRuns', () => {
  it('picks the first row as latest and holds none for an empty list', () => {
    expect(summariseRuns([]).latest).toBeNull();
    expect(summariseRuns([run('2026-12-07', 'imported')]).held).toEqual([]);
  });
});

describe('UberPullBadge', () => {
  it('says Uber-Abruf in each language', async () => {
    for (const [language, word] of [['de', 'Uber-Abruf'], ['en', 'Uber pull'], ['ar', 'Uber-Abruf']] as const) {
      world.language = language;
      let tree!: ReturnType<typeof create>;
      await act(async () => { tree = create(createElement(UberPullBadge)); });
      expect(textOf(tree)).toContain(word);
    }
  });
});

describe('wiring (source)', () => {
  const view = readFileSync(new URL('./FahrtenbuchTripsView.tsx', import.meta.url), 'utf8');
  const hook = readFileSync(new URL('../hooks/useFahrtenbuch.ts', import.meta.url), 'utf8');

  it('the badge shows only for a pulled import', () => {
    expect(view).toContain("imp.source === 'uber_pull' ? <UberPullBadge />");
    expect(view.replace("'uber_pull'", "'upload'")).not.toContain("=== 'uber_pull'");
  });

  it('the day_pulled hint maps to its sentence', () => {
    expect(hook).toMatch(/hint === 'day_pulled'\s*\?\s*t\('imp\.error\.dayPulled'\)/);
    expect(translate('de', 'imp.error.dayPulled')).toContain('per Uber-Abruf geladene Fahrten');
    expect(translate('en', 'imp.error.dayPulled')).toContain('Uber pull');
    expect(translate('ar', 'imp.error.dayPulled')).toContain('Uber-Abruf');
  });
});
