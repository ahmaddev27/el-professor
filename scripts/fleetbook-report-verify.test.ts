import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { toCents } from '../src/utils/money';
import { generateFullMonth } from '../src/utils/simulatedRides/fullMonth';
import { noRealTrips, readRealTrips } from '../src/utils/simulatedRides/realTrips';
import { verifyMonth } from '../src/utils/simulatedRides/monthVerification';
import { buildMonthReport } from '../src/utils/simulatedRides/monthWorkbook';
import { buildMonthClosing, FARE_GAP_GROSS_HEADER } from '../src/utils/simulatedRides/monthClosing';
import type { UberDriverDay, UberPeriodTotal } from '../src/utils/simulatedRides/uberImport';
import { buildOperationalReport } from '../src/utils/simulatedRides/operationalReport';
import { grossUpCents } from '../src/utils/simulatedRides/grossUp';
import type { NoteRide } from '../src/utils/simulatedRides/noteRides';
import { syntheticPool } from '../src/test-utils/syntheticPool';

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
/** Python writes CRLF on Windows. */
const lines = (out: string) => out.trim().split(/\r?\n/);

// CI installs openpyxl and says so: without this a broken install would skip every case below in silence.
describe.runIf(process.env.REQUIRE_OPENPYXL === '1')('the verifier cases run where CI promises them', () => {
  it('has openpyxl', () => expect(HAS_OPENPYXL).toBe(true));
});

const BASE = { lat: 51.1657, lon: 7.0671 };
const POOL = syntheticPool(2500, { center: BASE });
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
    const [report, ops] = lines(made.stdout);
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
    expect(fails(run.out)).toEqual([]);
    expect(run.status).toBe(0);
  }, 300_000);

  it('fails when a placed ride in sheet A differs from the one sheet H shows (mutation control: one kilometre more)', () => {
    const run = verifyTypedMonth(true);
    expect(run.status).toBe(1);
    expect(run.out).toContain("FAIL A: every placed ride typed on a note carries its sheet H row's addresses");
  }, 300_000);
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
    expect(fails(run.out)).toEqual(['FAIL 7 = file name: an estimate says so in the name']);
  }, 300_000);

  it('fails when one day\'s gap is a cent off (mutation control)', () => {
    const run = verifyGrossClosing(true);
    expect(run.status).toBe(1);
    expect(run.out).toMatch(/FAIL 4: the gap is Umsatz \(gross in a grossed-up month\)[^\n]*1 wrong/);
  }, 300_000);
});

/**
 * 18.12.2026: the owner's tip rule. Each driver's Uber tip of a day is spread over that driver's rides of the day in whole
 * euros from 0 to 10, no value twice unless the day holds more than 55 euros, and the cents stay off the rides as a
 * remainder. The verifier reads it twice: sheet A of the Betriebsbericht (every tip a whole euro) and sheet 4 of the
 * Monatsabschluss (each Uber row against its rides). Two invented drivers with Uber tips on every weekday, some with cents
 * and some above 55 euros. Mutation controls: a half euro moved between two rides of one shift (sum kept, a fraction on
 * the ride), and two tips of one shift made equal (sum kept, a value twice on a day of 55 euros or less).
 */
type TipTamper = 'none' | 'fraction' | 'repeat';
let tipMonth: ReturnType<typeof generateFullMonth> | undefined;

function generateTipMonth() {
  if (tipMonth) return tipMonth;
  const drivers = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME }, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...FULL_TIME }];
  const days: UberDriverDay[] = [];
  for (let d = 1; d <= 30; d++) {
    const date = `2026-09-${String(d).padStart(2, '0')}`;
    const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    drivers.forEach((driver, i) => {
      // Mostly 6 to 35 euros with cents; every seventh day above 55 euros, so a value may repeat as often as needed.
      const tip = (d + i) % 7 === 0 ? 6_450 + d * 3 : 600 + ((d * 731 + i * 389) % 2_900);
      days.push({
        driverId: driver.id, driverName: driver.name, date,
        figures: { umsatzCents: 9_000 + d * 17, aktionenCents: 0, trinkgeldCents: tip, bargeldCents: 0, tripCount: null },
        identity: 'partner_link', rowIds: [`${driver.id}-${date}`], negativeTypes: [], overlapsPeriod: false,
      });
    });
  }
  tipMonth = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, drivers,
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }, { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4244, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), uber: { days, periods: [] },
  });
  return tipMonth;
}

