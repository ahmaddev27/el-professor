/**
 * Protected trips (geschützte Fahrten) at the Arbeitsstunden wizard's two export
 * call sites, rendered on a scripted Supabase client with a faked storage
 * download and a faked file writer:
 *
 *  - the saved-plan download (`downloadSavedPlan` → `reExportFahrtenbuchFromSavedPlan`),
 *    clicked in the wizard's month step as an operator does;
 *  - the live export (`handleExportFahrtenbuch`), called through the free-window
 *    view's `exportTriggerRef` as the wizard's download button calls it, once with
 *    the stored file (the cell-level path) and once without it (the json fallback).
 *
 * Rule preserved (owner, 06.12.2026, PR 2 defaults 6 and 8): a protected trip is
 * carried, not planned. A plan that would move or reassign one writes no file,
 * saved or live, and no export patches a protected trip's row: it is written
 * exactly as imported.
 *
 * How the live tests reach the guards. The movers never put a protected trip in
 * `shiftMap`, so the view is given a plan made from the trips as they were before
 * the note referred to one (no stamp) and, as `originalTrips`, the same trips
 * stamped: the plan moves t1 and t2, and t1 is protected. The live export's
 * guards are layered (plan check, then `keepRow`, then the cell check), so a
 * test of an inner wall passes over the outer ones through a switch on the
 * helper module (`fake.planCheck`, `fake.cellReadsChanged`); every switch is
 * named in its test.
 *
 * Mutation controls (review findings F2 and F3 of PR #459), each run by hand;
 * the named test fails:
 *  - drop `assertPlanSparesProtectedTrips(..., 'saved')` from
 *    `reExportFahrtenbuchFromSavedPlan` → "a saved plan that moves a protected
 *    trip writes no file and never reads the stored one"
 *  - drop the `ProtectedTripPlanError` branch of `downloadSavedPlan`'s catch
 *    → the same test (the operator reads "Download fehlgeschlagen" instead)
 *  - drop `assertPlanSparesProtectedTrips(..., 'live')` (with its try/catch) from
 *    `handleExportFahrtenbuch` → "the live plan check refuses …" (both cases)
 *  - `const keepRow = false;` → "the stored file's protected row is written
 *    cell for cell as imported"
 *  - drop `&& !keepRow` from the patch condition `if (s && !keepRow)` → the same
 *    test, by the cell check's refusal (no file is written)
 *  - drop the `changedProtectedCellCount > 0` refusal → "a protected cell that
 *    reads as changed refuses the file"
 *  - drop `if (isProtectedRide(trip)) return row;` from the json fallback
 *    → "without the stored file, the protected row is written as stored"
 */
import { createElement, type MutableRefObject } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import * as XLSX from 'xlsx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import { de } from '../i18n/de';
import type { FakeCall } from '../test-utils/fakeSupabase';

const fake = vi.hoisted(() => ({
  /** Trips as `fahrtenbuch_trips` answers them: no stamp, the loader adds it. */
  trips: [] as unknown[],
  links: [] as unknown[],
  savedPlans: [] as unknown[],
  /** The stored file's bytes; null answers the download with an error. */
  storedFile: null as ArrayBuffer | null,
  downloads: [] as string[],
  written: [] as Array<{ wb: unknown; fileName: string }>,
  alerts: [] as string[],
  /** Off: the plan check passes everything (to reach the walls behind it). */
  planCheck: true,
  /** On: every protected cell reads as changed (to reach the refusal behind `keepRow`). */
  cellReadsChanged: false,
}));

