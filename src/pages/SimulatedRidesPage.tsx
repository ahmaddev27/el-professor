import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { Alert, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Field, Input, NativeSelect, PageHeader } from '../components/ui';
import { CalendarResult } from '../components/simulatedRides/CalendarResult';
import { CalendarSettings } from '../components/simulatedRides/CalendarSettings';
import { SimulationSettingsPanel } from '../components/simulatedRides/SimulationSettingsPanel';
import { useAuth } from '../contexts/AuthContext';
import { useCompanySettings } from '../contexts/CompanySettingsContext';
import { useSuperAdmin } from '../contexts/SuperAdminContext';
import { useToast } from '../contexts/ToastContext';
import { Link } from 'react-router-dom';
import { useTranslation } from '../contexts/LanguageContext';
import { useFixedRideLocator } from '../hooks/useAppAddressLocator';
import { useCompanyScope } from '../hooks/useCompanyScope';
import { createGeocodeClient } from '../lib/geocodeClient';
import { loadDriverNotes, loadDriverPlanningFacts, loadVehicleUnavailability, loadWerkstattChecks } from '../lib/simulationInputsClient';
import { defaultMatrixStore } from '../lib/matrixStore';
import { locateFixedAddresses, routeFixedRides } from '../lib/fixedRideRouting';
import { completeRouteChecks, prepareRouting, routingPointsAfterRefusal, ROUTING_START_POINTS, SERVICE_PAUSE_MS, type RoutingFailureReason } from '../lib/simulationRouting';
import { supabase } from '../lib/supabase';
import { loadSimulationSettings, saveSimulationSettings, type CompanySimulationSettings } from '../lib/simulationSettingsClient';
import { createTravelRouteClient } from '../lib/travelRouteClient';
import { loadCompanyDrivers, loadSettings } from '../lib/tripAnalysisClient';
import type { CompanyDriver } from '../lib/tripAnalysisView';
import type { TranslationKey, TranslationVars } from '../i18n';
import { engineText } from '../i18n/engineMessage';
import type { SimulationTenantSettings } from '../utils/simulatedRides/tenantSettings';
import type { WerkstattCheckRow } from '../utils/constraintDecisionLog';
import { selectableDrivers } from '../utils/driverStatus';
import { buildOverpassPool, readCachedOverpassPool, writeCachedOverpassPool } from '../utils/simulatedRides/overpassPool';
import { PoolError, buildAddressPool, readCachedPool, writeCachedPool, type AddressPool } from '../utils/simulatedRides/addressPool';
import { poolWithNeighbours } from '../utils/simulatedRides/addressNeighbours';
import { drawRunSeed } from '../utils/simulatedRides/runSeed';
import { addDays } from '../utils/simulatedRides/figures';
import { resolveBase, type BaseRefusal } from '../utils/simulatedRides/baseSelection';
import { calendarMonthInput, fixedRideTexts, fullSalaryBlocked, locatedFixedRides, readMonthRealTrips, savedBasePoint, type CalendarCar, type CalendarEvents, type CalendarSourcing, type FixedRealTrips, type FullSalaryBlockReason } from '../utils/simulatedRides/calendarRun';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm, type CalendarForm, type CalendarFormField } from '../utils/simulatedRides/calendarForm';
import { generateFullMonth, type FullMonthFailure, type FullMonthResult } from '../utils/simulatedRides/fullMonth';
import { loadUberMonth } from '../utils/simulatedRides/uberImportLoader';
import { loadNoteRides } from '../utils/simulatedRides/noteRidesLoader';
import { calendarDaysOfMonth, dayRangeOfMonth, type DayRange } from '../utils/simulatedRides/period';
import { loadRealTripRows } from '../utils/simulatedRides/realTripsLoader';
import { loadTariffTripRows } from '../utils/simulatedRides/fareTariffLoader';
import type { VehicleUnavailabilityRow } from '../utils/simulatedRides/vehicleAvailability';
import { buildMonthClosing } from '../utils/simulatedRides/monthClosing';
import { buildMonthReport, reportNameBasis, type ReportNameBasis } from '../utils/simulatedRides/monthWorkbook';
import { verifyMonth } from '../utils/simulatedRides/monthVerification';
import { loadUberOrgUuid, type UberOrgUuidRead } from '../lib/partnerOrgUuid';
import { buildOperationalReport } from '../utils/simulatedRides/operationalReport';
import type { ShareSetting } from '../utils/simulatedRides/monthlyRate';
import type { GeoPoint } from '../utils/simulatedRides/types';
import type { AddressPoints } from '../utils/simulatedRides/fixedPlaces';
import type { LocateStop } from '../lib/fixedRideRouting';
import { deliverWorkbookPayload } from '../utils/serviceWorkbookDownload';
import { loadNoteTripLinks } from '../utils/simulatedRides/noteTripLinksLoader';
import { ExportServiceError, fetchWorkbook } from '../lib/exportService';
import { reportExportFailure } from '../lib/exportFeedback';
import { triggerDownload } from '../utils/browserDownload';
import { buildFahrtenbuchZip, fahrtenbuchZipFileName } from '../utils/simulatedRides/stundennachweisZip';

