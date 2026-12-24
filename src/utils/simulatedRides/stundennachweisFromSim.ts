/**
 * One Stundennachweis per driver, drawn from the simulated calendar month's
 * planned duties (brief of 08.12.2026).
 *
 * Pure: it reads a `FullMonthResult` and nothing else. It reaches no database,
 * no storage, no import and books nothing, and it holds no value from jsPDF
 * (the PDF is rendered by the caller). It reuses the monthly plan's builder
 * unchanged, so the hours buckets (Lohnart 1500/1501 exclusive, midnight split
 * merged, a gap between two blocks unpaid) are the ones that builder already has.
 *
 * What it states, because a reader of the sheet must not guess:
 *  - A duty over 360 minutes is two parts around an unpaid 30-minute break. The
 *    two parts stay two blocks, so the day prints two Von/Bis pairs and the
 *    break is paid to nobody. Hours are the planned duty (start to planned end,
 *    as the closing's sheet 3), not the last ride's end.
 *  - Imported real trips make no block, and a driver with no shift gets no sheet.
 *  - No rate, no Euro amount, no Ausgleich: hours only (CLAUDE.md, D1 point 2).
 *  - Every sheet is stamped SIMULIERT by the renderer and named SIMULIERT_.
 *
 * Time zone: the simulator's moments are instants of Europe/Berlin wall times
 * and `provenance` carries no zone. The monthly-plan builder classifies in the
 * BROWSER's local zone. They agree for a browser in Europe/Berlin and for
 * vitest (TZ pinned); elsewhere the clock labels and the night/Sunday/holiday
 * buckets shift. `browserZoneIsBerlin` reports it so the screen can say so.
 */
import { dayInRange, rangeLabelDe, type DayRange } from './period';
import type { FullMonthResult } from './fullMonth';
import type { SimShift } from './types';
import {
  buildMonthlyPlanStundennachweise,
  type MonthlyPlanStundennachweis,
  type StoredMonthlyPlan,
  type StoredPlanBlock,
  type StoredPlanDriver,
} from '../monthlyPlanStundennachweis';
import type { StundennachweisExportData } from '../stundennachweisPdfExport';

/** The line that replaces the planning notice on every simulated sheet. */
export const SIMULATED_SHEET_NOTICE = 'SIMULIERT – aus dem simulierten Kalendermonat, kein Arbeitszeitnachweis';

export const SIMULATED_SHEET_FILE_PREFIX = 'SIMULIERT_Stundennachweis_';

const MS_PER_MINUTE = 60_000;
const BERLIN = 'Europe/Berlin';

export interface SimulatedSheet {
  driverId: string;
  driverName: string;
  /** With the `.pdf` suffix, SIMULIERT_ prefix and unique within the month. */
  fileName: string;
  exportData: StundennachweisExportData;
  /**
   * The builder's own sheet this one was drawn from, days included: the monthly
   * hours summary reads its totals and its worked days from here, so the one-pager
   * and this PDF can never be two opinions about the same driver.
   */
  sheet: MonthlyPlanStundennachweis;
  /** Sum of the driver's planned duty minutes (what the closing's sheet 3 calls placed). */
  placedMinutes: number;
  /** Minutes of the planned duties that fall past the month's last day; in no total. */
  carryOverMinutes: number;
}

export interface WithheldSheet {
  driverId: string;
  driverName: string;
  /** German, from the builder's blocking problems. */
  reasons: string[];
}

export interface SimulatedSheetSet {
  year: number;
  month: number;
  sheets: SimulatedSheet[];
  withheld: WithheldSheet[];
  /** False when the browser's zone is not Europe/Berlin: clock labels and buckets would shift. */
  browserZoneIsBerlin: boolean;
}

const driverKey = (shift: SimShift): string => shift.driver.id ?? `name:${shift.driver.name}`;
const shiftEndMs = (shift: SimShift): number => shift.plannedEndMs ?? shift.endMs;

function blockOf(shift: SimShift): StoredPlanBlock {
  const end = shiftEndMs(shift);
  return {
    blockKey: shift.id,
    carId: shift.vehicle.id ?? null,
    carIdentifier: shift.vehicle.plate,
    startsAt: new Date(shift.startMs).toISOString(),
    endsAt: new Date(end).toISOString(),
    spanMinutes: Math.round((end - shift.startMs) / MS_PER_MINUTE),
    rideMinutes: 0,
    driverId: driverKey(shift),
    driverName: shift.driver.name,
  };
}