vi.mock('../lib/supabase', async () => {
  const { createFakeSupabase: make } = await import('../test-utils/fakeSupabase');
  const { client } = make(call => answer(call));
  return {
    supabase: {
      ...client,
      storage: {
        from: (bucket: string) => ({
          download: async (path: string) => {
            fake.downloads.push(`${bucket}/${path}`);
            return fake.storedFile
              ? { data: new Blob([fake.storedFile]), error: null }
              : { data: null, error: { message: 'Object not found' } };
          },
        }),
      },
    },
  };
});
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }));
vi.mock('../contexts/SuperAdminContext', () => ({ useSuperAdmin: () => ({ effectiveCompanyId: 'c-1' }) }));
vi.mock('../utils/simulatedRides/marker', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/simulatedRides/marker')>()),
  writeMarkedWorkbook: (wb: unknown, fileName: string) => { fake.written.push({ wb, fileName }); },
}));
vi.mock('xlsx', async importOriginal => {
  const real = await importOriginal<typeof import('xlsx')>();
  return {
    ...real,
    writeFile: (wb: unknown, fileName: string) => { fake.written.push({ wb, fileName }); },
  };
});
vi.mock('../utils/historicalProtectedTrips', async importOriginal => {
  const real = await importOriginal<typeof import('../utils/historicalProtectedTrips')>();
  return {
    ...real,
    assertPlanSparesProtectedTrips: (...args: Parameters<typeof real.assertPlanSparesProtectedTrips>) => {
      if (fake.planCheck) real.assertPlanSparesProtectedTrips(...args);
    },
    protectedCellUnchanged: (...args: Parameters<typeof real.protectedCellUnchanged>) =>
      !fake.cellReadsChanged && real.protectedCellUnchanged(...args),
  };
});
vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0));
vi.stubGlobal('alert', (message: string) => { fake.alerts.push(message); });

import { buildVehicleBlocksForHistoricalWorkingHours } from '../utils/historicalWorkingHoursCleanEngine';
import HistoricalWorkingHoursWizard, {
  InhaberFreeWindowSearchView,
  runInhaberFreeWindowSearch,
} from './HistoricalWorkingHoursWizard';

const MONTH = 3;
const YEAR = 2026;
const COLUMNS = ['Datum der Fahrt', 'Fahrername', 'Kennzeichen', 'Uhrzeit des Fahrtbeginns', 'Uhrzeit des Fahrtendes', 'Fahrpreis'] as const;

/** An invented ride; row `n` of the stored file holds trip `tn`. */
function ride(id: string, vehicle: string, date: string, start: string, end: string, driverId: string): FahrtenbuchTrip {
  const name = `Fahrer ${driverId}`;
  return {
    id,
    company_id: 'c-1',
    import_id: 'imp-1',
    trip_date: date,
    start_time: start,
    end_time: end,
    duration_minutes: null,
    original_driver_id: driverId,
    original_driver_name: name,
    assigned_driver_id: driverId,
    assigned_driver_name: name,
    car_id: null,
    car_identifier: vehicle,
    raw_data_json: {
      'Datum der Fahrt': date,
      Fahrername: name,
      Kennzeichen: vehicle,
      'Uhrzeit des Fahrtbeginns': `${date} ${start}`,
      'Uhrzeit des Fahrtendes': `${date} ${end}`,
      Fahrpreis: 12.5,
    },
    is_canceled: false,
    source_row_index: Number(id.replace(/\D/g, '')),
  } as unknown as FahrtenbuchTrip;
}

const TRIPS = [
  // t1 is protected (a note of d5 refers to it); t2 is an ordinary ride of the same driver.
  ride('t1', 'V-1', '2026-03-12', '08:00:00', '09:00:00', 'd5'),
  ride('t2', 'V-2', '2026-03-13', '08:00:00', '09:00:00', 'd5'),
];
/** The trips as the loader hands them on: t1 stamped with its original driver. */
const STAMPED = TRIPS.map(t => (t.id === 't1' ? { ...t, protectedOriginalDriverId: 'd5' } : t));

/** The stored Fahrtenbuch: a header row, then one row per trip in `source_row_index` order. */
function storedFile(): ArrayBuffer {
  const rows = TRIPS.map(t => COLUMNS.map(c => (t.raw_data_json as Record<string, unknown>)[c]));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[...COLUMNS], ...rows]), 'Fahrten');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

/** The stored file's sheet as the wizard reads it. */
function storedSheet(): XLSX.WorkSheet {
  const wb = XLSX.read(new Uint8Array(storedFile()), { type: 'array', cellStyles: false, raw: true });
  return wb.Sheets[wb.SheetNames[0]];
}

/** The cells of the row whose Kennzeichen (column C) is `vehicle`. */
function rowOf(ws: XLSX.WorkSheet, vehicle: string): XLSX.CellObject[] {
  const range = XLSX.utils.decode_range(ws['!ref']!);
  for (let r = 1; r <= range.e.r; r++) {
    if (ws[XLSX.utils.encode_cell({ r, c: 2 })]?.v === vehicle) {
      return COLUMNS.map((_, c) => ws[XLSX.utils.encode_cell({ r, c })]);
    }
  }
  throw new Error(`no row for ${vehicle}`);
}