/**
 * The two rides each mutation control changes: two non-zero tips of one driver-day whose Uber tip is 55 euros or less
 * (so no value may repeat), different, and with an even sum (so the repeat control can make both the mean).
 */
function tamperPair(result: Extract<ReturnType<typeof generateFullMonth>, { ok: true }>['result']): [string, string] {
  const dayOf = new Map(result.month.shifts.map(s => [s.id, s.operatingDay]));
  for (const a of result.financial.tips) {
    if (a.outcome !== 'allocated' || a.scope !== 'day' || a.importedCents > 5_500) continue;
    const tipped = result.month.rides.filter(r => r.status === 'completed' && r.tip > 0 && r.driver.id === a.driverId && dayOf.get(r.shiftId) === a.from);
    for (const x of tipped) {
      const y = tipped.find(o => o !== x && o.tip !== x.tip && (o.tip + x.tip) % 2 === 0);
      if (y && x.tripId && y.tripId) return [x.tripId, y.tripId];
    }
  }
  throw new Error('no pair of rides to tamper with');
}

/** Python that changes the tips of two rides in `sheet` with their sum kept: the tamper of each mutation control. */
function tipTamperScript(file: string, sheet: string, tamper: TipTamper, pair: [string, string]): string {
  if (tamper === 'none') return '';
  const change = tamper === 'fraction'
    ? 'ws.cell(a, tc).value = ws.cell(a, tc).value + 0.5; ws.cell(b, tc).value = ws.cell(b, tc).value - 0.5'
    : 'm = (ws.cell(a, tc).value + ws.cell(b, tc).value) / 2; ws.cell(a, tc).value = m; ws.cell(b, tc).value = m';
  return [
    `wb = openpyxl.load_workbook(${JSON.stringify(file)}); ws = wb[${JSON.stringify(sheet)}]`,
    'h = [c.value for c in ws[1]]; tc = h.index("Trinkgeld (EUR)") + 1; ic = h.index("Fahrt-ID") + 1',
    `a, b = (next(r for r in range(2, ws.max_row + 1) if ws.cell(r, ic).value == t) for t in ${JSON.stringify(pair)})`,
    change, `wb.save(${JSON.stringify(file)})`,
  ].join('\n');
}