/**
 * Fahrten simulieren: a month of rides for the calendar month, ending in a
 * report. Nothing is imported or booked from this screen.
 *
 * The month is built for every day, from each driver's hours range, the
 * drivers' notes, the vehicles' TÜV dates and the routed drive times, all read
 * BEFORE a ride is placed: a read that fails stops the run, because a missing
 * note is not "no note", and a routing service that cannot answer stops it too
 * unless the operator ticks the one box that says the estimate is wanted. The
 * rides are labelled SIMULIERT in every file. The database refuses a new simulated import
 * (20261201130000), so nothing here writes a Fahrtenbuch.
 */
type Phase = 'idle' | 'events' | 'pool' | 'verify' | 'route' | 'generating' | 'ready';

type CarOption = CalendarCar;

/** Everything read before generation. */
type RunEvents = CalendarEvents;

type Sourcing = CalendarSourcing;

const ROUTING_FAILURE_KEYS: Record<RoutingFailureReason, TranslationKey> = {
  verification_failed: 'simrides.error.routing.verification_failed',
  too_few_addresses: 'simrides.error.routing.too_few_addresses',
  routing_failed: 'simrides.error.routing.routing_failed',
  base_unroutable: 'simrides.error.routing.base_unroutable',
  too_few_routes: 'simrides.error.routing.too_few_routes',
};

const BASE_REFUSAL_KEYS: Record<BaseRefusal, TranslationKey> = {
  no_base_configured: 'simrides.cal.error.base.noBase',
  address_incomplete: 'simrides.cal.error.base.addressIncomplete',
  address_not_located: 'simrides.cal.error.base.addressNotLocated',
  geocoder_unavailable: 'simrides.cal.error.base.geocoderUnavailable',
};

// The same reasons for chosen days, where the sentence must not speak of the month.
const RANGE_SALARY_KEYS: Record<FullSalaryBlockReason, TranslationKey> = {
  no_figures: 'simrides.cal.range.noFigures',
  not_computable: 'simrides.cal.range.notComputable',
  no_hourly_rate: 'simrides.cal.range.noRate',
};

const germanDay = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

const FULL_MONTH_FAILURE_KEY = (failure: FullMonthFailure, fullSalaryBlocks: boolean, inRange: boolean): TranslationKey => {
  if (failure.kind === 'month_out_of_range') return 'simrides.cal.error.month';
  if (failure.kind === 'day_range_invalid') return 'simrides.cal.error.range';
  if (failure.kind === 'address_pool_too_small') return 'simrides.cal.error.poolSmall';
  if (failure.kind === 'no_simulated_rides') {
    if (failure.reason === 'no_open_day' && failure.days) return inRange ? 'simrides.cal.error.noOpenDayRange' : 'simrides.cal.error.noOpenDay';
    if (failure.reason !== 'driver_configuration') return 'simrides.cal.error.noRides';
    // A full-salary driver has no range to enter: the notes above the error say why.
    if (inRange && fullSalaryBlocks) return 'simrides.cal.error.noDriverPlannableRange';
    return fullSalaryBlocks ? 'simrides.cal.error.noDriverPlannable' : 'simrides.cal.error.noDriverHours';
  }
  return 'simrides.cal.error.settings';
};

// The counts the no-open-day sentence names, so the operator sees why every day was closed (23.12.2026).
const FULL_MONTH_FAILURE_VARS = (failure: FullMonthFailure): TranslationVars | undefined => {
  if (failure.kind !== 'no_simulated_rides' || failure.reason !== 'no_open_day' || !failure.days) return undefined;
  return {
    realTrips: String(failure.days.realTrips),
    noUber: String(failure.days.noUberActivity),
    other: String(failure.days.other),
  };
};

const FULL_SALARY_KEYS: Record<FullSalaryBlockReason, TranslationKey> = {
  no_figures: 'simrides.cal.fullSalary.noFigures',
  // Only a run over chosen days reports this reason.
  not_computable: 'simrides.cal.fullSalary.noFigures',
  no_hourly_rate: 'simrides.cal.fullSalary.noRate',
};

const monthBounds = (year: number, month: number): { first: string; last: string } => {
  const mm = String(month).padStart(2, '0');
  return { first: `${year}-${mm}-01`, last: `${year}-${mm}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}` };
};

const POOL_ERROR_KEYS = {
  city_not_found: 'simrides.error.pool.cityNotFound',
  too_few_addresses: 'simrides.error.pool.tooFew',
  request_failed: 'simrides.error.pool.requestFailed',
} as const;

