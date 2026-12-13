import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toCents } from '../src/utils/money';
import { generateFullMonth } from '../src/utils/simulatedRides/fullMonth';
import { noRealTrips } from '../src/utils/simulatedRides/realTrips';
import { verifyMonth } from '../src/utils/simulatedRides/monthVerification';
import { buildMonthReport } from '../src/utils/simulatedRides/monthWorkbook';
import { buildMonthClosing, FARE_GAP_GROSS_HEADER } from '../src/utils/simulatedRides/monthClosing';
import type { UberDriverDay } from '../src/utils/simulatedRides/uberImport';
import { buildOperationalReport } from '../src/utils/simulatedRides/operationalReport';
import { grossUpCents } from '../src/utils/simulatedRides/grossUp';
import type { NoteRide } from '../src/utils/simulatedRides/noteRides';

/**
 * The verifier reads a month back in Python and must round a figure to
 * hundredths exactly as the workbook did, or it reports a right total as wrong.
 * The workbook rounds half away from zero: kilometres with `Math.round(km * 100)`
 * (`monthClosing.ts`, never negative) and money with `toCents`. Python's own
 * `round()` goes half to even, so a drive of 7.185 km — 718.5 hundredths as a
 * double — read 718 in the verifier and 719 in the workbook, and check 5 failed
 * three shifts of October 2026 whose totals were right (28.11.2026).
 *
 * The values are rounded in both languages from the same doubles: every
 * three-decimal amount up to 50 and every four-decimal one up to 6, each also
 * negative. The verifier needs no workbook (and no openpyxl) for this.
 */

const VERIFIER = path.resolve(import.meta.dirname, 'fleetbook-report-verify.py');

