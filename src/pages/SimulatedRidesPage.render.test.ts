import { createMemoryMatrixStore } from '../lib/matrixStore';
import { createElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeSupabase } from '../test-utils/fakeSupabase';
import { MemoryRouter } from 'react-router-dom';
import { Card } from '../components/ui';
import { syntheticPool } from '../test-utils/syntheticPool';
import { nextRoutingPoints, routingPointsAfterRefusal, ROUTING_START_POINTS } from '../lib/simulationRouting';

// A month over a 1500-point routed matrix is real work; the default 5 s is for a unit.
vi.setConfig({ testTimeout: 120_000 });

/**
 * The calendar mode of "Fahrten simulieren", rendered (external audit round 4).
 *
 * Everything the screen reaches is a fake: the database (notes, cars, drivers,
 * workshop checks), the address pool, the geocoder and the router. The pipeline
 * between them is the real one, so what is asserted is what the operator sees:
 * 28 days for February 2026, the rate before generating, a month with a broken
 * rule offering no download, and an estimate that exists only after the box is
 * ticked. Round 8: every shift starts at the company's base, the saved point
 * or the company address found at house level, and with neither nothing is
 * generated; the pool's centre is never the base.
 */

const world = vi.hoisted(() => ({
  noteError: false,
  incomeRows: [] as unknown[],
  /** Round 8 S6: the month's real (imported) trips, and whether reading them fails. */
  realTrips: [] as unknown[],
  tripsError: false,
  /** 09.12.2026: rides typed on notes, as the read returns them, and whether reading them fails. */
  noteRideRows: [] as unknown[],
  noteRidesError: false,
  /** The typed rides each run handed the generator. */
  noteRidesGiven: [] as unknown[],
  /** 01.12.2026: the real completed trips the fare tariff is measured from, and whether reading them fails. */
  tariffTrips: [] as unknown[],
  tariffError: false,
  /** The tariff record each run handed the generator. */
  fareTariffs: [] as unknown[],
  routerDown: false,
  matrixStore: null as unknown as import('../lib/matrixStore').MatrixStore,
  injectViolation: false,
  generateCalls: 0,
  /** 16.12.2026: the routed set each round asked for, and a refusal to answer the first generation with. */
  routingWants: [] as (number | undefined)[],
  refuseFirstWith: null as { labels: number; plannedShare: number } | null,
  /** What the screen handed the generator as its base. */
  bases: [] as { base: { lat: number; lon: number }; source: unknown; label: unknown }[],
  savedBase: true,
  address: { city: 'Demostadt' } as Record<string, string>,
  /** How the geocoder answers the company address: one house, only a street, or no answer. */
  addressAnswer: 'located' as 'located' | 'too_coarse' | 'down',
  addressQueries: [] as string[],
  delivered: [] as unknown[],
  /** 08.12.2026: the ZIP button's seams. */
  zipServiceFails: false,
  zipDownloads: [] as string[],
  zipFailures: [] as string[],
  built: [] as unknown[],
  /** 09.12.2026: the live connection's stored Uber organisation uuid, and whether reading it fails. */
  orgUuid: null as string | null,
  connectionError: false,
  /** The naming each Fahrtenbuch report build was handed. */
  namings: [] as unknown[],
  /** Round 8 S8: the company's stored simulation settings row, none, or a failed read. */
  simulationRow: null as Record<string, unknown> | null,
  simulationError: false,
  isAdmin: true,
  /** What the screen handed the generator as the share setting and the return to base. */
  generatorSettings: [] as { shareSetting: unknown; returnToBase: unknown }[],
  /** The seed each run handed the generator (01.12.2026: drawn per click, never typed). */
  runSeeds: [] as number[],
  language: 'de' as 'de' | 'en' | 'ar',
  /** Calls of the shared import hook: this screen never imports (01.12.2026). */
  imports: 0,
}));

const POOL = syntheticPool(2500, { zip: '40210', city: 'Demostadt', center: { lat: 51.12, lon: 7.05 } });
const CENTER = { lat: 51.12, lon: 7.05 };
// Deliberately not the pool's centre, so a fallback to it cannot pass for the base.
const SAVED_BASE = { lat: 51.1036, lon: 7.0287 };
const ADDRESS_POINT = { lat: 51.1418, lon: 7.0811 };
const FULL_ADDRESS = { street: 'Musterweg', house_number: '7', postal_code: '40210', city: 'Demostadt' };

const fake = createFakeSupabase(call => {
  if (call.table === 'driver_notes' && world.noteError) return { data: null, error: { message: 'boom' } };
  // The tariff's read is the one that asks for completed trips; the month's real trips are read without that filter.
  if (call.table === 'fahrtenbuch_trips' && call.filters.includes('eq:trip_status')) {
    return world.tariffError ? { data: null, error: { message: 'boom' } } : { data: world.tariffTrips, error: null };
  }
  if (call.table === 'fahrtenbuch_trips' && world.tripsError) return { data: null, error: { message: 'boom' } };
  if (call.table === 'partner_connections' && world.connectionError) return { data: null, error: { message: 'boom' } };
  if (call.table === 'driver_note_rides') return world.noteRidesError ? { data: null, error: { message: 'boom' } } : { data: world.noteRideRows, error: null };
  if (call.table === 'company_simulation_settings' && world.simulationError) return { data: null, error: { message: 'boom' } };
  const rows: Record<string, unknown[]> = {
    cars: [
      { id: 'car-1', kennzeichen: 'XX-AA 1', tuev_gueltig_bis: '2027-06-30' },
      { id: 'car-2', kennzeichen: 'XX-AA 2', tuev_gueltig_bis: '2027-06-30' },
    ],
    // Round 8: the month is planned from each driver's hours range.
    drivers: [1, 2, 3].map(n => ({
      id: `drv-${n}`, name: `Fahrer ${n}`, status: 'active', allowed_weekdays: null, planning_enabled: true,
      planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13,
    })),
    driver_notes: [],
    income: world.incomeRows,
    werkstatt_checks: [],
    fahrtenbuch_trips: world.realTrips,
    company_simulation_settings: world.simulationRow ? [world.simulationRow] : [],
    partner_connections: [{ uber_org_uuid: world.orgUuid }],
  };
  return { data: rows[call.table] ?? [], error: null };
});