const writtenSheet = (): XLSX.WorkSheet => {
  expect(fake.written).toHaveLength(1);
  const wb = fake.written[0].wb as XLSX.WorkBook;
  return wb.Sheets[wb.SheetNames[0]];
};

function answer(call: FakeCall): { data: unknown; error: unknown } {
  switch (call.table) {
    case 'fahrtenbuch_trips':
      return { data: fake.trips, error: null };
    case 'driver_note_trips':
      return { data: fake.links, error: null };
    case 'historical_wh_saved_plans':
      return { data: fake.savedPlans, error: null };
    default:
      return { data: [], error: null };
  }
}

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}

function config(driverId: string, isOwner = false) {
  return {
    driverId, driverName: `Fahrer ${driverId}`, personalnummer: null, isOwner, included: true,
    hourlyCents: 1300, minSalaryCents: null, maxSalaryCents: null,
    targetBaseH: 100, targetNacht25H: 0, targetNacht40H: 0, targetSundayH: 0, targetHolidayH: 0, hinweis: '',
  };
}

function driverRow(driverId: string, isOwner = false) {
  return {
    id: driverId, name: `Fahrer ${driverId}`, personalnummer: null,
    employment_type: isOwner ? 'company_owner' : 'minijob',
    planning_hourly_rate: 13, planning_min_salary: null, planning_max_salary: null,
  };
}

beforeEach(() => {
  fake.trips = TRIPS;
  fake.links = [{
    id: 'l-t1', trip_id: 't1', note_id: 'n-1',
    note: { note_type: 'arbeitszeit', driver_id: 'd5', verification_status: 'verified' },
  }];
  fake.savedPlans = [];
  fake.storedFile = storedFile();
  fake.downloads.length = 0;
  fake.written.length = 0;
  fake.alerts.length = 0;
  fake.planCheck = true;
  fake.cellReadsChanged = false;
});

// ── The saved-plan download ──────────────────────────────────────────────────

/** A plan saved before the note referred to t1: it moves t1 to the owner. */
function savedPlan() {
  const startMs = new Date(2026, 2, 12, 14, 0).getTime();
  return {
    id: 'plan-1', month: MONTH, year: YEAR, original_file_name: 'maerz.xlsx', saved_at: '2026-04-01T08:00:00Z',
    export_ready: true, export_block_reason: null,
    shift_map_json: [['t1', {
      newStartMs: startMs, newEndMs: startMs + 3_600_000, newDriver: 'Fahrer own',
      auftragEingangMs: null, auftragUebermittlungMs: null, geplanteAbholzeitMs: null,
    }]],
    note_reassignments_json: [], boundary_rows_json: [], driver_configs_json: [config('own', true)],
    driver_hour_summary_json: [], storage_path: 'c-1/maerz.xlsx', source_columns_json: null,
    source_sheet_name: null, mode: 'auto', import_id: 'imp-1',
  };
}

async function downloadSavedPlan() {
  let root!: ReactTestRenderer;
  await act(async () => { root = create(createElement(HistoricalWorkingHoursWizard, { onBack: () => {} })); });
  await settle();
  const label = de['hwh.downloadFahrtenbuch'];
  const buttons = root.root.findAll(n => n.type === 'button' && textOf(n).trim() === label);
  expect(buttons, `button "${label}"`).toHaveLength(1);
  await act(async () => { await buttons[0].props.onClick(); });
  await settle();
}

describe('the saved-plan download refuses a plan that moves a protected trip', () => {
  it('a saved plan that moves a protected trip writes no file and never reads the stored one', async () => {
    fake.savedPlans = [savedPlan()];
    await downloadSavedPlan();
    // The test's translator leaves the placeholders, so the template is what shows.
    expect(fake.alerts).toEqual([de['engine.hwh.protected.savedPlanRefused']]);
    expect(fake.downloads).toEqual([]);
    expect(fake.written).toEqual([]);
  });

  it('control: without the link the same saved plan downloads and writes its file', async () => {
    fake.links = [];
    fake.savedPlans = [savedPlan()];
    await downloadSavedPlan();
    expect(fake.alerts).toEqual([]);
    expect(fake.downloads).toEqual(['fahrtenbuch-files/c-1/maerz.xlsx']);
    expect(rowOf(writtenSheet(), 'V-1')[1].v).toBe('Fahrer own');
  });
});

// ── The live export ──────────────────────────────────────────────────────────