/** True when the month holds at least one completed simulated ride. */
function hasCompletedRide(result: FullMonthResult): boolean {
  return result.month.rides.some(ride => ride.status === 'completed');
}

/**
 * The simulated month as the stored monthly plan the Stundennachweis builder
 * reads: one block per shift (a two-part duty stays two blocks), one driver per
 * driver that has a shift. A month with no completed ride maps to nothing.
 */
export function simMonthToStoredPlan(result: FullMonthResult): StoredMonthlyPlan {
  const shifts = hasCompletedRide(result) ? result.month.shifts : [];
  const drivers = new Map<string, StoredPlanDriver>();
  for (const shift of shifts) {
    const id = driverKey(shift);
    if (!drivers.has(id)) {
      drivers.set(id, { driverId: id, driverName: shift.driver.name, isOwner: false, selected: true });
    }
  }
  return {
    year: result.provenance.year,
    month: result.provenance.month,
    status: 'confirmed',
    simulated: true,
    drivers: [...drivers.values()],
    blocks: shifts.map(blockOf),
  };
}

/**
 * `SIMULIERT_Stundennachweis_<Fahrer>_<MM>_<YYYY>`, without the extension;
 * `_<from>_<to>` in place of the month when chosen days were generated.
 */
export function simulatedSheetBaseName(driverName: string, month: number, year: number, range?: DayRange): string {
  const safe = (driverName || 'Fahrer').replace(/[/\\:*?"<>|\s]+/g, '_');
  const tag = range ? `${range.from}_${range.to}` : `${String(month).padStart(2, '0')}_${year}`;
  return `${SIMULATED_SHEET_FILE_PREFIX}${safe}_${tag}`;
}

function uniqueFileName(base: string, taken: Set<string>): string {
  let name = `${base}.pdf`;
  for (let n = 2; taken.has(name); n++) name = `${base}_${n}.pdf`;
  taken.add(name);
  return name;
}

function browserZoneIsBerlin(): boolean {
  return Intl.DateTimeFormat().resolvedOptions().timeZone === BERLIN;
}

function toSheet(
  doc: MonthlyPlanStundennachweis,
  placedMinutes: number,
  fileName: string,
  range: DayRange | undefined,
): SimulatedSheet {
  // A duty of the last chosen evening may end after midnight: its row carries hours and stays.
  const rows = range
    ? doc.exportData.rows.filter(r => dayInRange(isoOfRow(r.date), range) || r.von1 !== '')
    : doc.exportData.rows;
  const planningNotice = range ? `${SIMULATED_SHEET_NOTICE} · ${rangeLabelDe(range)}` : SIMULATED_SHEET_NOTICE;
  return {
    driverId: doc.driverId,
    driverName: doc.driverName,
    fileName,
    exportData: { ...doc.exportData, rows, simulated: true, planningNotice },
    sheet: doc,
    placedMinutes,
    carryOverMinutes: doc.carryOver.reduce((sum, c) => sum + c.minutes, 0),
  };
}

const isoOfRow = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function placedMinutesByDriver(plan: StoredMonthlyPlan): Map<string, number> {
  const out = new Map<string, number>();
  for (const block of plan.blocks) {
    if (block.driverId) out.set(block.driverId, (out.get(block.driverId) ?? 0) + block.spanMinutes);
  }
  return out;
}

/**
 * One sheet per driver with a shift, in the builder's driver order. A driver
 * whose document the builder withholds is listed by name in `withheld`.
 */
export function buildSimulatedStundennachweise(result: FullMonthResult, generatedAt: Date): SimulatedSheetSet {
  const plan = simMonthToStoredPlan(result);
  const set = buildMonthlyPlanStundennachweise(plan, { generatedAt });
  const placed = placedMinutesByDriver(plan);
  const taken = new Set<string>();
  const sheets: SimulatedSheet[] = [];
  const withheld: WithheldSheet[] = [];
  for (const doc of set.drivers) {
    if (!doc.exportable) {
      withheld.push({
        driverId: doc.driverId,
        driverName: doc.driverName,
        reasons: doc.problems.filter(p => p.blocking).map(p => p.detail),
      });
      continue;
    }
    const { range } = result.provenance;
    const base = simulatedSheetBaseName(doc.driverName, plan.month, plan.year, range);
    sheets.push(toSheet(doc, placed.get(doc.driverId) ?? 0, uniqueFileName(base, taken), range));
  }
  return { year: plan.year, month: plan.month, sheets, withheld, browserZoneIsBerlin: browserZoneIsBerlin() };
}