vi.mock('../lib/supabase', () => ({ supabase: fake.client }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'company-1' }) }));
vi.mock('../contexts/CompanySettingsContext', () => ({ useCompanySettings: () => ({ settings: world.address }) }));
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ showToast: () => {} }) }));
vi.mock('../hooks/useCompanyScope', () => ({ useCompanyScope: () => ({ can: () => true, readOnly: false, kind: 'own' }) }));
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ isAdmin: world.isAdmin }) }));
vi.mock('../hooks/useFahrtenbuch', () => ({ useFahrtenbuch: () => ({ createImport: async () => { world.imports += 1; } }) }));
vi.mock('../lib/tripAnalysisClient', () => ({
  loadCompanyDrivers: async () => [1, 2, 3].map(n => ({
    id: `drv-${n}`, name: `Fahrer ${n}`, status: 'active', planning_min_salary: null, planning_max_salary: null, planning_hourly_rate: null,
  })),
  loadSettings: async () => (world.savedBase ? { base_latitude: SAVED_BASE.lat, base_longitude: SAVED_BASE.lon } : null),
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
vi.mock('../utils/simulatedRides/addressPool', async importActual => ({
  ...(await importActual<typeof import('../utils/simulatedRides/addressPool')>()),
  buildAddressPool: async () => ({ city: 'Demostadt', center: CENTER, addresses: POOL, fetchedAt: '2026-10-29T08:00:00Z', requests: 3 }),
}));
// A matrix kept by an earlier test would answer the router-down test from memory: each test gets a fresh store.
vi.mock('../lib/matrixStore', async importActual => {
  const actual = await importActual<typeof import('../lib/matrixStore')>();
  return { ...actual, defaultMatrixStore: () => world.matrixStore };
});
vi.mock('../lib/geocodeClient', () => ({
  createGeocodeClient: () => ({
    geocode: async (batch: { id: string; text: string }[]) => {
      const base = batch.find(q => q.id === 'company-base');
      if (base) {
        world.addressQueries.push(base.text);
        if (world.addressAnswer === 'down') return { ok: false, reason: 'function_unreachable' };
        if (world.addressAnswer === 'too_coarse') return { ok: true, dataUpdated: null, results: [{ id: base.id, kind: 'unlocated', reason: 'too_coarse' }] };
        return { ok: true, dataUpdated: null, results: [{ id: base.id, kind: 'located', ...ADDRESS_POINT, precision: 'exact', osm: null }] };
      }
      return {
        ok: true,
        dataUpdated: null,
        results: batch.map(q => {
          // A neighbour number the pool does not hold (above its last house) is a house the
          // city does not have: a real geocoder answers it unlocated, never located.
          const a = POOL.find(p => p.label === q.text);
          if (!a) return { id: q.id, kind: 'unlocated', reason: 'not_found' };
          return { id: q.id, kind: 'located', lat: a.lat, lon: a.lon, precision: 'exact', osm: null };
        }),
      };
    },
  }),
}));
vi.mock('../lib/travelRouteClient', async () => {
  const { haversineKm } = await import('../utils/simulatedRides/geo');
  return {
    createTravelRouteClient: () => ({
      route: async (pairs: { id: string; from: { lat: number; lon: number }; to: { lat: number; lon: number } }[]) => ({
        ok: true,
        dataVersion: null,
        results: pairs.map(p => {
          if (world.routerDown) return { id: p.id, kind: 'unavailable', reason: 'no_route' };
          const km = haversineKm(p.from, p.to) * 1.4;
          return { id: p.id, kind: 'route', durationSeconds: (km / 30) * 3600 + 15, distanceMeters: km * 1000, snapMeters: [3, 3] };
        }),
      }),
    }),
  };
});
// The real pipeline, minus the 300 ms the gateways need between calls.
vi.mock('../lib/simulationRouting', async importActual => {
  const actual = await importActual<typeof import('../lib/simulationRouting')>();
  return {
    ...actual,
    prepareRouting: (a: Parameters<typeof actual.prepareRouting>[0]) => {
      world.routingWants.push(a.want);
      return actual.prepareRouting({ ...a, deps: { ...a.deps, pauseMs: 0 } });
    },
  };
});
vi.mock('../utils/simulatedRides/fullMonth', async importActual => {
  const actual = await importActual<typeof import('../utils/simulatedRides/fullMonth')>();
  return {
    ...actual,
    generateFullMonth: (input: Parameters<typeof actual.generateFullMonth>[0]) => {
      world.generateCalls += 1;
      if (world.refuseFirstWith && world.generateCalls === 1) {
        return { ok: false, failure: { kind: 'address_pool_too_small', reached: world.refuseFirstWith } } as ReturnType<typeof actual.generateFullMonth>;
      }
      world.bases.push({ base: input.base, source: input.baseSource, label: input.baseLabel });
      world.generatorSettings.push({ shareSetting: input.shareSetting, returnToBase: input.returnToBase });
      world.runSeeds.push(input.seed);
      world.fareTariffs.push(input.fareTariff);
      world.noteRidesGiven.push((input as { noteRides?: unknown }).noteRides);
      const out = actual.generateFullMonth(input);
      if (out.ok && world.injectViolation) out.result.violations = ['Teststreit: eine Regel gebrochen'];
      return out;
    },
  };
});
vi.mock('../utils/simulatedRides/monthWorkbook', async importActual => ({
  ...(await importActual<typeof import('../utils/simulatedRides/monthWorkbook')>()),
  buildMonthReport: (result: unknown, _verification?: unknown, naming?: unknown) => { world.built.push(result); world.namings.push(naming); return { fileName: 'SIMULIERT_test.xlsx', payload: { version: 1, sheets: [] } }; },
}));
vi.mock('../utils/simulatedRides/operationalReport', async importActual => ({
  ...(await importActual<typeof import('../utils/simulatedRides/operationalReport')>()),
  buildOperationalReport: (result: unknown) => { world.built.push(result); return { fileName: 'SIMULIERT_betrieb.xlsx', payload: { version: 1, sheets: [] } }; },
}));
vi.mock('../utils/simulatedRides/monthClosing', async importActual => ({
  ...(await importActual<typeof import('../utils/simulatedRides/monthClosing')>()),
  buildMonthClosing: (result: unknown) => { world.built.push(result); return { fileName: 'SIMULIERT_abschluss.xlsx', payload: { version: 1, sheets: [] } }; },
}));
vi.mock('../lib/exportService', async importActual => ({
  ...(await importActual<typeof import('../lib/exportService')>()),
  fetchWorkbook: async () => {
    if (world.zipServiceFails) throw new Error('service down');
    return new Blob([new Uint8Array([1, 2, 3])]);
  },
}));
vi.mock('../utils/browserDownload', () => ({ triggerDownload: (_blob: Blob, name: string) => { world.zipDownloads.push(name); } }));
vi.mock('../lib/exportFeedback', () => ({ reportExportFailure: (r: { filename: string }) => { world.zipFailures.push(r.filename); } }));
vi.mock('../utils/serviceWorkbookDownload', () => ({
  deliverWorkbookPayload: (payload: unknown, name: string) => { world.delivered.push([payload, name]); },
}));

const { default: SimulatedRidesPage } = await import('./SimulatedRidesPage');
const { TariffLine } = await import('../components/simulatedRides/CalendarResult');
const { measureFareTariff, notReadFareTariff } = await import('../utils/simulatedRides/fareTariff');

/** `n` invented completed trips inside February 2026's tariff window (1 September 2025 to 28 February 2026). */
const tariffTrips = (n: number) => Array.from({ length: n }, (_, i) => {
  const start = Date.UTC(2025, 9, 1, 8) + i * 7_200_000;
  const km = 2 + (i % 17);
  const minutes = 6 + (i % 13);
  return {
    id: `tariff-${String(i).padStart(4, '0')}`, trip_date: new Date(start).toISOString().slice(0, 10),
    start_at: new Date(start).toISOString(), end_at: new Date(start + minutes * 60_000).toISOString(),
    price_amount: (3 + 1.4 * km + 0.3 * minutes).toFixed(2), km: String(km),
    trip_status: 'completed', is_canceled: false, is_simulated: false,
  };
});

const collect = (node: ReactTestInstance | string): string => (typeof node === 'string' ? node : node.children.map(collect).join(''));

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = root.findAll(node => node.type === 'button' && collect(node).includes(label));
  if (found.length === 0) throw new Error(`no button "${label}"`);
  return found[0];
}

function checkbox(root: ReactTestInstance, label: string): ReactTestInstance {
  const labelNode = root.findAll(node => node.type === 'label' && collect(node).includes(label))[0];
  if (!labelNode) throw new Error(`no checkbox "${label}"`);
  return labelNode.findAll(node => node.type === 'input')[0];
}

async function settle(until: () => boolean, rounds = 400) {
  for (let i = 0; i < rounds && !until(); i += 1) await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
}

async function mount(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => { renderer = create(createElement(MemoryRouter, null, createElement(SimulatedRidesPage))); });
  await settle(() => !button(renderer.root, 'Fahrten erzeugen').props.disabled, 100);
  return renderer;
}

async function chooseFebruary(renderer: ReactTestRenderer) {
  const month = renderer.root.findAll(node => node.type === 'input' && node.props.type === 'month')[0];
  await act(async () => { month.props.onChange({ target: { value: '2026-02' } }); });
}

describe('SimulatedRidesPage, calendar mode', () => {
  // Determinism (15.12.2026): the calendar-generate tests below run the REAL generator over the
  // 2500-address pool with the real routing loop. Under the zero-address-repeat rule (14.12.2026) a
  // February whose completed rides need more distinct addresses than the first routed set
  // (ROUTING_START_POINTS) holds makes the page grow the routed set and regenerate with a fresh run
  // seed - a second generateFullMonth. These tests assert a single generation, so the run seed is
  // pinned (via crypto.getRandomValues, which drawRunSeed reads) to a value whose February fits one
  // routing round. The seed-variation test overrides this with its own crypto spy.
  const FIXED_RUN_BITS = 2; // drawRunSeed -> (bits >>> 1) = 1; a February that fits one routing round
  let cryptoSpy: { mockRestore: () => void } | undefined;
  beforeEach(() => {
    world.noteError = false;
    world.realTrips = [];
    world.tripsError = false;
    world.noteRideRows = [];
    world.noteRidesError = false;
    world.noteRidesGiven = [];
    world.tariffTrips = [];
    world.tariffError = false;
    world.fareTariffs.length = 0;
    world.routerDown = false;
    world.matrixStore = createMemoryMatrixStore();
    world.injectViolation = false;
    world.generateCalls = 0;
    world.routingWants = [];
    world.refuseFirstWith = null;
    world.bases.length = 0;
    world.savedBase = true;
    world.address = { city: 'Demostadt' };
    world.addressAnswer = 'located';
    world.addressQueries.length = 0;
    world.delivered.length = 0;
    world.zipServiceFails = false;
    world.zipDownloads.length = 0;
    world.zipFailures.length = 0;
    world.orgUuid = null;
    world.connectionError = false;
    world.namings.length = 0;
    world.built.length = 0;
    world.simulationRow = null;
    world.simulationError = false;
    world.isAdmin = true;
    world.generatorSettings.length = 0;
    world.runSeeds.length = 0;
    world.language = 'de';
    world.imports = 0;
    cryptoSpy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((array: Uint32Array) => {
      array[0] = FIXED_RUN_BITS;
      return array;
    }) as typeof globalThis.crypto.getRandomValues);
  });

  afterEach(() => {
    cryptoSpy?.mockRestore();
    cryptoSpy = undefined;
  });

  it('offers no share of its own before generating, then 28 days for February 2026 and a downloadable report', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    // Since the simulator simplification (12.12.2026) the company share is always the random
    // month share drawn from the run seed; the form previews no seeded rate and offers no switch.
    const form = collect(renderer.root);
    expect(form).not.toMatch(/Startwert zieht|Monatsanteil|weder Steuer noch Provision/);

    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const text = collect(renderer.root);
    expect(text).toContain('Erzeugter Kalendermonat');
    expect(text).toContain('Tage im Monat28');
    expect(text).toContain('Fahrzeiten aus Routenberechnung');
    expect(text).not.toMatch(/falls als Abzug behandelt|Monatsanteil|Anspruchsberechtigte Einnahmen/);
    expect(text).not.toContain('Schätzung, keine Routenprüfung');

    // Generation and verification are two answers: a routed, clean month is generated, and says what its verdict is.
    expect(text).toContain('Erzeugung: erfolgreich, keine Regel verletzt');
    expect(text).toMatch(/VALIDATED_FOR_EXPORT|VERIFICATION_INCOMPLETE/);
    expect(text).not.toContain('Abgelehnt (intern)');
    expect(text).toContain('Leerfahrten');
    // Follow-up to #598, point 1: the hint names no sheet, and says nothing of IMPORTIERT rows in a month without one.
    // Control: the RealRows sentence drawn without `realInBook > 0` (CalendarResult.tsx) fails here.
    expect(text).toContain('Eine Tabelle in den 18 Spalten des Uber-Exports.');
    expect(text).not.toContain('(Sheet1)');
    expect(text).not.toContain('IMPORTIERT');
    // The money against Uber is its own answer (D10). With no Uber row for the
    // month it is INCOMPLETE and says why; it never reads as reconciled.
    expect(text).toContain('Finanzabgleich mit Uber - INCOMPLETE');
    expect(text).toContain('Uber meldet für den Monat keine Zahlen');
    expect(text).toContain('Unternehmensanteil (berechnet, nicht gebucht)');
    expect(text).toContain('Der Anteil ist der Unternehmensanteil');
    expect(text).not.toContain('Simulierte Fahrten an Tagen, für die Uber keine Zeile');
    // The share is forced to the random month share drawn from the run seed, so the old
    // "no rate configured" line is gone, and the return to the base stays off.
    expect(text).not.toContain('Kein Anteilssatz festgelegt');
    expect(world.generatorSettings).toEqual([{ shareSetting: { mode: 'random', scope: 'month', seed: world.runSeeds[0] }, returnToBase: false }]);

    const download = button(renderer.root, 'Fahrtenbuch herunterladen (1 Blatt, SIMULIERT)');
    expect(download.props.disabled).toBeFalsy();
    await act(async () => { download.props.onClick(); });
    const operational = button(renderer.root, 'Betriebsbericht herunterladen (Prüfblätter, intern, SIMULIERT)');
    await act(async () => { operational.props.onClick(); });
    const closing = button(renderer.root, 'Monatsabschluss herunterladen (SIMULIERT, mit echten Fahrten)');
    await act(async () => { closing.props.onClick(); });
    expect(world.delivered).toEqual([
      [{ version: 1, sheets: [] }, 'SIMULIERT_test.xlsx'],
      [{ version: 1, sheets: [] }, 'SIMULIERT_betrieb.xlsx'],
      [{ version: 1, sheets: [] }, 'SIMULIERT_abschluss.xlsx'],
    ]);
    // All three are built from the month on screen, never from a second run.
    expect(new Set(world.built).size).toBe(1);
    // The saved point is the base, and the geocoder was never asked for the address.
    expect(world.bases).toEqual([{ base: SAVED_BASE, source: 'saved_point', label: 'Betriebssitz (gespeicherter Punkt)' }]);
    expect(world.addressQueries).toEqual([]);
  });

  it('a range run keeps its own wording for who was left out after Von and Bis move back to the month', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    const pick = async (nth: 0 | 1, day: string) => {
      const selects = renderer.root.findAll(node => node.type === 'select'
        && node.findAll(o => o.type === 'option' && o.props.value === '2026-02-28').length > 0);
      await act(async () => { selects[nth].props.onChange({ target: { value: day } }); });
    };
    await pick(0, '2026-02-02');
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    const rangeWording = 'Für die gewählten Tage liegen keine Uber-Einnahmen vor';
    await settle(() => collect(renderer.root).includes(rangeWording) && !button(renderer.root, 'Fahrten erzeugen').props.disabled);

    await pick(0, '2026-02-01');

    expect(collect(renderer.root)).toContain(rangeWording);
    expect(collect(renderer.root)).not.toContain('Volles Gehalt ist gewählt');
  });

  it('a range run names a typed week cut by the days as typed, never as an Uber week', async () => {
    world.incomeRows = [{ id: 1, type: 'umsatz', amount: 30, date: '2026-02-25', driver_name: 'Fahrer 1', source: null, source_driver_key: null, source_period_start: null, source_period_end: null, trip_count: null }];
    try {
      const renderer = await mount();
      await chooseFebruary(renderer);
      const from = renderer.root.findAll(node => node.type === 'select'
        && node.findAll(o => o.type === 'option' && o.props.value === '2026-02-28').length > 0)[0];
      await act(async () => { from.props.onChange({ target: { value: '2026-02-02' } }); });
      await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
      await settle(() => collect(renderer.root).includes('Von Hand erfasste Wochen'));
      expect(collect(renderer.root)).toContain('werden nicht mitgerechnet: Fahrer 1.');
      expect(collect(renderer.root)).not.toContain('Uber-Wochenwerte');
    } finally {
      world.incomeRows = [];
    }
  });

  it('the ZIP button downloads the zip, and a failed export service gives the failure report and no file', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const label = 'Fahrtenbuch + Stundennachweise + Monatsübersicht (ZIP, SIMULIERT)';
    world.zipServiceFails = true;
    await act(async () => { button(renderer.root, label).props.onClick(); });
    await settle(() => world.zipFailures.length > 0);
    expect(world.zipFailures).toEqual(['SIMULIERT_Fahrtenbuch_und_Stundennachweise_2026-02_' + world.runSeeds[0] + '.zip']);
    expect(world.zipDownloads).toEqual([]);
    world.zipServiceFails = false;
    const callsBefore = fake.calls.length;
    await act(async () => { button(renderer.root, label).props.onClick(); });
    await settle(() => world.zipDownloads.length > 0);
    // A download writes nothing: no insert, upsert, update, delete or rpc caused by the click.
    const caused = fake.calls.slice(callsBefore).filter(c => c.table.startsWith('rpc:') || ['insert', 'upsert', 'update', 'delete'].includes(c.op));
    expect(caused).toEqual([]);
    expect(world.zipDownloads[0]).toMatch(/^SIMULIERT_Fahrtenbuch_und_Stundennachweise_2026-02_.*\.zip$/);
    // The three existing downloads are untouched by the fourth.
    expect(world.delivered).toEqual([]);
  });

  it('says the Uber id is missing beside the downloads, and hands the report no uuid', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('Die Uber-Organisations-ID fehlt');
    await act(async () => { button(renderer.root, 'Fahrtenbuch herunterladen (1 Blatt, SIMULIERT)').props.onClick(); });
    expect(world.namings).toEqual([{ uberOrgUuid: null }]);
  });

  it('a failed connection read says the id could not be read, not that it is missing, and keeps the old name', async () => {
    world.connectionError = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('Die Uber-Organisations-ID konnte nicht gelesen werden');
    expect(collect(renderer.root)).not.toContain('Die Uber-Organisations-ID fehlt');
    await act(async () => { button(renderer.root, 'Fahrtenbuch herunterladen (1 Blatt, SIMULIERT)').props.onClick(); });
    expect(world.namings).toEqual([{ uberOrgUuid: null }]);
  });

  it('with the id known and a validated month, says nothing and hands the uuid on', async () => {
    world.orgUuid = '5b0a0000-0000-4000-8000-00000000dd01';
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const text = collect(renderer.root);
    expect(text).not.toContain('Die Uber-Organisations-ID fehlt');
    expect(text).not.toContain('nicht „VALIDATED FOR EXPORT“');
    await act(async () => { button(renderer.root, 'Fahrtenbuch herunterladen (1 Blatt, SIMULIERT)').props.onClick(); });
    expect(world.namings).toEqual([{ uberOrgUuid: '5b0a0000-0000-4000-8000-00000000dd01' }]);
  });

  it('reads the id off the live connection whatever its status: only a revoked row is left out', async () => {
    world.orgUuid = '5b0a0000-0000-4000-8000-00000000dd01';
    const renderer = await mount();
    await chooseFebruary(renderer);
    const read = fake.calls.filter(c => c.table === 'partner_connections').slice(-1)[0];
    // A failed pull marks the row `failed` and keeps the id; `eq:status` (active only) reported it as missing.
    expect(read?.filters).toEqual(['eq:company_id', 'neq:status', 'order:connected_at', 'limit:1']);
  });

  it('with the id known and a month that is not validated, keeps the Uber naming path', async () => {
    world.orgUuid = '5b0a0000-0000-4000-8000-00000000dd01';
    world.injectViolation = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const text = collect(renderer.root);
    expect(text).not.toContain('nicht „VALIDATED FOR EXPORT“');
    expect(text).not.toContain('Die Uber-Organisations-ID fehlt');
  });

  it('with no saved point, the company address found at house level is the base, labelled as derived', async () => {
    world.savedBase = false;
    world.address = { ...FULL_ADDRESS };
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.addressQueries).toEqual(['Musterweg 7, 40210 Demostadt']);
    // The screen grows the routed set when the month used every address it had (14.12.2026), so it may call the
    // generator more than once; every call carries this base.
    expect(world.bases.length).toBeGreaterThan(0);
    for (const used of world.bases) {
      expect(used).toEqual({
        base: ADDRESS_POINT, source: 'company_address',
        label: 'Musterweg 7, 40210 Demostadt (Betriebssitz aus der Firmenadresse abgeleitet)',
      });
    }
  });

  it('negative: no saved point and an incomplete address generate nothing, and the pool centre is not used instead', async () => {
    world.savedBase = false;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Es wurde nichts erzeugt'));
    expect(collect(renderer.root)).toContain('Firmenadresse in den Einstellungen ist unvollständig');
    expect(world.generateCalls).toBe(0);
    expect(world.addressQueries).toEqual([]);
  });

  it('negative: an address the geocoder finds only as a street is never the base', async () => {
    world.savedBase = false;
    world.address = { ...FULL_ADDRESS };
    world.addressAnswer = 'too_coarse';
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Es wurde nichts erzeugt'));
    expect(collect(renderer.root)).toContain('nicht auf Hausnummer genau gefunden');
    expect(world.generateCalls).toBe(0);
  });

  it('negative: with the geocoder unreachable, no month is generated without a base', async () => {
    world.savedBase = false;
    world.address = { ...FULL_ADDRESS };
    world.addressAnswer = 'down';
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Ohne Betriebssitz wird kein Monat erzeugt'));
    expect(collect(renderer.root)).toContain('Geocoder nicht geantwortet');
    expect(world.generateCalls).toBe(0);
  });

  it.each([
    ['de', 'Fahrten erzeugen', 'Geschäftswochen aus Einnahmen', 'Als SIMULIERT importieren'],
    ['en', 'Generate rides', 'Business weeks from income', 'Import as SIMULIERT'],
  ] as const)('is the calendar month alone in %s: no mode switch, no weeks text, no import control', async (language, generate, weeks, importLabel) => {
    world.language = language;
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(MemoryRouter, null, createElement(SimulatedRidesPage))); });
    await settle(() => !button(renderer.root, generate).props.disabled, 100);
    const root = renderer.root;
    expect(root.findAll(node => node.props?.role === 'tablist' || node.props?.role === 'tab').length).toBe(0);
    const text = collect(root);
    expect(text).not.toContain(weeks);
    expect(text).not.toContain(importLabel);
    expect(root.findAll(node => node.type === 'button' && collect(node).includes(importLabel)).length).toBe(0);
    // The calendar form is there: month, city, the cars and the generate button.
    expect(root.findAll(node => node.type === 'input' && node.props.type === 'month')).toHaveLength(1);
    expect(world.imports).toBe(0);
  });

  it.each([
    ['de', 'Abgelehnte Aufträge', 'Abgelehnte Aufträge erzeugen', 'Gebühr je abgelehntem Auftrag', 'Stornogebühr je Fahrt'],
    ['en', 'Declined orders', 'Generate declined orders', 'Fee per declined order', 'Cancellation fee per ride'],
    ['ar', 'الطلبات المرفوضة', 'إنشاء الطلبات المرفوضة', 'الرسوم لكل طلب مرفوض', 'رسوم الإلغاء لكل رحلة'],
  ] as const)('has no declined-orders section in %s (owner, 01.12.2026), while the cancellation fee stays', async (language, title, enable, fee, kept) => {
    world.language = language;
    let renderer!: ReactTestRenderer;
    await act(async () => { renderer = create(createElement(MemoryRouter, null, createElement(SimulatedRidesPage))); });
    await settle(() => renderer.root.findAll(node => node.type === 'input' && node.props.type === 'month').length > 0, 100);
    const text = collect(renderer.root);
    // The control: the same finder sees the cancellation field, so an empty answer below is not an empty page.
    expect(text).toContain(kept);
    for (const label of [title, enable, fee]) expect(text).not.toContain(label);
    expect(renderer.root.findAll(node => node.type === 'input' && node.props.type === 'checkbox'
      && collect(node.parent ?? node).includes(enable))).toHaveLength(0);
  });

  it('a month that broke a rule is shown as an error and offers no download', async () => {
    world.injectViolation = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('verletzt 1 Regel(n)');
    expect(button(renderer.root, 'Fahrtenbuch herunterladen (1 Blatt, SIMULIERT)').props.disabled).toBe(true);
    expect(button(renderer.root, 'Betriebsbericht herunterladen (Prüfblätter, intern, SIMULIERT)').props.disabled).toBe(true);
    expect(button(renderer.root, 'Monatsabschluss herunterladen (SIMULIERT, mit echten Fahrten)').props.disabled).toBe(true);
    expect(collect(renderer.root)).toContain('NOT_VALIDATED');
  });

  it('with the router unable to answer, nothing is generated and the estimate needs its own box', async () => {
    world.routerDown = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Es wurde nichts erzeugt'));
    expect(collect(renderer.root)).toContain('Es wurde nichts erzeugt');
    expect(collect(renderer.root)).not.toContain('Erzeugter Kalendermonat');
    expect(world.generateCalls).toBe(0);

    const optIn = checkbox(renderer.root, 'Ohne Routenberechnung erzeugen (Schätzung, keine Routenprüfung)');
    await act(async () => { optIn.props.onChange({ target: { checked: true } }); });
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.generateCalls).toBe(1);
    const estimated = collect(renderer.root);
    expect(estimated).toContain('Schätzung, keine Routenprüfung');
    // An estimated month is never validated, and shows no route counters that would read as "0 problems".
    expect(estimated).toContain('VERIFICATION_INCOMPLETE');
    expect(estimated).not.toContain('VALIDATED_FOR_EXPORT:');
    expect(estimated).toContain('Null Warnungen bedeutet hier nichts');
    expect(estimated).not.toContain('Routenkonflikte');
  });

  it('a note that cannot be read stops the run: a missing note is not "no note"', async () => {
    world.noteError = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('konnten nicht gelesen werden'));
    expect(collect(renderer.root)).toContain('konnten nicht gelesen werden');
    expect(world.generateCalls).toBe(0);
  });

  it('a real trip of the month is reported as kept, and its driver-day is not simulated over', async () => {
    // Tuesday 10 February 2026, 09:00–09:30 Berlin time, driven by drv-1 in a real import.
    world.realTrips = [{
      id: 'real-1', import_id: 'imp-1', trip_date: '2026-02-10', start_at: '2026-02-10T08:00:00Z', end_at: '2026-02-10T08:30:00Z',
      start_time: '09:00:00', end_time: '09:30:00', original_driver_id: 'drv-1', original_driver_name: 'Fahrer Eins', car_identifier: 'XX-AA 1',
      route_start: 'Teststraße 1', route_end: 'Teststraße 2', price_amount: '12.40', tip_amount: '0.00', cash_amount: '0.00',
      online_amount: '12.40', action_amount: '0.00', is_canceled: false, trip_status: 'completed', declined_fee_cents: null,
      source_row_key: 'k-1', is_simulated: false,
    }];
    const renderer = await mount();
    await chooseFebruary(renderer);
    const before = fake.calls.length;
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('Echte Fahrten unverändert, eingebettete in ihrer Schicht, übrige mit Ruhezeit freigehalten: 1 echte Fahrten (IMPORTIERT) unveraendert, 0 in ihrer Schicht eingebettet, 1 uebrige mit Ruhezeit freigehalten');
    // Follow-up to #598, point 1: a month holding a real ride adds the IMPORTIERT sentence under the download hint.
    // Control: the RealRows sentence never drawn (CalendarResult.tsx) fails here.
    expect(collect(renderer.root)).toContain('Zeilen mit IMPORTIERT sind echte, importierte Fahrten und stehen dort unverändert.');
    // Read only, real rows only, around the month; the reader drops a simulated row that still arrives.
    const trips = fake.calls.slice(before).filter(c => c.table === 'fahrtenbuch_trips' && !c.filters.includes('eq:trip_status'));
    expect(trips.map(c => c.op)).toEqual(['select']);
    expect(trips[0].filters).toEqual(expect.arrayContaining(['eq:is_simulated', 'gte:trip_date', 'lte:trip_date']));
    expect(world.generateCalls).toBe(1);
  });

  it('after a month refused on the first routed set, asks once for what the month said it will use (16.12.2026)', async () => {
    // The refusal says it used 1080 addresses by a quarter of the planned duty: the page asks
    // for that month in one step, not for the next step of the 1.6 climb.
    world.refuseFirstWith = { labels: 1080, plannedShare: 0.25 };
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.generateCalls).toBe(2);
    expect(world.routingWants).toEqual([ROUTING_START_POINTS, routingPointsAfterRefusal(ROUTING_START_POINTS, world.refuseFirstWith)]);
    expect(world.routingWants[1]).toBeGreaterThan(nextRoutingPoints(ROUTING_START_POINTS));
  });

  const typedRow = (over: Record<string, unknown> = {}) => ({
    id: 'nr-1', note_id: 'note-1', from_address: 'Hauptstraße 5, 40210 Demostadt', to_address: 'Bahnhofstraße 12, 40210 Demostadt', km: '7.35',
    start_at: '2026-02-11T08:00:00Z', end_at: '2026-02-11T08:40:00Z',
    driver_notes: { driver_id: 'drv-1', car_id: 'car-1', verification_status: null }, ...over,
  });

  it('a ride typed on a note is read read-only and reaches the generator as typed', async () => {
    world.noteRideRows = [typedRow()];
    const renderer = await mount();
    await chooseFebruary(renderer);
    const before = fake.calls.length;
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const reads = fake.calls.slice(before).filter(c => c.table === 'driver_note_rides');
    expect(reads.map(c => c.op)).toEqual(['select']);
    expect(reads[0].filters).toEqual(expect.arrayContaining(['eq:company_id']));
    expect(world.noteRidesGiven[world.noteRidesGiven.length - 1]).toEqual([{
      id: 'nr-1', noteId: 'note-1', driverId: 'drv-1', carId: 'car-1', fromAddress: 'Hauptstraße 5, 40210 Demostadt',
      toAddress: 'Bahnhofstraße 12, 40210 Demostadt', km: 7.35, startMs: Date.parse('2026-02-11T08:00:00Z'), endMs: Date.parse('2026-02-11T08:40:00Z'),
    }]);
  });

  it('control: a month with no typed ride hands the generator none at all', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.noteRidesGiven[world.noteRidesGiven.length - 1]).toBeUndefined();
  });

  it('a ride on a rejected note is not handed on', async () => {
    world.noteRideRows = [typedRow({ driver_notes: { driver_id: 'drv-1', car_id: 'car-1', verification_status: 'rejected' } })];
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.noteRidesGiven[world.noteRidesGiven.length - 1]).toBeUndefined();
  });

  it('typed rides that cannot be read stop the run: an unread note is not "no ride"', async () => {
    world.noteRidesError = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('konnten nicht gelesen werden'));
    expect(world.generateCalls).toBe(0);
  });

  it('a typed ride that is not placed is named on the screen, with its note, and the month is not validated', async () => {
    // A genuine not-placed reason: the note has no vehicle. (A ride of 1 March is read by March's run, not February's.)
    world.noteRideRows = [typedRow({ id: 'nr-9', note_id: 'note-9', driver_notes: { driver_id: 'drv-1', car_id: null, verification_status: null } })];
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    const text = collect(renderer.root);
    expect(text).toContain('Fahrten laut Notiz genau wie erfasst in der Datei');
    expect(text).toContain('1 von 1 Fahrten laut Notiz nicht platziert');
    // Review of 26.12.2026 (book screens, point 7): the line names the day and the driver, never the raw note id.
    expect(text).toContain('Notiz (11.02.2026, Fahrer 1)');
    // (The verification block below still names the note's id: it is the engine's check text, not this list.)
    expect(text).toContain('Die Notiz hat kein Fahrzeug');
    expect(text).not.toContain('VALIDATED FOR EXPORT');
  });

  it('a typed ride the read cannot use is named on the screen, not behind a generic error', async () => {
    world.noteRideRows = [typedRow({ id: 'nr-8', driver_notes: { driver_id: null, car_id: 'car-1', verification_status: null } })];
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('nr-8'));
    expect(collect(renderer.root)).toContain('Fahrt laut Notiz nr-8: die Notiz nennt keinen Fahrer');
    expect(world.generateCalls).toBe(0);
  });

  it('real trips that cannot be read stop the run: an unread Fahrtenbuch is not an empty one', async () => {
    world.tripsError = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('konnten nicht gelesen werden'));
    expect(collect(renderer.root)).toContain('die echten Fahrten des Monats oder die Simulationseinstellungen des Unternehmens konnten nicht gelesen werden');
    expect(world.generateCalls).toBe(0);
  });

  it('the fare tariff is measured from the company\'s real completed trips and named in one line', async () => {
    world.tariffTrips = tariffTrips(250);
    const renderer = await mount();
    await chooseFebruary(renderer);
    const before = fake.calls.length;
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('Tarif aus 250 echten Fahrten, 01.09.2025 bis 28.02.2026');
    expect(world.fareTariffs).toEqual([measureFareTariff({ rows: world.tariffTrips as never, year: 2026, month: 2 })]);
    expect(world.fareTariffs[0]).toMatchObject({ source: 'measured', trips: 250 });
    // Read only, the company's real completed trips, around the window, never an earnings column.
    const reads = fake.calls.slice(before).filter(c => c.table === 'fahrtenbuch_trips' && c.filters.includes('eq:trip_status'));
    expect(reads.map(c => c.op)).toEqual(['select']);
    expect(reads[0].filters).toEqual(expect.arrayContaining([
      'eq:company_id', 'eq:is_simulated', 'eq:is_canceled', 'eq:trip_status', 'gte:trip_date', 'lte:trip_date',
    ]));
  });

  it('control: with too few real trips the same screen says the standard tariff, with the count', async () => {
    world.tariffTrips = tariffTrips(3);
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(collect(renderer.root)).toContain('Tarif: Standard (zu wenige echte Fahrten: 3)');
    expect(collect(renderer.root)).not.toContain('Tarif aus');
  });

  it('a tariff that cannot be read stops the run: unread trips are not "too few"', async () => {
    world.tariffError = true;
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('konnten nicht gelesen werden'));
    expect(collect(renderer.root)).toContain('konnten nicht gelesen werden');
    expect(world.generateCalls).toBe(0);
  });

  it('control: the same run with the tariff readable generates', async () => {
    const renderer = await mount();
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    expect(world.generateCalls).toBe(1);
  });

  it('every tariff record has its own line, in German, English and Arabic, with Latin digits', async () => {
    const records = {
      measured: measureFareTariff({ rows: tariffTrips(250) as never, year: 2026, month: 2 }),
      tooFew: measureFareTariff({ rows: tariffTrips(3) as never, year: 2026, month: 2 }),
      notRead: notReadFareTariff(),
      implausible: { ...notReadFareTariff(), reason: 'implausible_fit' as const, trips: 250, window: { firstDay: '2025-09-01', lastDay: '2026-02-28', timeZone: 'Europe/Berlin' }, excluded: { simulated: 0, notCompleted: 0, noTimes: 0, outsideWindow: 0, fareUnreadable: 0, kmUnreadable: 0, overCap: 0 } },
    };
    const lineOf = async (record: unknown, language: 'de' | 'en' | 'ar') => {
      world.language = language;
      let r!: ReactTestRenderer;
      await act(async () => { r = create(createElement(TariffLine, { record: record as never })); });
      return collect(r.root);
    };
    expect(await lineOf(records.measured, 'de')).toBe('Tarif aus 250 echten Fahrten, 01.09.2025 bis 28.02.2026');
    expect(await lineOf(records.tooFew, 'de')).toBe('Tarif: Standard (zu wenige echte Fahrten: 3)');
    expect(await lineOf(records.notRead, 'de')).toBe('Tarif: Standard (echte Fahrten nicht gelesen)');
    expect(await lineOf(records.implausible, 'de')).toBe('Tarif: Standard (Messung nicht plausibel)');
    expect(await lineOf(records.measured, 'en')).toBe('Tariff from 250 real trips, 01.09.2025 to 28.02.2026');
    const arabic = await Promise.all(Object.values(records).map(r => lineOf(r, 'ar')));
    for (const line of arabic) expect(line).toContain('(Tarif)');
    expect(arabic[0]).toContain('250');
    expect(arabic.join('')).not.toMatch(/[\u0660-\u0669\u06F0-\u06F9]/);
  });

  it('control: the four records give four different lines, so a reason mapped to the wrong key would show', async () => {
    world.language = 'de';
    const records = [
      measureFareTariff({ rows: tariffTrips(250) as never, year: 2026, month: 2 }),
      measureFareTariff({ rows: tariffTrips(3) as never, year: 2026, month: 2 }),
      notReadFareTariff(),
      { ...notReadFareTariff(), reason: 'implausible_fit' as const },
    ];
    const lines = await Promise.all(records.map(async record => {
      let r!: ReactTestRenderer;
      await act(async () => { r = create(createElement(TariffLine, { record: record as never })); });
      return collect(r.root);
    }));
    expect(new Set(lines).size).toBe(4);
  });

  it('the company\'s stored settings do not reach the generator: it forces the random month share and no return to the base', async () => {
    world.simulationRow = {
      id: 'set-1', company_id: 'company-1', share_mode: 'random', share_percent: null, share_scope: 'day', seed: 4242,
      return_to_base: true, updated_at: '2026-11-27T10:00:00Z',
    };
    const renderer = await mount();
    // Since the simulator simplification (12.12.2026) the stored row is read but used by no run: the share is
    // always a random month-scope draw from the run's own seed, and the base is never returned to.
    await settle(() => collect(renderer.root).includes('Simulationseinstellungen des Unternehmens'));
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('Erzeugter Kalendermonat'));
    // The stored seed (4242), the day scope and the return-to-base flag are kept in the database and read by no run.
    expect(world.runSeeds).toHaveLength(1);
    expect(world.runSeeds[0]).not.toBe(4242);
    expect(world.generatorSettings).toEqual([{ shareSetting: { mode: 'random', scope: 'month', seed: world.runSeeds[0] }, returnToBase: false }]);
    const text = collect(renderer.root);
    expect(text).not.toContain('Kein Anteilssatz festgelegt');
    // The settings are still read for the run, scoped to the company, and never written by it.
    const reads = fake.calls.filter(c => c.table === 'company_simulation_settings');
    expect(reads.length).toBeGreaterThanOrEqual(1);
    expect(reads.every(c => c.op === 'select' && c.filters.includes('eq:company_id'))).toBe(true);
  });

  it('settings that cannot be read stop the run: an unread setting is not "not configured"', async () => {
    world.simulationError = true;
    const renderer = await mount();
    await settle(() => collect(renderer.root).includes('Die Simulationseinstellungen konnten nicht geladen werden'));
    await chooseFebruary(renderer);
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    await settle(() => collect(renderer.root).includes('konnten nicht gelesen werden'));
    expect(collect(renderer.root)).toContain('Simulationseinstellungen des Unternehmens konnten nicht gelesen werden');
    expect(world.generateCalls).toBe(0);
  });

  it('a non-administrator sees the automatic-settings note and is offered no Save or control', async () => {
    world.isAdmin = false;
    world.simulationRow = {
      id: 'set-1', company_id: 'company-1', share_mode: 'fixed', share_percent: 31, share_scope: null, seed: null,
      return_to_base: false, updated_at: null,
    };
    const renderer = await mount();
    await settle(() => collect(renderer.root).includes('Simulationseinstellungen des Unternehmens'));
    const text = collect(renderer.root);
    // The settings are automatic since 12.12.2026: the panel states the rule and offers nothing to change or save.
    expect(text).toContain('laufen jetzt automatisch und sind nicht mehr einstellbar');
    expect(text).not.toContain('Nur ein Administrator kann diese Einstellungen ändern.');
    expect(renderer.root.findAll(node => node.type === 'button' && collect(node).includes('Einstellungen speichern'))).toEqual([]);
    expect(renderer.root.findAll(node => node.type === 'select' && node.props.id === 'simsettings-mode')).toEqual([]);
  });

  it('a fee that is not whole cents is refused before anything is read', async () => {
    const renderer = await mount();
    const fee = renderer.root.findAll(node => node.type === 'input' && node.props.value === '6,00')[0];
    await act(async () => { fee.props.onChange({ target: { value: '6,005' } }); });
    const before = fake.calls.length;
    await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
    expect(collect(renderer.root)).toContain('ganzen Cent');
    expect(fake.calls.length).toBe(before);
    expect(world.generateCalls).toBe(0);
  });

  describe('one block (01.12.2026)', () => {
    const select = (root: ReactTestInstance, id: string) => root.findAll(node => node.type === 'select' && node.props.id === id)[0];
    const seedInput = (root: ReactTestInstance) => root.findAll(node => node.type === 'input' && node.props.id === 'simsettings-seed')[0];

    it('draws one card for the form, with the company settings before the month and the one Generate button in it', async () => {
      const renderer = await mount();
      expect(renderer.root.findAllByType(Card)).toHaveLength(1);
      const heading = renderer.root.findAll(node => node.type === 'h3' && node.props.id === 'simsettings-heading')[0];
      expect(collect(heading)).toBe('Simulationseinstellungen des Unternehmens');
      const section = renderer.root.findAll(node => node.type === 'section' && node.props['aria-labelledby'] === 'simsettings-heading');
      expect(section).toHaveLength(1);
      // The settings sit above the month field in document order, in the same card.
      const nodes = renderer.root.findAll(node => node.type === 'section' || node.type === 'input');
      const sectionAt = nodes.indexOf(section[0]);
      const monthAt = nodes.findIndex(node => node.type === 'input' && node.props.type === 'month');
      expect(sectionAt).toBeGreaterThanOrEqual(0);
      expect(sectionAt).toBeLessThan(monthAt);
      // The settings are automatic since 12.12.2026, so the form has only the Generate button and no Save.
      expect(renderer.root.findAll(node => node.type === 'button' && collect(node).includes('Einstellungen speichern'))).toEqual([]);
      expect(renderer.root.findAll(node => node.type === 'button' && collect(node).includes('Fahrten erzeugen'))).toHaveLength(1);
    });

    it('has no seed field, no mode or scope select, and no Advanced disclosure', async () => {
      const renderer = await mount();
      expect(seedInput(renderer.root)).toBeUndefined();
      // Nothing on the page is a <details>: the calendar Advanced disclosure was removed with the settings controls.
      expect(renderer.root.findAll(node => node.type === 'details').length).toBe(0);
      expect(collect(renderer.root)).not.toMatch(/Startwert|Erweitert(?!:)/);
      // The share mode and scope selects are gone; the panel only states the automatic rule.
      expect(select(renderer.root, 'simsettings-mode')).toBeUndefined();
      expect(select(renderer.root, 'simsettings-scope')).toBeUndefined();
      expect(collect(renderer.root)).toContain('laufen jetzt automatisch und sind nicht mehr einstellbar');
    });

    it('every click on Generate rides draws its own seed from crypto.getRandomValues', async () => {
      let next = 1000;
      const spy = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((array: Uint32Array) => {
        array[0] = (next += 7919) * 2;
        return array;
      }) as typeof globalThis.crypto.getRandomValues);
      try {
        const renderer = await mount();
        await chooseFebruary(renderer);
        await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
        await settle(() => world.runSeeds.length === 1 && !button(renderer.root, 'Fahrten erzeugen').props.disabled);
        await act(async () => { button(renderer.root, 'Fahrten erzeugen').props.onClick(); });
        await settle(() => world.runSeeds.length === 2);
        expect(world.runSeeds).toHaveLength(2);
        expect(world.runSeeds[0]).not.toBe(world.runSeeds[1]);
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    // Layout (owner, 01.12.2026): a smoke check of the grid classes. The page has no harness;
    // the 375 px, desktop and RTL check was done by reading the classes and rules.
    const classesOf = (node: ReactTestInstance) => String(node.props.className ?? '').split(/\s+/);
    const hasAll = (node: ReactTestInstance, want: string[]) => want.every(c => classesOf(node).includes(c));
    const gridWith = (root: ReactTestInstance, want: string[]) =>
      root.findAll(node => typeof node.type === 'string' && hasAll(node, want));

    it('the cars list is a grid: 1 column on a phone, 2 from sm, 3 from md, 4 from lg', async () => {
      const renderer = await mount();
      const fieldsets = renderer.root.findAll(node => node.type === 'fieldset' && collect(node).includes('Fahrzeuge'));
      expect(fieldsets.length).toBeGreaterThan(0);
      expect(hasAll(fieldsets[0], ['grid', 'min-w-0', 'grid-cols-1', 'sm:grid-cols-2', 'md:grid-cols-3', 'lg:grid-cols-4'])).toBe(true);
    });

    it('the cancellation row puts the switch and the fee side by side from sm, and the fee keeps its cap', async () => {
      const renderer = await mount();
      const row = gridWith(renderer.root, ['grid', 'grid-cols-1', 'items-start', 'sm:grid-cols-2']).filter(n => collect(n).includes('Stornogebühr') || collect(n).includes('Storno'));
      expect(row.length).toBeGreaterThan(0);
      expect(gridWith(row[0], ['min-w-0', 'max-w-xs']).length).toBe(1);
    });

  });
});
