import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import { SIMULATED_SHORT_NOTICE } from './marker';
import { rangeLabelDe } from './period';
import type { GeoPoint, PoolAddress, SimShift } from './types';
import {
  SIMULATED_SHEET_FILE_PREFIX,
  SIMULATED_SHEET_NOTICE,
  buildSimulatedStundennachweise,
  simMonthToStoredPlan,
  type SimulatedSheet,
} from './stundennachweisFromSim';
import { buildFahrtenbuchZip, fahrtenbuchZipFileName, summaryOfSet } from './stundennachweisZip';
import { buildMonthReport } from './monthWorkbook';
import { buildMonthlyPlanStundennachweise, formatPlanHours } from '../monthlyPlanStundennachweis';
import { summaryHours } from '../hoursSummary/monthlyHoursSummary';
import { renderMonthlyHoursSummaryPdf } from '../hoursSummary/monthlyHoursSummaryPdf';
import { getStundennachweisBlob } from '../stundennachweisPdfExport';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * One Stundennachweis per driver from the simulated month (brief 08.12.2026).
 * Everything below is invented data. vitest pins TZ=Europe/Berlin, which is the
 * zone the monthly-plan builder reads (the browser's), so these labels are the
 * Berlin wall clock the simulator's moments mean.
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '42651', city: 'Solingen', center: BASE });
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' },
  { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' },
];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS: FullMonthDriver[] = [
  { id: ID_A, name: 'Fahrer Alpha', ...FULL_TIME },
  { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME },
];

function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const r = run();
const GENERATED_AT = new Date('2026-12-08T10:00:00Z');
const set = buildSimulatedStundennachweise(r, GENERATED_AT);

const berlinClock = (ms: number): string => new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).format(new Date(ms));
const berlinDate = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(new Date(ms));
const plannedEnd = (s: SimShift): number => s.plannedEndMs ?? s.endMs;
const withMonth = (patch: Partial<FullMonthResult['month']>): FullMonthResult => ({ ...r, month: { ...r.month, ...patch } });

/** A split duty that starts and ends on one Berlin calendar day, so its row prints both pairs. */
function sameDayDuty(): [SimShift, SimShift] {
  for (const first of r.month.shifts.filter(s => s.part === 1)) {
    const second = r.month.shifts.find(s => s.dutyId === first.dutyId && s.part === 2)!;
    if (berlinDate(first.startMs) === berlinDate(plannedEnd(second))) return [first, second];
  }
  throw new Error('the fixture holds no same-day split duty');
}

describe('1. the mapping: a two-part duty is two blocks, the break is unpaid', () => {
  const [a, b] = sameDayDuty();
  const plan = simMonthToStoredPlan(r);

  it('maps year and month from the provenance and flags the plan simulated', () => {
    expect(plan.year).toBe(2026);
    expect(plan.month).toBe(9);
    expect(plan.simulated).toBe(true);
    expect(plan.blocks).toHaveLength(r.month.shifts.length);
  });

  it('keeps part 1 and part 2 as two blocks that end and start at the planned moments', () => {
    const blocks = plan.blocks.filter(x => x.blockKey === a.id || x.blockKey === b.id);
    expect(blocks).toHaveLength(2);
    const [p1, p2] = blocks.sort((x, y) => x.startsAt.localeCompare(y.startsAt));
    expect(Date.parse(p1.endsAt)).toBe(a.plannedEndMs);
    expect(Date.parse(p2.startsAt)).toBe(a.breakAfter!.endMs);
    expect(p1.spanMinutes + p2.spanMinutes).toBe(Math.round((plannedEnd(a) - a.startMs + plannedEnd(b) - b.startMs) / 60_000));
  });

  it('prints two Von/Bis pairs on that day and pays the planned minutes, not the break', () => {
    const sheet = set.sheets.find(s => s.driverId === a.driver.id)!;
    const row = sheet.exportData.rows.find(x => `${x.date.getFullYear()}-${String(x.date.getMonth() + 1).padStart(2, '0')}-${String(x.date.getDate()).padStart(2, '0')}` === berlinDate(a.startMs))!;
    expect(row.von1).toBe(berlinClock(a.startMs));
    expect(row.bis1).toBe(berlinClock(plannedEnd(a)));
    expect(row.von2).toBe(berlinClock(b.startMs));
    expect(row.bis2).toBe(berlinClock(plannedEnd(b)));
    const paid = (plannedEnd(a) - a.startMs + plannedEnd(b) - b.startMs) / 60_000;
    expect(row.grundlohn).toBe(formatPlanHours(paid));
    expect(paid).toBeLessThan((plannedEnd(b) - a.startMs) / 60_000);
  });
});

