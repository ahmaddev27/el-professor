import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips } from './realTrips';
import { SIMULATED_SHORT_NOTICE } from './marker';
import type { GeoPoint, PoolAddress, SimShift } from './types';
import {
  SIMULATED_SHEET_FILE_PREFIX,
  SIMULATED_SHEET_NOTICE,
  buildSimulatedStundennachweise,
  simMonthToStoredPlan,
} from './stundennachweisFromSim';
import { buildFahrtenbuchZip, fahrtenbuchZipFileName } from './stundennachweisZip';
import { buildMonthReport } from './monthWorkbook';
import { formatPlanHours } from '../monthlyPlanStundennachweis';
import { getStundennachweisBlob } from '../stundennachweisPdfExport';

/**
 * One Stundennachweis per driver from the simulated month (brief 08.12.2026).
 * Everything below is invented data. vitest pins TZ=Europe/Berlin, which is the
 * zone the monthly-plan builder reads (the browser's), so these labels are the
 * Berlin wall clock the simulator's moments mean.
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 42651 Solingen, Deutschland`,
  lat: 51.1 + Math.floor(i / 8) * 0.0055,
  lon: 7.0 + (i % 8) * 0.0085,
}));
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

  it('22:00 to 03:00 is 2 h of 1500 before midnight and 3 h of 1501 after, never both', () => {
    expect(day('2026-09-15').nachtarbeit).toBe('2,00');
    expect(day('2026-09-15').nachtarbeit04).toBe('');
    expect(day('2026-09-16').nachtarbeit).toBe('');
    expect(day('2026-09-16').nachtarbeit04).toBe('3,00');
    expect(sheet.exportData.totals).toMatchObject({ grundlohn: 300, nachtarbeit: 120, nacht04: 180 });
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