function verifyTipMonth(tamper: TipTamper): { ops: { status: number | null; out: string }; closing: { status: number | null; out: string } } {
  const out = generateTipMonth();
  if (!out.ok) throw new Error('generation refused');
  const verification = verifyMonth(out.result);
  const closing = buildMonthClosing(out.result, verification);
  const pair = tamperPair(out.result);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-tips-'));
  try {
    const report = path.join(dir, `Monatsbericht-${verification.verdict}.xlsx`);
    const ops = path.join(dir, `Betriebsbericht-${verification.verdict}.xlsx`);
    const closingFile = path.join(dir, closing.fileName);
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(buildMonthReport(out.result, verification).payload));
    writeFileSync(path.join(dir, 'ops.json'), JSON.stringify(buildOperationalReport(out.result, verification).payload));
    writeFileSync(path.join(dir, 'closing.json'), JSON.stringify(closing.payload));
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}`,
      `for n, f in (("report", ${JSON.stringify(report)}), ("ops", ${JSON.stringify(ops)}), ("closing", ${JSON.stringify(closingFile)})):`,
      '    open(f, "wb").write(build_xlsx(parse_payload(open(f"{d}/{n}.json", "rb").read())))',
      tipTamperScript(ops, 'A Fahrten', tamper, pair),
      tipTamperScript(closingFile, 'Fahrtenbuch', tamper, pair),
    ].join('\n');
    const made = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const run = (...files: string[]) => {
      const r = spawnSync('python3', ['-I', VERIFIER, ...files], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { status: r.status, out: r.stdout };
    };
    return { ops: run(report, ops), closing: run(closingFile) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const fails = (out: string) => lines(out).filter(l => l.startsWith('FAIL'));

describe.skipIf(!HAS_OPENPYXL)('the verifier reads the owner\'s tip rule', () => {
  it('passes a month whose Uber tips are spread in whole euros, with the cents shown as a remainder', () => {
    const out = generateTipMonth();
    if (!out.ok) throw new Error('generation refused');
    // The month carries tips, cents left over, and at least one day above 55 euros with a value twice.
    const done = out.result.month.rides.filter(r => r.status === 'completed');
    expect(done.some(r => r.tip > 0)).toBe(true);
    expect(out.result.financial.totals.tipsRemainderCents).toBeGreaterThan(0);
    const dayOf = new Map(out.result.month.shifts.map(s => [s.id, s.operatingDay]));
    const repeatedAbove55 = out.result.financial.tips.some(a => {
      if (a.outcome !== 'allocated' || a.scope !== 'day' || a.importedCents <= 5_500) return false;
      const tips = done.filter(r => r.driver.id === a.driverId && dayOf.get(r.shiftId) === a.from && r.tip > 0).map(r => r.tip);
      return new Set(tips).size < tips.length;
    });
    expect(repeatedAbove55).toBe(true);
    const run = verifyTipMonth('none');
    expect(run.ops.out).toContain("A: every completed ride's tip is a whole euro from 0 to 10");
    expect(fails(run.ops.out)).toEqual([]);
    expect(run.closing.out).toMatch(/4 = 1: each Uber tip is spread in whole euros[^\n]* 0 wrong/);
    // The one recorded exemption the gross-up test explains: a month generated without a routing record.
    expect(fails(run.closing.out)).toEqual(['FAIL 7 = file name: an estimate says so in the name']);
  }, 300_000);

  it('fails a half euro on a ride, with the day\'s sum kept (mutation control)', () => {
    const run = verifyTipMonth('fraction');
    expect(fails(run.ops.out)).toContainEqual(expect.stringMatching(/^FAIL A: every completed ride's tip is a whole euro from 0 to 10/));
    expect(fails(run.closing.out)).toContainEqual(expect.stringMatching(/^FAIL 1: every simulated ride's tip is a whole euro from 0 to 10/));
  }, 300_000);

  it('fails the same value twice on a day of 55 euros or less, with the day\'s sum kept (mutation control)', () => {
    const run = verifyTipMonth('repeat');
    expect(fails(run.ops.out)).toEqual([]);
    expect(fails(run.closing.out)).toContainEqual(expect.stringMatching(/^FAIL 4 = 1: each Uber tip is spread in whole euros[^\n]* 1 wrong/));
  }, 300_000);
});

/**
 * 24.12.2026: a report of a chosen run of days holds those days alone and names its weeks after them. The verifier reads
 * the range from the files and must run every check on the same rows as in a whole month. 09. to 22.09.2026: one week of
 * Uber figures wholly inside, one reaching over each edge, tips in all of them. Mutation controls, one file edited each:
 * the "Zeitraum" line removed (the month's days are expected again), and one cent on the week inside the range (check
 * 4 = 6 must be reading that row).
 */
const RANGE = { from: '2026-09-09', to: '2026-09-22' };
type RangeTamper = 'none' | 'no_range_line' | 'week_cent';

function rangeUber() {
  const [alpha, beta] = [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha' }, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta' }];
  const figures = (umsatzCents: number, trinkgeldCents: number) => ({ umsatzCents, aktionenCents: 0, trinkgeldCents, bargeldCents: 0, tripCount: null });
  const days: UberDriverDay[] = Array.from({ length: 14 }, (_, i) => `2026-09-${String(9 + i).padStart(2, '0')}`)
    .filter(date => ![0, 6].includes(new Date(`${date}T12:00:00Z`).getUTCDay()))
    .map(date => ({ driverId: alpha.id, driverName: alpha.name, date, figures: figures(9_000, 300), identity: 'partner_link', rowIds: [`a-${date}`], negativeTypes: [], overlapsPeriod: false }));
  const periods: UberPeriodTotal[] = ([['2026-09-07', '2026-09-13', 'crosses_month_boundary'], ['2026-09-14', '2026-09-20', 'inside_month'], ['2026-09-21', '2026-09-27', 'crosses_month_boundary']] as const)
    .map(([periodStart, periodEnd, placement]) => ({ driverId: beta.id, driverName: beta.name, periodStart, periodEnd, days: 7, placement, figures: figures(40_000, 700), identity: 'partner_link', rowIds: [`b-${periodStart}`], negativeTypes: [], overlappingDailyDates: [] }));
  return { drivers: [{ ...alpha, ...FULL_TIME }, { ...beta, ...FULL_TIME }], uber: { days, periods } };
}

function generateRangeMonth() {
  const { drivers, uber } = rangeUber();
  const out = generateFullMonth({
    year: 2026, month: 9, range: RANGE, base: BASE, pool: POOL, drivers,
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }, { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4244, shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
    uber, shareSetting: { mode: 'fixed', percent: 30 },
  });
  if (!out.ok) throw new Error('generation refused');
  return out.result;
}

function rangeTamperScript(tamper: RangeTamper): string {
  if (tamper === 'none') return '';
  const edit = tamper === 'no_range_line'
    ? ['ws = wb["Pruefung und Herkunft"]', 'col = [c.value for c in ws[1]].index("Angabe") + 1',
      'ws.delete_rows(next(r for r in range(2, ws.max_row + 1) if ws.cell(r, col).value == "Zeitraum"))']
    : ['ws = wb["Uber Tagesabgleich"]', 'head = [c.value for c in ws[1]]',
      'row = next(r for r in range(2, ws.max_row + 1) if ws.cell(r, head.index("Zeilenart") + 1).value == "Woche im Zeitraum")',
      'cell = ws.cell(row, head.index("Umsatz (EUR, importiert)") + 1)', 'cell.value = round(cell.value + 0.01, 2)'];
  return ['wb = openpyxl.load_workbook(f"{d}/{names[2]}")', ...edit, 'wb.save(f"{d}/{names[2]}")'].join('\n');
}

function verifyRangeMonth(tamper: RangeTamper): { ops: { status: number | null; out: string }; closing: { status: number | null; out: string } } {
  const result = generateRangeMonth();
  const verification = verifyMonth(result);
  const books = [buildMonthReport(result, verification), buildOperationalReport(result, verification), buildMonthClosing(result, verification)];
  const names = [`Monatsbericht-${verification.verdict}.xlsx`, `Betriebsbericht-${verification.verdict}.xlsx`, books[2].fileName];
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-range-'));
  try {
    books.forEach((book, i) => writeFileSync(path.join(dir, `${i}.json`), JSON.stringify(book.payload)));
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}; names = ${JSON.stringify(names)}`,
      'for i, n in enumerate(names):',
      '    open(f"{d}/{n}", "wb").write(build_xlsx(parse_payload(open(f"{d}/{i}.json", "rb").read())))',
      rangeTamperScript(tamper),
    ].join('\n');
    const made = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const run = (...files: string[]) => {
      const r = spawnSync('python3', ['-I', VERIFIER, ...files.map(f => path.join(dir, f))], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { status: r.status, out: r.stdout + r.stderr };
    };
    return { ops: run(names[0], names[1]), closing: run(names[2]) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The recorded exemption of a month generated without a routing record (see the grossed-up month above). */
const rangeFails = (out: string) => fails(out).map(l => l.trimEnd()).filter(l => l !== 'FAIL 7 = file name: an estimate says so in the name');

describe.skipIf(!HAS_OPENPYXL)('the verifier reads a report of chosen days', () => {
  it('passes both files: the chosen days are the calendar and the range labels carry the same checks', () => {
    const { ops, closing } = verifyRangeMonth('none');
    expect(rangeFails(ops.out)).toEqual([]);
    expect(rangeFails(closing.out)).toEqual([]);
    expect(ops.out).toContain('ok   B: every calendar day is a row');
    expect(closing.out).toContain('ok   6: one row per calendar day, none missing');
    expect(closing.out).toContain('ok   4 = 6: Uber turnover inside the month');
  }, 300_000);

  it('expects the whole month again without the "Zeitraum" line (mutation control)', () => {
    const { closing } = verifyRangeMonth('no_range_line');
    expect(closing.out).toContain('FAIL 6: one row per calendar day, none missing');
  }, 300_000);

  it('counts the week inside the range under its range label: a cent more fails 4 = 6 (mutation control)', () => {
    const { closing } = verifyRangeMonth('week_cent');
    expect(closing.out).toContain('FAIL 4 = 6: Uber turnover inside the month');
  }, 300_000);
});

/**
 * The screen calibrates every month to the Uber earnings, so its report carries a second notice row under the SIMULIERT one.
 * The verifier accepts that exact text and nothing else there, and the SIMULIERT row stays required. Mutation controls: the
 * second row reworded, and the SIMULIERT row removed with the study-mode row left.
 */
type NoticeTamper = 'none' | 'other_text' | 'no_simuliert_row';
const BOOK_CHECK = 'report: one empty row, then the notice in column A and nothing after but the study-mode notice';

function verifyStudyMonth(tamper: NoticeTamper): { status: number | null; out: string; rows: string } {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, drivers: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME }],
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4245, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), studyMode: { enabled: true, targetUmsatzCents: 400_000 },
  });
  if (!out.ok) throw new Error('generation refused');
  const verification = verifyMonth(out.result);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-study-'));
  try {
    const report = path.join(dir, `Monatsbericht-${verification.verdict}.xlsx`);
    const ops = path.join(dir, `Betriebsbericht-${verification.verdict}.xlsx`);
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(buildMonthReport(out.result, verification).payload));
    writeFileSync(path.join(dir, 'ops.json'), JSON.stringify(buildOperationalReport(out.result, verification).payload));
    const edit = tamper === 'other_text'
      ? 'ws.cell(ws.max_row, 1).value = ws.cell(ws.max_row, 1).value + " x"'
      : tamper === 'no_simuliert_row' ? 'ws.delete_rows(ws.max_row - 1)' : '';
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}`,
      `for n, f in (("report", ${JSON.stringify(report)}), ("ops", ${JSON.stringify(ops)})):`,
      '    open(f, "wb").write(build_xlsx(parse_payload(open(f"{d}/{n}.json", "rb").read())))',
      `wb = openpyxl.load_workbook(${JSON.stringify(report)}); ws = wb["Sheet1"]`,
      edit,
      edit ? `wb.save(${JSON.stringify(report)})` : '',
      'print(ascii([ws.cell(r, 1).value for r in (ws.max_row - 1, ws.max_row)]))',
    ].join('\n');
    const made = spawnSync('python3', ['-I', '-c', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const run = spawnSync('python3', ['-I', VERIFIER, report, ops], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: run.status, out: run.stdout, rows: made.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!HAS_OPENPYXL)('the verifier reads a study-mode report', () => {
  it('passes the book with the study-mode notice under the SIMULIERT notice', () => {
    const run = verifyStudyMonth('none');
    expect(run.rows).toContain('SIMULIERT');
    expect(run.rows).toContain('STUDIENMODUS');
    expect(run.out).toContain(BOOK_CHECK);
    // The recorded exemption of a month generated without a routing record (see the grossed-up month above).
    expect(fails(run.out).filter(l => l !== 'FAIL 7 = file name: an estimate says so in the name')).toEqual([]);
  }, 300_000);

  it('fails any other second row (mutation control)', () => {
    expect(fails(verifyStudyMonth('other_text').out)).toContainEqual(expect.stringContaining(BOOK_CHECK));
  }, 300_000);

  it('fails a book whose SIMULIERT notice row is gone (mutation control)', () => {
    expect(fails(verifyStudyMonth('no_simuliert_row').out)).toContainEqual(expect.stringContaining(BOOK_CHECK));
  }, 300_000);
});

/**
 * The downloaded Fahrtenbuch carries the month's real rides as normalized SIMULIERT rows. The verifier allows those
 * additional source rows beside sheet A and still demands SIMULIERT on every row. Invented driver, plates and addresses.
 */
function verifyBookWithRealRow(mode: 'plain' | 'foreign_label' | 'no_label'): { status: number | null; out: string } {
  const driver = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Fahrer Alpha', ...FULL_TIME };
  const row = {
    id: 'real-1', import_id: 'import-invented', trip_date: '2026-09-09', start_at: '2026-09-09T08:12:00Z', end_at: '2026-09-09T08:41:00Z',
    start_time: '10:12', end_time: '10:41', original_driver_id: driver.id, original_driver_name: driver.name, car_identifier: 'XX-TB1',
    route_start: 'Testweg 2, 40210 Demostadt', route_end: 'Testweg 9, 40210 Demostadt', price_amount: '21.50', tip_amount: null, cash_amount: '0.00',
    online_amount: '21.50', action_amount: '0.00', is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: 'invented:1',
    is_simulated: false, raw_data_json: null, order_transmitted_at: null,
  };
  const realTrips = readRealTrips({ year: 2026, month: 9, rows: [row], timeZone: 'Europe/Berlin', operatingDayStartHour: 4, drivers: [{ id: driver.id, name: driver.name }] });
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, drivers: [driver, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Fahrer Beta', ...FULL_TIME }],
    vehicles: [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }, { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' }],
    driverNotesMap: new Map(), seed: 4244, shiftsPerVehicleDay: 3, realTrips,
  });
  if (!out.ok) throw new Error('generation refused');
  const verification = verifyMonth(out.result);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'verify-real-'));
  try {
    writeFileSync(path.join(dir, 'report.json'), JSON.stringify(buildMonthReport(out.result, verification).payload));
    writeFileSync(path.join(dir, 'ops.json'), JSON.stringify(buildOperationalReport(out.result, verification).payload));
    const tamper = mode === 'plain' ? '' : [
      'wb = openpyxl.load_workbook(f"{d}/Monatsbericht-{v}.xlsx"); ws = wb["Sheet1"]',
      'r = next(r for r in range(2, ws.max_row + 1) if ws.cell(r, 19).value == "SIMULIERT")',
      mode === 'foreign_label' ? 'ws.cell(r, 19).value = "FREMD"' : 'ws.cell(r, 19).value = None',
      'wb.save(f"{d}/Monatsbericht-{v}.xlsx")',
    ].join('\n');
    const script = [
      'import sys', `sys.path.insert(0, ${JSON.stringify(SERVICE)})`, 'import openpyxl',
      'from export_service.contract import parse_payload', 'from export_service.writer import build_xlsx',
      `d = ${JSON.stringify(dir)}; v = ${JSON.stringify(verification.verdict)}`,
      'for n, f in (("report", f"{d}/Monatsbericht-{v}.xlsx"), ("ops", f"{d}/Betriebsbericht-{v}.xlsx")):',
      '    open(f, "wb").write(build_xlsx(parse_payload(open(f"{d}/{n}.json", "rb").read())))',
      tamper, 'print(f"{d}/Monatsbericht-{v}.xlsx"); print(f"{d}/Betriebsbericht-{v}.xlsx")',
    ].join('\n');
    const python = process.platform === 'win32' ? 'python3' : 'nice';
    const pythonArgs = process.platform === 'win32' ? ['-I', '-c', script] : ['-n', '10', 'python3', '-I', '-c', script];
    const made = spawnSync(python, pythonArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    expect(made.status, made.stderr).toBe(0);
    const [report, ops] = lines(made.stdout);
    const verifierArgs = process.platform === 'win32' ? ['-I', VERIFIER, report, ops] : ['-n', '10', 'python3', '-I', VERIFIER, report, ops];
    const run = spawnSync(python, verifierArgs, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { status: run.status, out: run.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(!HAS_OPENPYXL)('the verifier reads a book that carries a normalized real row', () => {
  it('passes a book with one normalized SIMULIERT source row beside sheet A', () => {
    const run = verifyBookWithRealRow('plain');
    expect(lines(run.out).filter(l => l.includes('report:') && l.startsWith('FAIL'))).toEqual([]);
    expect(run.out).toContain('report: one row per ride of A, plus normalized source rides');
    expect(run.status, run.out).toBe(0);
  }, 300_000);

  it('fails a row whose label is neither SIMULIERT nor IMPORTIERT, and a row with no label', () => {
    for (const mode of ['foreign_label', 'no_label'] as const) {
      const run = verifyBookWithRealRow(mode);
      expect(run.status, mode).toBe(1);
      expect(run.out, mode).toContain('FAIL report:');
    }
  }, 600_000);
});