/**
 * Renders the free-window view on a plan made from the unstamped trips (it moves
 * t1 and t2 to the owner), with the stamped trips as `originalTrips`, and returns
 * the plan and the export the wizard's download button calls.
 */
async function renderLiveExport(storagePath: string | null) {
  const phase1 = buildVehicleBlocksForHistoricalWorkingHours(TRIPS);
  const blockOf = (tripId: string) => phase1.blocks.find(b => b.rides.some(r => r.tripId === tripId))!;
  const fws = runInhaberFreeWindowSearch([], [], [blockOf('t1'), blockOf('t2')], phase1.blocks, [], MONTH, YEAR);
  const exportTriggerRef: MutableRefObject<(() => void) | null> = { current: null };
  let moved: string[] = [];
  const drivers = ['own', 'd5'];
  await act(async () => {
    create(createElement(InhaberFreeWindowSearchView, {
      fwsResult: fws,
      month: MONTH,
      year: YEAR,
      onBack: () => {},
      onRecompute: () => {},
      originalTrips: STAMPED,
      inhaberName: 'Inhaber',
      sourceSheetName: null,
      sourceColumnsJson: null,
      storagePath,
      originalFileName: 'maerz.xlsx',
      driverConfigs: drivers.map(d => config(d, d === 'own')),
      allDrivers: drivers.map(d => driverRow(d, d === 'own')),
      driverNotesMap: new Map(),
      simplified: true,
      autoApply: true,
      onPlanDataReady: data => { moved = data.shiftMapJson.map(([id]) => id); },
      exportTriggerRef,
    }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await settle();
  expect(exportTriggerRef.current).not.toBeNull();
  const runExport = async () => {
    await act(async () => { await (exportTriggerRef.current as () => Promise<void>)(); });
  };
  return { moved, runExport };
}

describe('the live export never changes a protected trip', () => {
  it('the plan moves both rides (the setup the tests below rely on)', async () => {
    const { moved } = await renderLiveExport(null);
    expect([...moved].sort()).toEqual(['t1', 't2']);
  });

  for (const storagePath of ['c-1/maerz.xlsx', null]) {
    it(`the live plan check refuses a plan that moves a protected trip, ${storagePath ? 'before the stored file is read' : 'without a stored file'}`, async () => {
      const { runExport } = await renderLiveExport(storagePath);
      await runExport();
      expect(fake.alerts).toEqual([de['engine.hwh.protected.planRefused']]);
      expect(fake.downloads).toEqual([]);
      expect(fake.written).toEqual([]);
    });
  }

  it('the stored file’s protected row is written cell for cell as imported (plan check passed over)', async () => {
    fake.planCheck = false;
    const { runExport } = await renderLiveExport('c-1/maerz.xlsx');
    await runExport();
    expect(fake.alerts).toEqual([]);
    expect(fake.downloads).toEqual(['fahrtenbuch-files/c-1/maerz.xlsx']);
    const written = writtenSheet();
    // Every property of every cell: type, raw value and formatted text.
    expect(rowOf(written, 'V-1')).toEqual(rowOf(storedSheet(), 'V-1'));
    // Control: the ordinary ride the same plan moves is patched.
    expect(rowOf(written, 'V-2')[1].v).toBe('Fahrer own');
    expect(rowOf(storedSheet(), 'V-2')[1].v).toBe('Fahrer d5');
  });

  it('a protected cell that reads as changed refuses the file (plan check passed over, cell check reads a change)', async () => {
    fake.planCheck = false;
    fake.cellReadsChanged = true;
    const { runExport } = await renderLiveExport('c-1/maerz.xlsx');
    await runExport();
    // The template carries the placeholder; one row of six cells.
    expect(fake.alerts).toEqual([de['hwh.protected.exportRefused']]);
    expect(fake.written).toEqual([]);
  });

  it('without the stored file, the protected row is written as stored (plan check passed over)', async () => {
    fake.planCheck = false;
    fake.storedFile = null;
    const { runExport } = await renderLiveExport(null);
    await runExport();
    expect(fake.alerts).toEqual([]);
    expect(fake.downloads).toEqual([]);
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(writtenSheet());
    const byVehicle = new Map(rows.map(r => [r.Kennzeichen, r]));
    expect(byVehicle.get('V-1')).toEqual(TRIPS[0].raw_data_json);
    // Control: the ordinary ride the same plan moves is patched.
    expect(byVehicle.get('V-2')!.Fahrername).toBe('Fahrer own');
  });
});