function verifierCents(values: number[]): number[] {
  const run = spawnSync('python3', ['-I', VERIFIER, '--cents'], { input: JSON.stringify(values), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new Error(`python3 could not be started: ${run.error.message}`);
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as number[];
}

const values: number[] = [];
for (let k = 0; k <= 50_000; k++) values.push(k / 1000, -k / 1000);
for (let k = 0; k <= 60_000; k++) values.push(k / 10_000, -k / 10_000);

describe('the verifier rounds to hundredths as the workbook does', () => {
  const python = verifierCents(values);

  it('agrees with the product on every value, ties included', () => {
    expect(python).toHaveLength(values.length);
    const differ = values.map((v, i) => ({ v, js: toCents(v), py: python[i] })).filter(x => x.js !== x.py);
    expect(differ.slice(0, 10)).toEqual([]);
  });

  it('reads the drive that failed October as the workbook wrote it', () => {
    const [drive, negative, belowHalf] = verifierCents([7.185, -7.185, 1.005]);
    expect(drive).toBe(719);
    expect(negative).toBe(-719);
    // 1.005 × 100 is 100.49999999999999 as a double: below the half, as Math.round sees it,
    // so rounding the decimal text instead would read 101 where the file wrote 100.
    expect(belowHalf).toBe(100);
  });
});

/**
 * 13.12.2026 (4.12.0): in a grossed-up month sheet 4 sets the fares against the
 * gross of the Umsatz, Umsatz / (1 - r) per driver-day, rounded half away from
 * zero in integer cents (`grossUpCents`); a negative Umsatz keeps its sign. The
 * verifier recomputes that gross and must reach the same cent, or it fails a
 * right gap. At the month's rates, 30 to 33 %, no amount lands on half a cent
 * (net x 10000 over 7000, 6900, 6800 or 6700 never leaves half the divisor), so
 * 20 % is checked too, where every net of 2 mod 4 cents is a tie. Mutation
 * controls: a verifier that multiplies by (1 + r) fails both tests, one that
 * rounds half to even fails the first.
 */
function verifierGross(pairs: [number, number][]): number[] {
  const run = spawnSync('python3', ['-I', VERIFIER, '--gross'], { input: JSON.stringify(pairs), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.error) throw new Error(`python3 could not be started: ${run.error.message}`);
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as number[];
}

describe('the verifier grosses up the Umsatz as the workbook does', () => {
  const pairs: [number, number][] = [];
  for (const bp of [2000, 3000, 3100, 3200, 3300]) {
    for (let net = 0; net <= 30_000; net++) pairs.push([net, bp], [-net, bp]);
  }
  const python = verifierGross(pairs);

  it('agrees with grossUpCents on every amount and rate, a negative Umsatz keeping its sign', () => {
    expect(python).toHaveLength(pairs.length);
    const product = ([net, bp]: [number, number]) => Math.sign(net) * grossUpCents(Math.abs(net), bp)!;
    const differ = pairs.map((p, i) => ({ p, js: product(p), py: python[i] })).filter(x => x.js !== x.py);
    expect(differ.slice(0, 10)).toEqual([]);
  });

  it("reads the owner's example: 7,00 at 30 % is 10,00, at 33 % 10,45", () => {
    expect(verifierGross([[700, 3000], [700, 3300], [-700, 3000]])).toEqual([1000, 1045, -1000]);
  });
});

/**
 * 09.12.2026: a ride typed on a driver note is in the file as typed, its places were never measured, and the verifier must
 * neither demand a route pair for it nor accept a file whose rows differ from sheet H. The month is built in process and
 * written by the export service's own writer, so this needs openpyxl and is skipped where it is not installed.
 */
const SERVICE = path.resolve(import.meta.dirname, '..', 'deploy', 'export-service');
const HAS_OPENPYXL = spawnSync('python3', ['-I', '-c', 'import openpyxl'], { encoding: 'utf8' }).status === 0;

const BASE = { lat: 51.1657, lon: 7.0671 };
const POOL = Array.from({ length: 40 }, (_, i) => ({ label: `Teststraße ${i + 1}, 42651 Solingen, Deutschland`, lat: 51.1 + Math.floor(i / 8) * 0.0055, lon: 7.0 + (i % 8) * 0.0085 }));
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const TYPED: NoteRide[] = [
  { id: 'nr-1', noteId: 'note-1', driverId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', carId: '22222222-2222-4222-8222-222222222222', fromAddress: 'Hauptstraße 5, 42651 Solingen', toAddress: 'Bahnhofstraße 12, 42697 Solingen', km: 7.35, startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z') },
  { id: 'nr-2', noteId: 'note-2', driverId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', carId: '22222222-2222-4222-8222-222222222222', fromAddress: 'Hauptstraße 5, 42651 Solingen', toAddress: 'Bahnhofstraße 12, 42697 Solingen', km: 7.35, startMs: Date.parse('2026-10-22T08:00:00Z'), endMs: Date.parse('2026-10-22T08:40:00Z') },
];

function verifyTypedMonth(tamper: boolean): { status: number | null; out: string } {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, drivers: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME }, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...FULL_TIME }],
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }, { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), noteRides: TYPED,
  });
  if (!out.ok) throw new Error('generation refused');
  const verification = verifyMonth(out.result);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-note-'));
  try {
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(buildMonthReport(out.result, verification).payload));
    writeFileSync(path.join(dir, 'ops.json'), JSON.stringify(buildOperationalReport(out.result, verification).payload));
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}; v = ${JSON.stringify(verification.verdict)}`,
      'for n, f in (("report", f"{d}/Monatsbericht-{v}.xlsx"), ("ops", f"{d}/Betriebsbericht-{v}.xlsx")):',
      '    open(f, "wb").write(build_xlsx(parse_payload(open(f"{d}/{n}.json", "rb").read())))',
      tamper ? [
        'wb = openpyxl.load_workbook(f"{d}/Betriebsbericht-{v}.xlsx"); ws = wb["A Fahrten"]',
        'col = [c.value for c in ws[1]].index("Kilometer") + 1',
        'row = next(r for r in range(2, ws.max_row + 1) if str(ws.cell(r, ws.max_column).value or "").startswith("laut Notiz"))',
        'ws.cell(row, col).value = ws.cell(row, col).value + 1', 'wb.save(f"{d}/Betriebsbericht-{v}.xlsx")',
      ].join('\n') : '',
      'print(f"{d}/Monatsbericht-{v}.xlsx"); print(f"{d}/Betriebsbericht-{v}.xlsx")',
    ].join('\n');
    const made = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const [report, ops] = made.stdout.trim().split('\n');
    const run = spawnSync('python3', ['-I', VERIFIER, report, ops], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: run.status, out: run.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!HAS_OPENPYXL)('the verifier reads a month with a ride typed on a note', () => {
  it('passes: no route pair or empty drive is measured against the typed places, and sheets A, F and H agree', () => {
    const run = verifyTypedMonth(false);
    expect(run.out).toContain('F: the line \'Fahrten laut Notiz\' is there exactly when a ride was typed on a note');
    expect(run.out).toContain('2, davon nicht platziert: 1');
    expect(run.out.split('\n').filter(l => l.startsWith('FAIL'))).toEqual([]);
    expect(run.status).toBe(0);
  });

  it('fails when a placed ride in sheet A differs from the one sheet H shows (mutation control: one kilometre more)', () => {
    const run = verifyTypedMonth(true);
    expect(run.status).toBe(1);
    expect(run.out).toContain("FAIL A: every placed ride typed on a note carries its sheet H row's addresses");
  });
});

/**
 * 13.12.2026: in a grossed-up month the fares are what the customer paid, so sheet 4 of the Monatsabschluss sets them
 * against Umsatz / (1 - r) under a header of its own, and the verifier must recompute that gap from the rate the source
 * rows print rather than read a right file as wrong. Two invented drivers, Uber figures for both on every day of September,
 * the share fixed at 30 %. Mutation control: one gap cell a cent off must fail check 4.
 */
function verifyGrossClosing(tamper: boolean): { status: number | null; out: string } {
  const drivers = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME }, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...FULL_TIME }];
  const days: UberDriverDay[] = [];
  for (let d = 1; d <= 30; d++) {
    for (const driver of drivers) {
      const date = `2026-09-${String(d).padStart(2, '0')}`;
      days.push({
        driverId: driver.id, driverName: driver.name, date,
        figures: { umsatzCents: 9_000 + d * 17, aktionenCents: 0, trinkgeldCents: 0, bargeldCents: 0, tripCount: null },
        identity: 'partner_link', rowIds: [`${driver.id}-${date}`], negativeTypes: [], overlapsPeriod: false,
      });
    }
  }
  const net = days.reduce((sum, d) => sum + d.figures.umsatzCents, 0);
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, drivers,
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }, { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4243, shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
    uber: { days, periods: [] }, shareSetting: { mode: 'fixed', percent: 30 }, studyMode: { enabled: true, targetUmsatzCents: net },
  });
  if (!out.ok) throw new Error('generation refused');
  expect(out.result.provenance.grossUp?.rateBasisPoints).toBe(3000);
  const closing = buildMonthClosing(out.result, verifyMonth(out.result));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-gross-'));
  try {
    const file = path.join(dir, closing.fileName);
    writeFileSync(path.join(dir, 'closing.json'), JSON.stringify(closing.payload));
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}; f = ${JSON.stringify(file)}`,
      'open(f, "wb").write(build_xlsx(parse_payload(open(f"{d}/closing.json", "rb").read())))',
      tamper ? [
        'wb = openpyxl.load_workbook(f)', 'ws = next(w for w in wb.worksheets if any(c.value == ' + JSON.stringify(FARE_GAP_GROSS_HEADER) + ' for c in w[1]))',
        'col = [c.value for c in ws[1]].index(' + JSON.stringify(FARE_GAP_GROSS_HEADER) + ') + 1',
        'row = next(r for r in range(2, ws.max_row + 1) if isinstance(ws.cell(r, col).value, (int, float)))',
        'ws.cell(row, col).value = round(ws.cell(row, col).value + 0.01, 2)', 'wb.save(f)',
      ].join('\n') : '',
    ].join('\n');
    const made = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const run = spawnSync('python3', ['-I', VERIFIER, file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: run.status, out: run.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!HAS_OPENPYXL)('the verifier reads a grossed-up month', () => {
  it('passes: sheet 4 sets the fares against Umsatz / (1 - r), recomputed from the rate the source rows print', () => {
    const run = verifyGrossClosing(false);
    expect(run.out).toContain('4: the gap is Umsatz (gross in a grossed-up month) minus simulated and real fares');
    expect(run.out).toMatch(/gross, 60 days, 0 wrong/);
    // One recorded exemption, older than the gross-up (base 1df2909c has both rows): a month generated without a routing
    // record, which the screen never makes, prints a second `Routing` row in its settings, and the verifier's facts keep the
    // later one, so it misreads the estimate. Exact, so that the day it is fixed this line fails and is removed.
    expect(run.out.split('\n').filter(l => l.startsWith('FAIL'))).toEqual(['FAIL 7 = file name: an estimate says so in the name']);
  }, 300_000);

  it('fails when one day\'s gap is a cent off (mutation control)', () => {
    const run = verifyGrossClosing(true);
    expect(run.status).toBe(1);
    expect(run.out).toMatch(/FAIL 4: the gap is Umsatz \(gross in a grossed-up month\)[^\n]*1 wrong/);
  }, 300_000);
});