describe('2. every sheet says SIMULIERT, in the data and in the name', () => {
  it('flags simulated, replaces the planning notice and prefixes the file name', () => {
    expect(set.sheets.length).toBeGreaterThanOrEqual(2);
    for (const sheet of set.sheets) {
      expect(sheet.exportData.simulated).toBe(true);
      expect(sheet.exportData.planningNotice).toBe(SIMULATED_SHEET_NOTICE);
      expect(sheet.fileName.startsWith(SIMULATED_SHEET_FILE_PREFIX)).toBe(true);
      expect(sheet.fileName.endsWith('_09_2026.pdf')).toBe(true);
    }
    expect(set.sheets.map(s => s.fileName)).toContain('SIMULIERT_Stundennachweis_Fahrer_Alpha_09_2026.pdf');
  });

  it('keeps two drivers of one name apart', () => {
    const twin = run({ drivers: [DRIVERS[0], { ...DRIVERS[1], name: 'Fahrer Alpha' }] });
    const names = buildSimulatedStundennachweise(twin, GENERATED_AT).sheets.map(s => s.fileName);
    expect(new Set(names).size).toBe(names.length);
  });

  it('prints no Euro amount and no Ausgleich', () => {
    for (const sheet of set.sheets) {
      expect(JSON.stringify(sheet.exportData)).not.toMatch(/€|Ausgleich/);
    }
  });
});

/** The PDF as text: jsPDF writes page content uncompressed by default. */
async function pdfText(blob: Blob): Promise<string> {
  return Buffer.from(await blob.arrayBuffer()).toString('latin1');
}
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('3. the PDF carries the notice on every page', () => {
  it('stamps top and bottom of every page', async () => {
    const text = await pdfText(getStundennachweisBlob(set.sheets[0].exportData));
    const pages = count(text, '/Type /Page\n');
    expect(pages).toBeGreaterThanOrEqual(1);
    expect(count(text, SIMULATED_SHORT_NOTICE)).toBe(pages * 2);
  });

  it('control: a sheet not marked simulated carries no stamp', async () => {
    const text = await pdfText(getStundennachweisBlob({ ...set.sheets[0].exportData, simulated: false }));
    expect(count(text, SIMULATED_SHORT_NOTICE)).toBe(0);
  });
});

describe('4. no shift, no sheet; no completed ride, nothing', () => {
  it('a driver with no shift gets no sheet', () => {
    const onlyAlpha = withMonth({ shifts: r.month.shifts.filter(s => s.driver.id === ID_A) });
    expect(r.driverOutcomes.map(o => o.driverId)).toContain(ID_B);
    const out = buildSimulatedStundennachweise(onlyAlpha, GENERATED_AT);
    expect(out.sheets.map(s => s.driverId)).toEqual([ID_A]);
  });

  it('a month with shifts but no completed ride maps to nothing', () => {
    const none = withMonth({ rides: r.month.rides.map(x => ({ ...x, status: 'cancelled' as const })) });
    expect(simMonthToStoredPlan(none).blocks).toEqual([]);
    expect(buildSimulatedStundennachweise(none, GENERATED_AT).sheets).toEqual([]);
  });

  it('a month with no shift at all maps to nothing', () => {
    expect(buildSimulatedStundennachweise(withMonth({ shifts: [] }), GENERATED_AT).sheets).toEqual([]);
  });
});

