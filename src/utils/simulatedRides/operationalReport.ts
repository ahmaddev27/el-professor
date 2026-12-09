import type { WorkbookPayload } from '../../lib/workbookContract';
import type { CapacityReason, FullMonthResult } from './fullMonth';
import {
  REASON_TEXT,
  CHECK_SHEET_ORDER,
  SHEET_SOURCE,
  assemblePayload,
  checkTables,
  reportFileName,
  sourceSheetRows,
  yesNo,
  type Row,
} from './monthWorkbook';
import { verifyMonth, type MonthVerification } from './monthVerification';
import type { RepositioningLeg, RepositioningPurpose } from './repositioningLegs';
import { formatStamp } from './time';

/**
 * The operational report of a simulated month: what the Fahrtenbuch report
 * deliberately leaves out, kept rather than dropped (external audit round 6).
 *
 * - **Leerfahrten.** Every empty drive as a record of its own
 *   (`repositioningLegs.ts`): never a passenger ride, never in the passenger
 *   sheet, and stated here with its road time, its margin, its routing source
 *   and its verification status.
 * - **Scheduling.** Every accepted shift with what the ride loop refused
 *   before it stopped, and every shift that was not placed, with its reason.
 *
 * It is a second file on purpose. A sheet inside the Fahrtenbuch report could
 * be read as part of it; a file of its own, named as what it is and carrying
 * the GENERIERT label on every row like the first, cannot.
 *
 * Since 01.12.2026 it also holds sheets A to H2, the ones that were the
 * Fahrtenbuch report until the owner asked for that report to be one sheet in
 * Uber's 18 columns. They are unchanged: the audit's checks read sheet A's
 * Fahrt-ID, shift, driver id, fee and financial status, and the route sheet G
 * and the empty drives L name the Fahrt-ID.
 */

export const SHEET_LEGS = 'L Leerfahrten';
export const SHEET_SCHEDULING = 'O Schichtplanung';

/** A to H2 (moved here unchanged from the Fahrtenbuch report on 01.12.2026), then this report's own, then the source. */
export const OPERATIONAL_SHEET_ORDER: readonly string[] = [
  ...CHECK_SHEET_ORDER, SHEET_LEGS, SHEET_SCHEDULING, SHEET_SOURCE,
];

export interface OperationalReport {
  fileName: string;
  payload: WorkbookPayload;
}

const stamp = (ms: number | null, millis = false): string => (ms === null ? '' : formatStamp(ms, millis));

const PURPOSE_WORD: Record<RepositioningPurpose, string> = {
  from_base: 'Betriebssitz zur ersten Abholung',
  to_waiting_position: 'Zielort zum Warteplatz',
  to_pickup: 'zur naechsten Abholung',
  to_base: 'letzter Zielort zurueck zum Betriebssitz',
};

export const LEG_HEADERS: readonly string[] = [
  'Leerfahrt-ID', 'Art', 'Bezeichnung', 'Zweck', 'Lauf-ID', 'Seed', 'Datenart', 'Mandant', 'Fahrzeug-ID', 'Kennzeichen',
  'Fahrer-ID', 'Fahrer', 'Fahrerzuordnung', 'Schicht', 'Fahrt-ID vorher', 'Fahrt-ID nachher', 'Von', 'Von Breite',
  'Von Laenge', 'Nach', 'Nach Breite', 'Nach Laenge', 'Abfahrt', 'Ankunft', 'Verfuegbar (s)', 'Fahrzeit Strasse (s)',
  'Strecke (km)', 'Abholzeit (s)', 'Sicherheitsreserve (s)', 'Benoetigt (s)', 'Spielraum (s)', 'Im Wunschfenster 2-5 min',
  'Routingquelle', 'Pruefstatus',
];

const legRow = (l: RepositioningLeg): Row => [
  l.legId, l.kind, l.label, PURPOSE_WORD[l.purpose], l.runId, l.seed, l.dataKind, l.tenantId ?? '', l.vehicleId ?? '', l.plate,
  l.driverId ?? '', l.driverName, l.driverAssignment === 'simulated' ? 'generiert' : l.driverAssignment, l.shiftId,
  l.previousTripId ?? '', l.nextTripId, l.from.label, l.from.lat, l.from.lon, l.to.label, l.to.lat, l.to.lon,
  stamp(l.departMs, true), stamp(l.arriveMs, true), l.availableSeconds, l.roadSeconds, l.roadKm, l.handlingSeconds,
  l.safetyMarginSeconds, l.requiredSeconds, l.slackSeconds, l.preferredWindow === null ? '' : yesNo(l.preferredWindow),
  l.routingSource, l.verificationStatus,
];

export function legsSheetRows(result: FullMonthResult): Row[] {
  return [[...LEG_HEADERS], ...result.repositioning.map(legRow)];
}

export const SCHEDULING_HEADERS: readonly string[] = [
  'Art', 'Schicht', 'Dienst', 'Teil', 'Tag', 'Kennzeichen', 'Fahrer-ID', 'Beginn', 'Geplantes Ende', 'Ende', 'Dauer (min)',
  'Schleife endete mit', 'Verworfene Versuche: keine Anfahrt', 'Verworfene Versuche: keine Zeit',
  'Verworfene Versuche: kein Zielort', 'Grund', 'Anzahl',
];

const END_WORD: Record<string, string> = {
  no_approach: 'keine passende Anfahrt',
  no_budget: 'Zeitfenster ausgeschoepft',
  no_dropoff: 'kein passender Zielort',
};

/** Accepted shifts with their loop's own refusals, then every refusal of a shift that was not placed. */
export function schedulingSheetRows(result: FullMonthResult): Row[] {
  const accepted = result.scheduling.map((s): Row => [
    'Schicht eingeplant', s.shiftId, s.dutyId, s.part ?? '', s.day, s.plate, s.driverId ?? '', stamp(s.startMs), stamp(s.plannedEndMs), stamp(s.endMs),
    Math.round((s.endMs - s.startMs) / 60_000), END_WORD[s.endedBy] ?? s.endedBy, s.refusedSteps.no_approach ?? 0,
    s.refusedSteps.no_budget ?? 0, s.refusedSteps.no_dropoff ?? 0, '', 1,
  ]);
  const counts = new Map<string, { day: string; plate: string; driverId: string; reason: CapacityReason; n: number }>();
  for (const r of result.refusals) {
    const key = `${r.day}|${r.plate ?? ''}|${r.driverId ?? ''}|${r.reason}`;
    const entry = counts.get(key) ?? { day: r.day, plate: r.plate ?? '', driverId: r.driverId ?? '', reason: r.reason, n: 0 };
    entry.n += 1;
    counts.set(key, entry);
  }
  const refused = [...counts.values()].map((c): Row => [
    'Versuch verworfen', '', '', '', c.day, c.plate, c.driverId, '', '', '', '', '', '', '', '', REASON_TEXT[c.reason] ?? c.reason, c.n,
  ]);
  return [[...SCHEDULING_HEADERS], ...accepted, ...refused];
}

export function buildOperationalReport(result: FullMonthResult, verification: MonthVerification = verifyMonth(result)): OperationalReport {
  const payload = assemblePayload([
    ...checkTables(result, verification),
    [SHEET_LEGS, legsSheetRows(result)],
    [SHEET_SCHEDULING, schedulingSheetRows(result)],
    [SHEET_SOURCE, sourceSheetRows(result, verification)],
  ]);
  return { fileName: reportFileName('Betriebsbericht', result, verification), payload };
}
