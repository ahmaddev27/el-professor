import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Language } from '../i18n';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { flatText, press, settle, textOf } from '../test-utils/tree';

/**
 * The Fahrtenbuch trips table, rendered in all three languages, for the defect
 * the owner found on 01.12.2026: in Arabic every trip of an applied month plan
 * showed its stored code, `planned_reassignment`, in the status badge. Applying a
 * plan writes that sixth value on every trip of the run that is not cancelled;
 * the CHECK has allowed it since June, the label map named five, and
 * `statusLabel()` falls back to the raw value for a code it does not know. The
 * same map drives the status filter, so those trips could not be selected there
 * either.
 *
 * The dictionaries are the real ones (`translate()`), so a key missing from one
 * language would render German here, and one missing from all would render the
 * key. `src/i18n/storedCodeLabels.test.ts` is the wider rule: every map over a
 * stored code covers its column's CHECK.
 */

vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const world: { language: Language; trips: FahrtenbuchTrip[] } = { language: 'de', trips: [] };

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('../hooks/useFahrtenbuch', () => ({
  useFahrtenbuch: () => ({
    imports: [],
    trips: world.trips,
    protectedTrips: new Map(),
    loadingImports: false,
    loadingTrips: false,
    fetchImports: () => Promise.resolve(),
    fetchTrips: () => Promise.resolve(),
    deleteImport: () => Promise.resolve(),
  }),
}));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: true, isSuperAdmin: false }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('../contexts/ExportPickerContext', () => ({ useColumnPickerExport: () => ({ table: vi.fn(), sheets: vi.fn() }) }));
vi.mock('../hooks/useExportChrome', () => ({ useExportChrome: () => ({}) }));
vi.mock('../utils/fahrtenbuchExport', () => ({ exportFahrtenbuch: vi.fn() }));
// The import dialog is closed throughout and pulls in the whole importer.
vi.mock('./FahrtenbuchImportModal', () => ({ default: () => null }));
// Radix's tooltip trigger reads `document`, which the node environment lacks;
// the lock icon's tooltip is not what this file is about.
vi.mock('./ui', async importOriginal => ({
  ...(await importOriginal<typeof import('./ui')>()),
  Tooltip: ({ children }: { children: unknown }) => children,
}));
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

const { default: FahrtenbuchTripsView } = await import('./FahrtenbuchTripsView');
const { Badge } = await import('./ui');

/** The words the owner's Arabic screen should have shown, from the dictionaries themselves. */
const EXPECTED: Record<Language, string> = {
  de: 'Zugewiesen (Monatsplanung)',
  en: 'Assigned (Monatsplanung)',
  ar: 'مُسندة بالتخطيط الشهري (Monatsplanung)',
};

const reassignedTrip = (): FahrtenbuchTrip => ({
  id: 'trip-1',
  company_id: 'company-1',
  import_id: 'import-1',
  trip_date: '2026-11-03',
  start_time: '08:10:00',
  end_time: '08:40:00',
  duration_minutes: 30,
  original_driver_id: 'driver-a',
  original_driver_name: 'Fahrer A',
  assigned_driver_id: 'driver-b',
  assigned_driver_name: 'Fahrer B',
  car_id: 'car-1',
  car_identifier: 'X-AB 123',
  route_start: 'Start',
  route_end: 'Ziel',
  description: null,
  price_amount: 18.5,
  cash_amount: 0,
  online_amount: 18.5,
  tip_amount: 0,
  action_amount: 0,
  raw_data_json: {},
  plausibility_status: 'planned_reassignment',
  is_canceled: false,
  source_status: 'completed',
  assignment_reason: null,
  assignment_note: null,
  confirmed_by: null,
  confirmed_at: null,
  source_row_index: 1,
  created_at: '2026-11-04T06:00:00Z',
  updated_at: '2026-11-04T06:00:00Z',
  is_simulated: false,
} as FahrtenbuchTrip);

async function render(language: Language, trips: FahrtenbuchTrip[] = [reassignedTrip()]): Promise<ReactTestRenderer> {
  world.language = language;
  world.trips = trips;
  let tree: ReactTestRenderer | undefined;
  await act(async () => {
    tree = create(createElement(FahrtenbuchTripsView, { drivers: [], cars: [] }));
  });
  await settle();
  return tree!;
}

let mounted: ReactTestRenderer | undefined;
afterEach(() => { mounted?.unmount(); mounted = undefined; });

describe.each(['de', 'en', 'ar'] as const)('a trip of an applied month plan, in %s', language => {
  it('the badge says so in words, never in the stored code', async () => {
    mounted = await render(language);
    const badges = mounted.root.findAllByType(Badge).map(badge => ({ text: flatText(badge), tone: badge.props.tone }));
    // The table and the phone card each draw one.
    expect(badges).toEqual([
      { text: EXPECTED[language], tone: 'neutral' },
      { text: EXPECTED[language], tone: 'neutral' },
    ]);
    expect(textOf(mounted)).not.toContain('planned_reassignment');
  });

  it('the status filter offers it, under the same word', async () => {
    mounted = await render(language);
    const filterToggle = mounted.root.findAll(node => node.type === 'button' && node.props['aria-pressed'] === false);
    expect(filterToggle).toHaveLength(1);
    await press(filterToggle[0]);
    const options = mounted.root.findAll(node => node.type === 'option' && node.props.value === 'planned_reassignment');
    expect(options.map(option => flatText(option))).toEqual([EXPECTED[language]]);
  });
});

describe('a cancelled trip the Uber pull stored says who cancelled it', () => {
  const cancelled = (word: unknown): FahrtenbuchTrip => ({
    ...reassignedTrip(), plausibility_status: 'canceled', is_canceled: true, raw_data_json: { uber_trip_status: word },
  });
  const badgeTexts = (tree: ReactTestRenderer) => tree.root.findAllByType(Badge).map(b => flatText(b));

  it('rider and driver, in German', async () => {
    mounted = await render('de', [cancelled('rider_cancelled')]);
    expect(badgeTexts(mounted)).toEqual(['Storniert (Fahrgast)', 'Storniert (Fahrgast)']);
    mounted.unmount();
    mounted = await render('de', [cancelled('driver_cancelled')]);
    expect(badgeTexts(mounted)).toEqual(['Storniert (Fahrer)', 'Storniert (Fahrer)']);
  });

  it('in English and Arabic, never the stored word', async () => {
    mounted = await render('en', [cancelled('rider_cancelled')]);
    expect(badgeTexts(mounted)[0]).toBe('Cancelled (rider)');
    mounted.unmount();
    mounted = await render('ar', [cancelled('driver_cancelled')]);
    expect(badgeTexts(mounted)[0]).toBe('ملغاة (السائق)');
    expect(textOf(mounted)).not.toContain('driver_cancelled');
  });

  it('control: an upload cancellation keeps the plain word', async () => {
    mounted = await render('de', [cancelled(undefined)]);
    expect(badgeTexts(mounted)).toEqual(['Storniert', 'Storniert']);
  });
});