describe('5. each driver reconciles to the closing’s sheet 3', () => {
  it('Grundlohn plus carry-over equals placedMinutes, and the sheet carries the same figure', () => {
    for (const sheet of set.sheets) {
      const outcome = r.driverOutcomes.find(o => o.driverId === sheet.driverId)!;
      const grundlohn = sheet.exportData.totals.grundlohn;
      expect(sheet.placedMinutes).toBe(outcome.placedMinutes);
      expect(grundlohn + sheet.carryOverMinutes).toBe(outcome.placedMinutes);
    }
  });
});

describe('6. a night duty keeps Lohnart 1500 and 1501 exclusive', () => {
  const [tpl] = r.month.shifts;
  const start = Date.parse('2026-09-15T22:00:00+02:00');
  const night: SimShift = {
    ...tpl, id: 'night-1', dutyId: undefined, part: undefined, breakAfter: undefined, endsAtBase: undefined,
    startMs: start, endMs: start + 300 * 60_000, plannedEndMs: start + 300 * 60_000,
  };
  const sheet = buildSimulatedStundennachweise(withMonth({ shifts: [night] }), GENERATED_AT).sheets[0];
  const day = (iso: string) => sheet.exportData.rows.find(x => x.date.getDate() === Number(iso.slice(8)))!;

  it('22:00 to 03:00 is 1 h of 1500 before midnight and 3 h of 1501 after, never both', () => {
    expect(day('2026-09-15').nachtarbeit).toBe('1,00');
    expect(day('2026-09-15').nachtarbeit04).toBe('');
    expect(day('2026-09-16').nachtarbeit).toBe('');
    expect(day('2026-09-16').nachtarbeit04).toBe('3,00');
    expect(sheet.exportData.totals).toMatchObject({ grundlohn: 300, nachtarbeit: 60, nacht04: 180 });
  });

  it('no day of the month double-counts the two', () => {
    for (const s of set.sheets) {
      for (const row of s.exportData.rows) {
        const worked = Number(row.grundlohn.replace(',', '.')) || 0;
        const n1500 = Number(row.nachtarbeit.replace(',', '.')) || 0;
        const n1501 = Number(row.nachtarbeit04.replace(',', '.')) || 0;
        expect(n1500 + n1501).toBeLessThanOrEqual(worked + 1e-9);
      }
    }
  });
});

describe('7. the module reaches no database, storage or archive', () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const code = (name: string) => readFileSync(join(HERE, name), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  for (const file of ['stundennachweisFromSim.ts', 'stundennachweisZip.ts']) {
    it(`${file} names none of them`, () => {
      expect(code(file)).not.toMatch(/fahrtenbuch_trips|saved_stundennachweise|supabase|storage|stundennachweise-pdfs/i);
    });
  }

  it('the mapping module imports no renderer and no writer', () => {
    expect(code('stundennachweisFromSim.ts')).not.toMatch(/from\s+'(jspdf|xlsx|exceljs|jszip)'/);
  });
});

describe('8. the ZIP: the service’s workbook untouched, one PDF per driver and the hours summary', () => {
  const SERVICE_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 6, 5, 250, 251, 252]);
  const deps = (over: { fail?: boolean } = {}) => {
    const calls = { fetch: 0, pdf: 0 };
    return {
      calls,
      deps: {
        fetchWorkbook: async () => {
          calls.fetch++;
          if (over.fail) throw new Error('service down');
          return new Blob([SERVICE_BYTES]);
        },
        renderPdf: (data: { driver: { name: string } }) => { calls.pdf++; return new Blob([`pdf ${data.driver.name}`]); },
        renderSummaryPdf: () => new Blob(['summary']),
      },
    };
  };

  it('holds 1 xlsx and N pdf, and the xlsx entry is exactly what the service returned', async () => {
    const { deps: d, calls } = deps();
    const built = await buildFahrtenbuchZip(r, GENERATED_AT, d);
    expect(built.fileName).toBe(fahrtenbuchZipFileName(r));
    expect(built.fileName).toBe('SIMULIERT_Fahrtenbuch_und_Stundennachweise_2026-09_4242.zip');
    const zip = await JSZip.loadAsync(await built.blob.arrayBuffer());
    const names = Object.keys(zip.files);
    expect(names.filter(n => n.endsWith('.xlsx'))).toEqual([buildMonthReport(r).fileName]);
    expect(names.filter(n => n.endsWith('.pdf'))).toHaveLength(set.sheets.length + 1);
    expect(names).toContain('SIMULIERT_Monatsuebersicht_Arbeitsstunden_2026-09_4242.pdf');
    expect(calls.pdf).toBe(set.sheets.length);
    const xlsx = await zip.file(buildMonthReport(r).fileName)!.async('uint8array');
    expect(Array.from(xlsx)).toEqual(Array.from(SERVICE_BYTES));
  });

  it('a failed service call yields no zip and draws no pdf', async () => {
    const { deps: d, calls } = deps({ fail: true });
    await expect(buildFahrtenbuchZip(r, GENERATED_AT, d)).rejects.toThrow('service down');
    expect(calls.pdf).toBe(0);
  });
});