const PROGRESS_KEYS: Record<Exclude<Phase, 'idle' | 'ready'>, TranslationKey> = {
  events: 'simrides.progress.events',
  pool: 'simrides.progress.pool',
  verify: 'simrides.progress.verify',
  route: 'simrides.progress.route',
  generating: 'simrides.progress.generating',
};

const checkboxClass = 'mt-1 size-4 shrink-0 cursor-pointer accent-brand disabled:cursor-not-allowed';
const nextTick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0));
const fetchJson = (url: string) => fetch(url, { headers: { Accept: 'application/json' } });

function defaultMonthKey(): string {
  const now = new Date();
  now.setMonth(now.getMonth() - 1);
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function toggled(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter(x => x !== id) : [...list, id];
}

/** A typed ride the read could not use: its message is already the sentence for the screen. */
class NoteRideReadStop extends Error {}

export default function SimulatedRidesPage() {
  const { t, tPlural } = useTranslation();
  const { showToast } = useToast();
  const { effectiveCompanyId: companyId } = useSuperAdmin();
  // The company's locator for the fixed rides' addresses (28.12.2026), not behind the Fahrtanalyse's
  // switch (29.12.2026): with it off, every fixed ride stood alone.
  const addressLocator = useFixedRideLocator();
  const { settings } = useCompanySettings();
  const scope = useCompanyScope();
  const { isAdmin } = useAuth();
  const canWrite = scope.can('documents', 'edit') && !scope.readOnly;
  // The company's simulation settings are `is_company_admin()`'s to write: a
  // company administrator, or a platform account in a support session. The
  // database refuses everyone else; this only decides whether to offer Save.
  const canEditSimulationSettings = !scope.readOnly && (isAdmin || scope.kind === 'support');

  const [monthKey, setMonthKey] = useState(defaultMonthKey);
  // The chosen days; '' is the month's own first or last day.
  const [fromDay, setFromDay] = useState('');
  const [toDay, setToDay] = useState('');
  // Drivers whose Uber week reaches outside the chosen days of the last run.
  const [crossing, setCrossing] = useState<string[]>([]);
  const [handCrossing, setHandCrossing] = useState<string[]>([]);
  const [city, setCity] = useState('');
  // Offered to the settings panel when a company first switches to a random share; a run draws its own.
  const [suggestedSeed] = useState(() => drawRunSeed());
  const [cars, setCars] = useState<CarOption[]>([]);
  const [drivers, setDrivers] = useState<CompanyDriver[]>([]);
  const [carIds, setCarIds] = useState<string[]>([]);
  const [base, setBase] = useState<GeoPoint | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState<string | null>(null);
  const [calendarResult, setCalendarResult] = useState<FullMonthResult | null>(null);
  const [salaryBlocked, setSalaryBlocked] = useState<ReturnType<typeof fullSalaryBlocked>>([]);
  // Whether the run that named them was a range: the live Von/Bis may have moved since.
  const [runWasRange, setRunWasRange] = useState(false);
  // null while the read is under way: no note about the id is drawn until it has answered.
  const [uberOrgUuidRead, setUberOrgUuidRead] = useState<UberOrgUuidRead | null>(null);
  const [zipNotice, setZipNotice] = useState<{ withheld: string[]; realLeftOut: { count: number; names: string[] }; sheets: number; zoneOk: boolean } | null>(null);
  const [form, setForm] = useState<CalendarForm>(DEFAULT_CALENDAR_FORM);
  const [formError, setFormError] = useState<CalendarFormField | null>(null);
  const [routingFailed, setRoutingFailed] = useState(false);
  const [allowEstimate, setAllowEstimate] = useState(false);
  const [simulationSettings, setSimulationSettings] = useState<CompanySimulationSettings | null>(null);
  const [simulationSettingsFailed, setSimulationSettingsFailed] = useState(false);
  const [savingSimulationSettings, setSavingSimulationSettings] = useState(false);

  useEffect(() => {
    if (settings?.city) setCity(current => current || settings.city || '');
  }, [settings?.city]);

  useEffect(() => {
    if (!companyId) return;
    let live = true;
    setLoadFailed(false);
    void (async () => {
      try {
        const [carRows, driverRows, settingsRow] = await Promise.all([
          supabase.from('cars').select('id, kennzeichen, tuev_gueltig_bis, fahrzeugtyp').eq('company_id', companyId).order('kennzeichen'),
          loadCompanyDrivers(companyId),
          loadSettings(companyId),
        ]);
        if (carRows.error) throw new Error(carRows.error.message);
        if (!live) return;
        const carList = ((carRows.data ?? []) as { id: string; kennzeichen: string; tuev_gueltig_bis: string | null; fahrzeugtyp: string | null }[])
          .map(c => ({ id: c.id, plate: c.kennzeichen, tuev: c.tuev_gueltig_bis ?? null, fahrzeugtyp: c.fahrzeugtyp ?? null }));
        setCars(carList);
        setCarIds(carList.map(c => c.id));
        // `loadCompanyDrivers` is the Fahrtenanalyse's reader and returns every
        // driver, which is right there: it analyses an import that already
        // happened. Here the list names who invented rides are generated FOR, so
        // it is a chooser and the deactivated are dropped — a simulated month
        // must not put a driver who has left back on the road.
        setDrivers(selectableDrivers(driverRows));
        setBase(savedBasePoint(settingsRow));
      } catch (err) {
        console.error('Fahrten simulieren: loading the company failed', err);
        if (live) setLoadFailed(true);
      }
    })();
    return () => { live = false; };
  }, [companyId]);

  // Read once per page load (and company): the Fahrtenbuch report takes Uber's file name with it.
  useEffect(() => {
    setUberOrgUuidRead(null);
    if (!companyId) return;
    let live = true;
    void loadUberOrgUuid(companyId, supabase).then(read => { if (live) setUberOrgUuidRead(read); });
    return () => { live = false; };
  }, [companyId]);

  useEffect(() => {
    if (!companyId) return;
    let live = true;
    setSimulationSettings(null);
    setSimulationSettingsFailed(false);
    loadSimulationSettings(companyId, supabase)
      .then(row => { if (live) setSimulationSettings(row); })
      .catch(err => {
        console.error('Fahrten simulieren: loading the simulation settings failed', err);
        if (live) setSimulationSettingsFailed(true);
      });
    return () => { live = false; };
  }, [companyId]);

  const saveSettings = async (values: { shareSetting: ShareSetting | null; returnToBase: boolean; studyMode: { enabled: boolean; targetUmsatzCents: number | null } }) => {
    if (!companyId) return;
    setSavingSimulationSettings(true);
    try {
      const saved = await saveSimulationSettings(companyId, values, supabase);
      setSimulationSettings(saved);
      setSimulationSettingsFailed(false);
      showToast('success', t('simrides.settings.saved'));
    } catch (err) {
      console.error('Fahrten simulieren: saving the simulation settings failed', err);
      showToast('error', t('simrides.settings.saveFailed', { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      setSavingSimulationSettings(false);
    }
  };

  const period = useMemo(() => {
    const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
    const year = match ? Number(match[1]) : 0;
    const month = match ? Number(match[2]) : 0;
    return year >= 2000 && month >= 1 && month <= 12 ? { year, month } : null;
  }, [monthKey]);

  const monthDays = useMemo(() => (period ? calendarDaysOfMonth(period.year, period.month) : []), [period]);
  const from = monthDays.includes(fromDay) ? fromDay : monthDays[0] ?? '';
  const to = monthDays.includes(toDay) && toDay >= from ? toDay : monthDays[monthDays.length - 1] ?? '';
  // Undefined for the whole month, which is then exactly the run it always was.
  const range: DayRange | undefined = period ? dayRangeOfMonth(period.year, period.month, { from, to }) ?? undefined : undefined;

  const ensurePool = useCallback(async (): Promise<{ pool: AddressPool; cached: boolean }> => {
    const storage = typeof window === 'undefined' ? null : window.localStorage;
    // Overpass first: thousands of real addresses, enough for a month that never repeats one.
    // Nominatim's sixty or so are the fallback when Overpass is away or the city has too few.
    // The list lives in IndexedDB (26.12.2026): a large city's does not fit localStorage.
    const poolStore = defaultMatrixStore();
    const cachedOverpass = await readCachedOverpassPool(city, poolStore, storage);
    if (cachedOverpass) return { pool: cachedOverpass, cached: true };
    try {
      const pool = await buildOverpassPool(city.trim(), { fetchFn: fetchJson });
      await writeCachedOverpassPool(pool, poolStore);
      return { pool, cached: false };
    } catch (err) {
      if (!(err instanceof PoolError)) throw err;
    }
    const cached = readCachedPool(city, storage);
    if (cached) return { pool: cached, cached: true };
    const pool = await buildAddressPool(city.trim(), { fetchFn: fetchJson, onProgress: (done, total) => setProgress({ done, total }) });
    writeCachedPool(pool, storage);
    return { pool, cached: false };
  }, [city]);

  const failureText = (err: unknown): string => {
    if (err instanceof PoolError) return t(POOL_ERROR_KEYS[err.reason], { city: city.trim() });
    return err instanceof Error ? err.message : t('simrides.error.generic');
  };

  /**
   * Notes, planning columns and, in calendar mode, the month's workshop checks,
   * the cars' unavailability windows and the imported Uber figures. A failed
   * read throws: a month planned without a window it did not hear about looks
   * exactly like one that honoured it.
   */
  const readEvents = async (year: number, month: number, calendar: boolean, tenant?: Partial<SimulationTenantSettings>, days?: DayRange): Promise<RunEvents> => {
    if (!companyId) throw new Error(t('simrides.error.generic'));
    const bounds = monthBounds(year, month);
    const first = days?.from ?? bounds.first;
    const last = days?.to ?? bounds.last;
    try {
      const [notes, facts, checks, unavailability, uber, realTrips, noteRideRead, tariffTrips, simulation, noteTripLinks] = await Promise.all([
        loadDriverNotes(companyId, addDays(first, -7)),
        loadDriverPlanningFacts(companyId),
        calendar ? loadWerkstattChecks(companyId, first, last) : Promise.resolve([] as WerkstattCheckRow[]),
        calendar ? loadVehicleUnavailability(companyId, addDays(first, -1), addDays(last, 2)) : Promise.resolve([] as VehicleUnavailabilityRow[]),
        calendar ? loadUberMonth(companyId, year, month, supabase, days) : Promise.resolve(null),
        calendar ? loadRealTripRows(companyId, year, month, supabase) : Promise.resolve(null),
        calendar ? loadNoteRides(companyId, year, month, supabase, tenant, days) : Promise.resolve(null),
        // The fare tariff's own read: the month and the five before it.
        calendar ? loadTariffTripRows(companyId, year, month, supabase) : Promise.resolve(null),
        // Read again for the run rather than taken from the panel: a month runs
        // on what is stored now, never on an unsaved draft or a stale copy.
        calendar ? loadSimulationSettings(companyId, supabase) : Promise.resolve(null),
        calendar ? loadNoteTripLinks(companyId, supabase) : Promise.resolve(null),
      ]);
      // A ride typed on a note that cannot be read stops the run: a month without it looks like one that had none.
      // The sentences themselves reach the screen (in the UI language): the operator can fix a note, not a "reading failed".
      if (noteRideRead && noteRideRead.problems.length > 0) {
        throw new NoteRideReadStop(noteRideRead.problems.map(p => engineText(t, p.text, p.key, p.vars)).join(' '));
      }
      return { notes, facts, checks, unavailability, uber, realTrips, noteRides: noteRideRead?.rides ?? null, noteTripLinks, tariffTrips, simulation };
    } catch (err) {
      if (err instanceof NoteRideReadStop) throw new Error(err.message);
      console.error('Fahrten simulieren: reading notes, vehicle facts, Uber figures, real trips, the tariff trips or the simulation settings failed', err);
      throw new Error(t('simrides.error.events'));
    }
  };

  /**
   * Verified pool and routed matrix, or the labelled estimate when the services
   * cannot answer AND the operator opted in. Returns null after reporting why a
   * run stopped: there is no third outcome.
   */
  const sourcePoints = async (pool: AddressPool, origin: GeoPoint, want: number): Promise<Sourcing | null> => {
    const routing = await prepareRouting({
      pool: pool.addresses, base: origin, want,
      deps: { geocoder: createGeocodeClient({}, 'sim'), router: createTravelRouteClient({}, 'sim'), storage: typeof window === 'undefined' ? null : window.localStorage, matrixStore: defaultMatrixStore() },
      onProgress: p => { setPhase(p.phase); setProgress({ done: p.done, total: p.total }); },
    });
    if (routing.ok) return { points: routing.points, travel: routing.model, provenance: routing.provenance, estimate: false, poolDrawnInFull: routing.poolDrawnInFull };
    setRoutingFailed(true);
    if (!allowEstimate) {
      setError(t(ROUTING_FAILURE_KEYS[routing.reason], { detail: routing.detail ?? '' }));
      setPhase('idle');
      return null;
    }
    return { points: pool.addresses, travel: undefined, provenance: null, estimate: true };
  };

  /** The sourcing with the fixed rides' places and their drives under its model; unchanged when none was located or routing failed. */
  const withFixedPlaces = async (
    base: Sourcing, events: RunEvents, real: FixedRealTrips, fixed: { points: AddressPoints; stop: LocateStop | null }, origin: GeoPoint,
  ): Promise<Sourcing> => {
    // The stop reaches the engine even when no place was located; a month without one is the input it always was.
    const sourcing = fixed.stop ? { ...base, fixedPlacesStop: fixed.stop } : base;
    const points = fixed.points;
    if (points.size === 0) return sourcing;
    try {
      const rides = locatedFixedRides(events, points, real);
      const travel = await routeFixedRides({ rides, routed: sourcing.points, base: origin, travel: sourcing.travel, router: createTravelRouteClient(), pauseMs: SERVICE_PAUSE_MS });
      return { ...sourcing, travel, addressPoints: points };
    } catch (err) {
      console.warn('Fahrten simulieren: fixed-ride drives not routed', err);
      return sourcing;
    }
  };

  const begin = () => {
    setError(null);
    setCalendarResult(null);
    setSalaryBlocked([]);
    setCrossing([]);
    setHandCrossing([]);
    setZipNotice(null);
    setFormError(null);
    setRoutingFailed(false);
  };

  const generateCalendar = async () => {
    if (!period || !companyId) return;
    begin();
    setRunWasRange(range !== undefined);
    const parsed = parseCalendarForm(form);
    if (!parsed.ok) { setFormError(parsed.field); return; }
    setPhase('events');
    try {
      // Round 8 (§3, D7): every shift starts at the company's base, never at
      // the middle of the address pool. No base, no month.
      const located = await resolveBase({ saved: base, address: settings ?? null, geocoder: createGeocodeClient() });
      if (!located.ok) {
        console.warn('Fahrten simulieren: no Betriebssitz', located.reason, located.detail);
        setError(t(BASE_REFUSAL_KEYS[located.reason]));
        setPhase('idle');
        return;
      }
      const events = await readEvents(period.year, period.month, true, parsed.settings, range);
      if (range) {
        setCrossing([...new Set((events.uber?.periods ?? []).filter(p => p.placement === 'crosses_month_boundary').map(p => p.driverName))]);
        setHandCrossing([...new Set((events.uber?.handWeeks ?? []).map(p => p.driverName))]);
      }
      if (events.simulation) setSimulationSettings(events.simulation);
      setPhase('pool');
      // Yield once, so React can commit the status line before the expansion below runs
      // without a pause. A zero timeout only gives the browser the chance to paint, it
      // promises none; requestAnimationFrame would never fire in a hidden tab and stop here.
      await nextTick();
      const { pool: rawPool } = await ensurePool();
      // More distinct addresses for a month that repeats none (15.12.2026): the house
      // numbers next to the mapped ones, offered to the same geocoder check and kept
      // only where it confirms a real house — up to the city's own building count.
      const pool = poolWithNeighbours(rawPool);
      const origin = located.base;
      // No fixed ceiling on the month (owner, 14.12.2026): route as many addresses as the month
      // uses, and when it used them all up route more, until it fits or the city has no more.
      let want = ROUTING_START_POINTS;
      // The fixed rides' addresses (28.12.2026), located once on the default lane; their drives are routed
      // against each point set the loop below tries. A failure leaves them where they stood before.
      const realTripsRead = readMonthRealTrips({ ...period, events, cars, form: parsed });
      const real: FixedRealTrips = { read: realTripsRead, cars };
      const fixed = await locateFixedAddresses(fixedRideTexts(events, real), addressLocator);
      if (fixed.stop) console.warn('Fahrten simulieren: fixed-ride addresses not located', fixed.stop, fixed.asked);
      let sourcing: Sourcing | null;
      let outcome: ReturnType<typeof generateFullMonth>;
      let blocked: ReturnType<typeof fullSalaryBlocked> = [];
      for (;;) {
        sourcing = await sourcePoints(pool, origin, want);
        if (!sourcing) return;
        sourcing = await withFixedPlaces(sourcing, events, real, fixed, origin);
        setPhase('generating');
        await nextTick();
        const input = calendarMonthInput({
          ...period, ...(range ? { range } : {}), seed: drawRunSeed(), tenantId: companyId,
          base: { point: origin, source: located.source, label: located.label },
          cars, carIds, drivers, events, sourcing, form: parsed, ...(realTripsRead ? { realTripsRead } : {}),
        });
        blocked = fullSalaryBlocked(input);
        setSalaryBlocked(blocked);
        outcome = generateFullMonth(input);
        if (outcome.ok || outcome.failure.kind !== 'address_pool_too_small' || sourcing.estimate || sourcing.poolDrawnInFull) break;
        // Ask at once for what the refused month says it will use (16.12.2026), not the next step.
        want = routingPointsAfterRefusal(want, outcome.failure.reached);
      }
      if (!outcome.ok) {
        const cityHasNoMore = outcome.failure.kind === 'address_pool_too_small' && sourcing.poolDrawnInFull;
        throw new Error(cityHasNoMore
          ? t('simrides.cal.error.cityTooSmall', { count: String(sourcing.points.length) })
          : t(FULL_MONTH_FAILURE_KEY(outcome.failure, blocked.length > 0, Boolean(range)), FULL_MONTH_FAILURE_VARS(outcome.failure)));
      }
      setCalendarResult(await completeRouteChecks(outcome.result, sourcing.travel, {
        router: createTravelRouteClient({}, 'sim'), storage: typeof window === 'undefined' ? null : window.localStorage,
      }));
      setPhase('ready');
    } catch (err) {
      setError(failureText(err));
      setPhase('idle');
    }
  };

  const uberOrgUuid = uberOrgUuidRead?.read ? uberOrgUuidRead.value : null;
  const naming = { uberOrgUuid };
  const nameBasis: ReportNameBasis | null = useMemo(
    () => (calendarResult ? reportNameBasis(verifyMonth(calendarResult), naming) : null),
    // `naming` is rebuilt every render; its one field is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calendarResult, uberOrgUuid],
  );

  const downloadReport = (build: (result: FullMonthResult) => { fileName: string; payload: Parameters<typeof deliverWorkbookPayload>[0] }) => {
    if (!calendarResult) return;
    try {
      const { fileName, payload } = build(calendarResult);
      deliverWorkbookPayload(payload, fileName);
    } catch (err) {
      setError(failureText(err));
    }
  };

  // 08.12.2026: the workbook comes from the export service as returned, the PDFs
  // are drawn here. A failed service call is the export-failure toast and no file.
  const downloadZip = async () => {
    if (!calendarResult) return;
    setZipNotice(null);
    try {
      const { getStundennachweisBlob } = await import('../utils/stundennachweisPdfExport');
      const { renderMonthlyHoursSummaryPdf } = await import('../utils/hoursSummary/monthlyHoursSummaryPdf');
      const built = await buildFahrtenbuchZip(calendarResult, new Date(), {
        fetchWorkbook: payload => fetchWorkbook(payload),
        renderPdf: getStundennachweisBlob,
        renderSummaryPdf: renderMonthlyHoursSummaryPdf,
      }, {
        companyName: settings?.legal_company_name?.trim() || settings?.company_name?.trim() || '',
        // A blank number stays out of the map: the summary prints a blank cell, never an id.
        personalnummerByDriverId: new Map(drivers.flatMap(d => (d.personalnummer?.trim() ? [[d.id, d.personalnummer.trim()] as [string, string]] : []))),
      }, naming);
      triggerDownload(built.blob, built.fileName);
      setZipNotice({
        withheld: built.set.withheld.map(w => w.driverName),
        realLeftOut: { count: built.set.realLeftOut.length, names: built.set.realLeftOutNames },
        sheets: built.set.sheets.length,
        zoneOk: built.set.browserZoneIsBerlin,
      });
    } catch (err) {
      const failure = err instanceof Error ? err : new Error(String(err));
      reportExportFailure({
        error: failure,
        filename: fahrtenbuchZipFileName(calendarResult),
        retry: failure instanceof ExportServiceError && failure.retryable ? () => { void downloadZip(); } : undefined,
      });
    }
  };

  const busy = phase !== 'idle' && phase !== 'ready';
  const untypedCars = cars.filter(c => carIds.includes(c.id) && !c.fahrzeugtyp?.trim()).length;
  const ready = canWrite && !loadFailed && Boolean(period) && city.trim() !== '' && carIds.length > 0 && drivers.length > 0 && !busy;

  return (
    <div className="grid grid-cols-1 gap-5 font-ui">
      <PageHeader title={t('simrides.title')} description={t('simrides.subtitle')} />
      <Alert tone="caution" icon={FlaskConical} role="note" title={t('simrides.banner.title')}>{t('simrides.banner.body')}</Alert>
      {loadFailed ? <Alert tone="critical" title={t('simrides.error.load')} /> : null}
      {!canWrite ? <Alert tone="neutral">{t('simrides.error.readOnly')}</Alert> : null}

      <Card>
        <CardHeader>
          <CardTitle>{t('simrides.form.title')}</CardTitle>
          <CardDescription>{t('simrides.cal.description')}</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-4">
          <SimulationSettingsPanel settings={simulationSettings} loadFailed={simulationSettingsFailed}
            canEdit={canEditSimulationSettings} saving={savingSimulationSettings}
            suggestedSeed={suggestedSeed} onSave={values => { void saveSettings(values); }} />
          <hr className="m-0 border-0 border-t border-line" />
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label={t('simrides.field.month')} hint={t('simrides.field.monthHint')}>
              <Input type="month" value={monthKey} onChange={e => { setMonthKey(e.target.value); setFromDay(''); setToDay(''); }} disabled={busy} />
            </Field>
            <div className="grid min-w-0 grid-cols-2 gap-3">
              <Field label={t('simrides.field.from')} hint={t('simrides.field.rangeHint')}>
                <NativeSelect value={from} onChange={e => setFromDay(e.target.value)} disabled={busy || !period}>
                  {monthDays.map(day => <option key={day} value={day}>{germanDay(day)}</option>)}
                </NativeSelect>
              </Field>
              <Field label={t('simrides.field.to')}>
                <NativeSelect value={to} onChange={e => setToDay(e.target.value)} disabled={busy || !period}>
                  {monthDays.filter(day => day >= from).map(day => <option key={day} value={day}>{germanDay(day)}</option>)}
                </NativeSelect>
              </Field>
            </div>
            <Field label={t('simrides.field.city')} hint={base ? t('simrides.field.cityHintBase') : t('simrides.field.cityHintCalendar')}>
              <Input value={city} onChange={e => setCity(e.target.value)} disabled={busy} />
            </Field>
          </div>
          <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 border-0 p-0 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4" disabled={busy}>
            <legend className="mb-1 text-[13px] font-medium text-fg-muted">{t('simrides.field.cars')}</legend>
            {cars.length === 0 ? <p className="col-span-full text-sm text-fg-subtle">{t('simrides.noCars')}</p> : null}
            {cars.map(car => (
              <label key={car.id} className="flex min-w-0 cursor-pointer items-start gap-3 text-sm text-fg">
                <input type="checkbox" className={checkboxClass} checked={carIds.includes(car.id)} onChange={() => setCarIds(list => toggled(list, car.id))} />
                <span className="min-w-0 break-words">{car.plate}</span>
              </label>
            ))}
          </fieldset>
          {untypedCars > 0 ? (
            <Alert tone="caution" role="note">
              {tPlural({ one: 'simrides.cars.noType.one', other: 'simrides.cars.noType.other' }, untypedCars)}{' '}
              <Link to="/cars" className="font-medium underline">{t('simrides.cars.noTypeLink')}</Link>
            </Alert>
          ) : null}
          <CalendarSettings form={form} onChange={patch => setForm(current => ({ ...current, ...patch }))}
            disabled={busy} errorField={formError} drivers={drivers.map(driver => ({ id: driver.id, name: driver.name }))} />
          {range ? (
            <Alert tone="neutral" role="note">{t('simrides.cal.range.hoursNote', { from: germanDay(range.from), to: germanDay(range.to) })}</Alert>
          ) : null}
          {routingFailed ? (
            <label className="flex cursor-pointer items-start gap-3 text-sm text-fg">
              <input type="checkbox" className={checkboxClass} checked={allowEstimate} onChange={e => setAllowEstimate(e.target.checked)} disabled={busy} />
              <span>
                {t('simrides.estimate.optIn')}
                <span className="block text-xs text-fg-subtle">{t('simrides.estimate.optInHint')}</span>
              </span>
            </label>
          ) : null}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={generateCalendar} disabled={!ready} loading={busy}>
              <FlaskConical aria-hidden /> {t('simrides.action.generate')}
            </Button>
            {busy ? <p role="status" className="text-sm text-fg-muted">{t(PROGRESS_KEYS[phase], progress)}</p> : null}
          </div>
          {salaryBlocked.map(d => (
            <Alert key={d.id} tone="caution" role="note">{t((runWasRange ? RANGE_SALARY_KEYS : FULL_SALARY_KEYS)[d.reason], { name: d.name })}</Alert>
          ))}
          {crossing.length > 0 ? (
            <Alert tone="caution" role="note">{t('simrides.cal.range.crossing', { names: crossing.join(', ') })}</Alert>
          ) : null}
          {handCrossing.length > 0 ? (
            <Alert tone="caution" role="note">{t('simrides.cal.range.handCrossing', { names: handCrossing.join(', ') })}</Alert>
          ) : null}
          {error ? <Alert tone="critical">{error}</Alert> : null}
        </CardContent>
      </Card>

      {calendarResult ? (
        <CalendarResult result={calendarResult} onDownload={() => downloadReport(r => buildMonthReport(r, undefined, naming))}
          onDownloadOperational={() => downloadReport(buildOperationalReport)}
          onDownloadClosing={() => downloadReport(buildMonthClosing)}
          onDownloadZip={() => { void downloadZip(); }} />
      ) : null}
      {calendarResult && nameBasis && nameBasis !== 'uber' && !(nameBasis === 'org_uuid_missing' && uberOrgUuidRead === null) ? (
        <Alert tone="neutral" role="note">
          {t(nameBasis === 'not_validated' ? 'simrides.cal.fileName.notValidated'
            : uberOrgUuidRead?.read === false ? 'simrides.cal.fileName.orgUuidUnreadable'
              : 'simrides.cal.fileName.orgUuidMissing')}
        </Alert>
      ) : null}
      {calendarResult && zipNotice ? (
        <div className="grid grid-cols-1 gap-3">
          {zipNotice.sheets === 0 ? <Alert tone="caution" role="note">{t('simrides.cal.zip.noSheets')}</Alert> : null}
          {zipNotice.withheld.length > 0 ? (
            <Alert tone="caution" role="note">{t('simrides.cal.zip.withheld', { names: zipNotice.withheld.join(', ') })}</Alert>
          ) : null}
          {zipNotice.realLeftOut.count > 0 ? (
            <Alert tone="caution" role="note">
              {tPlural({ one: 'simrides.cal.zip.realLeftOut.one', other: 'simrides.cal.zip.realLeftOut.other' }, zipNotice.realLeftOut.count, { names: zipNotice.realLeftOut.names.join(', ') })}
            </Alert>
          ) : null}
          {!zipNotice.zoneOk ? <Alert tone="caution" role="note">{t('simrides.cal.zip.zone')}</Alert> : null}
        </div>
      ) : null}
    </div>
  );
}