describe('9. real rides count in the hours (brief 27.12.2026, part 2)', () => {
  // A and B work Monday to Friday, so Saturday 05.09 and Sunday 06.09 hold no simulated duty of theirs. C has no
  // simulated duty at all. Summer time: a Berlin wall clock is UTC + 2.
  const ID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const READER_DRIVERS = [...DRIVERS.map(d => ({ id: d.id, name: d.name })), { id: ID_C, name: 'Fahrer Gamma' }];
  const at = (wall: string): string => new Date(`${wall.replace(' ', 'T')}+02:00`).toISOString();
  const tripRow = (id: string, driverId: string | null, from: string | null, to: string | null, over: Partial<RealTripRow> = {}): RealTripRow => ({
    id, import_id: 'import-invented', trip_date: (from ?? to ?? '2026-09-05').slice(0, 10),
    start_at: from === null ? null : at(from), end_at: to === null ? null : at(to),
    start_time: from?.slice(11, 16) ?? null, end_time: to?.slice(11, 16) ?? null,
    original_driver_id: driverId, original_driver_name: READER_DRIVERS.find(d => d.id === driverId)?.name ?? 'Unbekannt Muster',
    car_identifier: 'XX-TB1', route_start: 'Testweg 1, 42651 Solingen', route_end: 'Testweg 9, 42651 Solingen',
    price_amount: '12.40', tip_amount: '0.00', cash_amount: '12.40', online_amount: '0.00', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: `invented:${id}`, is_simulated: false,
    ...over,
  });
  const withReal = (base: FullMonthResult, rows: RealTripRow[]): FullMonthResult => ({
    ...base,
    realTrips: readRealTrips({ year: 2026, month: 9, rows, drivers: READER_DRIVERS, timeZone: 'Europe/Berlin', operatingDayStartHour: 4 }),
  });
  const CONTEXT = { companyName: 'Demo Taxi GmbH', personalnummerByDriverId: new Map<string, string>() };
  const isoOf = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const rowOn = (sheet: SimulatedSheet, iso: string) => sheet.exportData.rows.find(x => isoOf(x.date) === iso)!;
  const sheetOf = (out: ReturnType<typeof buildSimulatedStundennachweise>, id: string) => out.sheets.find(s => s.driverId === id)!;

  it('the fixture: neither A nor B has a simulated duty on 05.09 or 06.09', () => {
    const weekend = r.month.shifts.filter(s => ['2026-09-05', '2026-09-06'].includes(berlinDate(s.startMs)));
    expect(weekend).toEqual([]);
  });

  it('a driver with one real ride only gets a sheet: 10:04:45 to 10:27:08 is 10:04 to 10:27 and 23 minutes', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [tripRow('c1', ID_C, '2026-09-05 10:04:45', '2026-09-05 10:27:08')]), GENERATED_AT);
    const c = sheetOf(out, ID_C);
    expect(c.driverName).toBe('Fahrer Gamma');
    expect([rowOn(c, '2026-09-05').von1, rowOn(c, '2026-09-05').bis1, rowOn(c, '2026-09-05').grundlohn]).toEqual(['10:04', '10:27', formatPlanHours(23)]);
    expect(c.exportData.totals.grundlohn).toBe(23);
    expect([c.placedMinutes, c.importedMinutes, c.importedDays]).toEqual([0, 23, ['2026-09-05']]);
    expect(c.exportData.importedDayLines).toEqual(['Zeiten vom 05.09.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft']);
    expect(c.exportData.simulated).toBe(true);
    expect(c.exportData.planningNotice).toBe(SIMULATED_SHEET_NOTICE);
    expect(c.fileName.startsWith(SIMULATED_SHEET_FILE_PREFIX)).toBe(true);
    expect(out.sheets.map(s => s.driverId).sort()).toEqual([ID_A, ID_B, ID_C].sort());
  });

  it('a chosen day that holds nothing but real rides gives their drivers a sheet, where there was none', () => {
    const range = { from: '2026-09-05', to: '2026-09-05' };
    const onlyReal = { ...withMonth({ shifts: [], rides: [] }), provenance: { ...r.provenance, range } };
    expect(buildSimulatedStundennachweise(onlyReal, GENERATED_AT).sheets).toEqual([]);
    const out = buildSimulatedStundennachweise(withReal(onlyReal, [
      tripRow('a1', ID_A, '2026-09-05 08:00:00', '2026-09-05 08:30:00'),
      tripRow('c1', ID_C, '2026-09-05 09:00:00', '2026-09-05 09:12:00'),
    ]), GENERATED_AT);
    expect(out.sheets.map(s => [s.driverName, s.exportData.totals.grundlohn])).toEqual([['Fahrer Alpha', 30], ['Fahrer Gamma', 12]]);
    expect(out.sheets[0].exportData.rows.map(x => isoOf(x.date))).toEqual(['2026-09-05']);
    expect(out.sheets[0].exportData.planningNotice).toBe(`${SIMULATED_SHEET_NOTICE} · ${rangeLabelDe(range)}`);
  });

  it('simulated days and one real day stand in one sheet; the summary holds the sum and names the real day', () => {
    const real = withReal(r, [
      tripRow('a1', ID_A, '2026-09-05 10:00:20', '2026-09-05 10:24:59'),
      tripRow('a2', ID_A, '2026-09-05 11:30:00', '2026-09-05 11:42:00'),
    ]);
    const before = set.sheets.find(s => s.driverId === ID_A)!;
    const out = buildSimulatedStundennachweise(real, GENERATED_AT);
    const a = sheetOf(out, ID_A);
    expect(rowOn(a, '2026-09-05')).toMatchObject({ von1: '10:00', bis1: '11:42', grundlohn: formatPlanHours(102) });
    expect(a.exportData.totals.grundlohn).toBe(before.exportData.totals.grundlohn + 102);
    expect(a.placedMinutes).toBe(before.placedMinutes);
    expect(a.importedMinutes).toBe(102);
    for (const day of a.exportData.rows.filter(x => isoOf(x.date) !== '2026-09-05')) {
      expect(day).toEqual(before.exportData.rows.find(x => isoOf(x.date) === isoOf(day.date)));
    }
    const summary = summaryOfSet(real, out, GENERATED_AT, CONTEXT);
    const rowA = summary.rows.find(x => x.driverId === ID_A)!;
    expect(rowA.cells[3]).toBe(summaryHours(before.exportData.totals.grundlohn + 102));
    expect(summary.importedLines).toEqual(['Fahrer Alpha: Zeiten vom 05.09.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft']);
  });

  it('a gap of 91 minutes starts a second block: two pairs on the row, the gap unpaid', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [
      tripRow('c1', ID_C, '2026-09-05 08:00:00', '2026-09-05 09:00:00'),
      tripRow('c2', ID_C, '2026-09-05 10:31:00', '2026-09-05 10:49:00'),
    ]), GENERATED_AT);
    const row = rowOn(sheetOf(out, ID_C), '2026-09-05');
    expect([row.von1, row.bis1, row.von2, row.bis2, row.grundlohn]).toEqual(['08:00', '09:00', '10:31', '10:49', formatPlanHours(78)]);
  });

  it('a cancelled ride and a ride of no known driver count nowhere, and are named in the summary and for the screen', () => {
    const real = withReal(r, [
      tripRow('x1', ID_C, '2026-09-05 08:00:00', '2026-09-05 08:20:00', { is_canceled: true, trip_status: 'cancelled' }),
      tripRow('x2', null, '2026-09-05 09:00:00', '2026-09-05 09:20:00'),
    ]);
    const out = buildSimulatedStundennachweise(real, GENERATED_AT);
    expect(out.sheets.map(s => s.driverId)).not.toContain(ID_C);
    expect(out.realLeftOut.map(l => [l.tripId, l.reason]).sort()).toEqual([['x1', 'cancelled'], ['x2', 'unknown_driver']]);
    expect(out.realLeftOutNames).toEqual(['„Unbekannt Muster“', 'Fahrer Gamma']);
    const summary = summaryOfSet(real, out, GENERATED_AT, CONTEXT);
    expect(summary.notIncluded).toEqual([
      'Nicht enthalten: echte Fahrten von „Unbekannt Muster“ – 1 ohne sicher bekannten Fahrer (05.09.2026).',
      'Nicht enthalten: echte Fahrten von Fahrer Gamma – 1 storniert (05.09.2026).',
    ]);
  });

  it('a block of 0 minutes once the seconds are cut is left out and named, and never withholds the sheet', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [
      tripRow('z1', ID_A, '2026-09-05 10:04:10', '2026-09-05 10:04:50'),
      tripRow('z2', ID_A, '2026-09-06 12:30:00', '2026-09-06 12:10:00'),
    ]), GENERATED_AT);
    expect(out.withheld).toEqual([]);
    expect(sheetOf(out, ID_A).importedMinutes).toBe(0);
    expect(out.realLeftOut.map(l => [l.tripId, l.reason]).sort()).toEqual([['z1', 'no_usable_times'], ['z2', 'no_usable_times']]);
  });

  it('a night duty over 04:00 keeps its 30-minute gap: one block, both operating days named (review 3)', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [
      tripRow('n1', ID_C, '2026-09-05 22:00:00', '2026-09-06 03:55:00'),
      tripRow('n2', ID_C, '2026-09-06 04:25:00', '2026-09-06 05:00:00'),
    ]), GENERATED_AT);
    const c = sheetOf(out, ID_C);
    expect([c.importedMinutes, c.importedDays]).toEqual([420, ['2026-09-05', '2026-09-06']]);
    expect([rowOn(c, '2026-09-06').von1, rowOn(c, '2026-09-06').bis1]).toEqual(['00:00', '05:00']);
    expect(c.exportData.importedDayLines).toEqual([
      'Zeiten vom 05.09.2026 und 06.09.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft',
    ]);
  });

  it('a driver known by id only, with an empty stored name, is named "ohne Namen", never by the id (review 3)', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [
      tripRow('e1', ID_C, '2026-09-05 10:00:00', '2026-09-05 10:30:00', { original_driver_name: '' }),
    ]), GENERATED_AT);
    expect(sheetOf(out, ID_C).driverName).toBe('ohne Namen');
    expect(JSON.stringify(out.sheets.map(s => [s.driverName, s.fileName]))).not.toContain(ID_C);
  });

  it('a ride after midnight before 04:00 belongs to the evening before: one block, the hours on both calendar rows', () => {
    const out = buildSimulatedStundennachweise(withReal(r, [
      tripRow('n1', ID_C, '2026-09-05 23:30:00', '2026-09-05 23:50:00'),
      tripRow('n2', ID_C, '2026-09-06 01:10:30', '2026-09-06 01:30:59', { trip_date: '2026-09-06' }),
    ]), GENERATED_AT);
    const c = sheetOf(out, ID_C);
    expect(c.importedDays).toEqual(['2026-09-05']);
    expect(c.importedMinutes).toBe(120);
    expect([rowOn(c, '2026-09-05').von1, rowOn(c, '2026-09-05').bis1, rowOn(c, '2026-09-05').grundlohn]).toEqual(['23:30', '24:00', formatPlanHours(30)]);
    expect([rowOn(c, '2026-09-06').von1, rowOn(c, '2026-09-06').bis1, rowOn(c, '2026-09-06').grundlohn]).toEqual(['00:00', '01:30', formatPlanHours(90)]);
    expect(c.exportData.totals.grundlohn).toBe(120);
    expect(c.exportData.importedDayLines).toEqual(['Zeiten vom 05.09.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft']);
  });

  it('the summary\'s Summe is the sum of its rows, the real minutes included', () => {
    const real = withReal(r, [
      tripRow('a1', ID_A, '2026-09-05 10:00:00', '2026-09-05 10:30:00'),
      tripRow('c1', ID_C, '2026-09-06 09:00:00', '2026-09-06 09:48:00'),
    ]);
    const out = buildSimulatedStundennachweise(real, GENERATED_AT);
    const summary = summaryOfSet(real, out, GENERATED_AT, CONTEXT);
    expect(summary.rows).toHaveLength(out.sheets.length);
    const minutes = out.sheets.reduce((sum, s) => sum + s.sheet.totals.grundlohn, 0);
    expect(summary.summe[3]).toBe(summaryHours(minutes));
    expect(minutes).toBe(set.sheets.reduce((sum, s) => sum + s.sheet.totals.grundlohn, 0) + 30 + 48);
    for (const row of summary.rows) {
      expect(row.cells[3]).toBe(summaryHours(out.sheets.find(s => s.driverId === row.driverId)!.sheet.totals.grundlohn));
    }
  });

  it('the sheet\'s PDF and the summary\'s PDF print the IMPORTIERT line', async () => {
    const real = withReal(r, [tripRow('c1', ID_C, '2026-09-05 10:00:00', '2026-09-05 10:30:00')]);
    const out = buildSimulatedStundennachweise(real, GENERATED_AT);
    // A PDF string escapes its parentheses.
    const line = 'Zeiten vom 05.09.2026 aus echten Fahrten \\(IMPORTIERT\\), erste Abfahrt bis letzte Ankunft';
    expect(await pdfText(getStundennachweisBlob(sheetOf(out, ID_C).exportData))).toContain(line);
    const summaryText = await pdfText(renderMonthlyHoursSummaryPdf(summaryOfSet(real, out, GENERATED_AT, CONTEXT)));
    expect(summaryText).toContain('Fahrer Gamma: Zeiten vom 05.09.2026');
  });

  it('control: a sheet and a summary without real days print no such line', async () => {
    expect(await pdfText(getStundennachweisBlob(set.sheets[0].exportData))).not.toContain('aus echten Fahrten');
    expect(await pdfText(renderMonthlyHoursSummaryPdf(summaryOfSet(r, set, GENERATED_AT, CONTEXT)))).not.toContain('aus echten Fahrten');
  });

  it('a month without real rides: every sheet is the builder\'s own, exactly as before, and the summary adds nothing', () => {
    const builder = buildMonthlyPlanStundennachweise(simMonthToStoredPlan(r), { generatedAt: GENERATED_AT });
    const exportable = builder.drivers.filter(d => d.exportable);
    expect(set.sheets.map(s => s.exportData)).toEqual(exportable.map(d => ({
      ...d.exportData, rows: d.exportData.rows, simulated: true, planningNotice: SIMULATED_SHEET_NOTICE,
    })));
    for (const sheet of set.sheets) {
      expect(Object.keys(sheet.exportData)).not.toContain('importedDayLines');
      expect([sheet.importedMinutes, sheet.importedDays]).toEqual([0, []]);
    }
    expect([set.realLeftOut, set.realLeftOutLines, set.realLeftOutNames]).toEqual([[], [], []]);
    const summary = summaryOfSet(r, set, GENERATED_AT, CONTEXT);
    expect(summary.importedLines).toEqual([]);
    expect(summary.notIncluded).toEqual(set.withheld.map(w => `Nicht enthalten: ${w.driverName} – ${w.reasons.join(' ') || 'Die Zahlen sind unvollständig.'}`));
    expect(buildSimulatedStundennachweise({ ...r, realTrips: null }, GENERATED_AT)).toEqual(set);
  });
});
