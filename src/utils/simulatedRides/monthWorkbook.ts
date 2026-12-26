import { periodFileTag, rangeLabelDe, type DayRange } from './period';
import { CONTRACT_LIMITS, CONTRACT_VERSION, type PayloadCell, type WorkbookPayload } from '../../lib/workbookContract';
import type { ConstraintDecision } from '../constraintDecisionLog';
import type { FareTariffRecord, StandardTariffReason, TariffExclusions } from './fareTariff';
import type { CapacityReason, FullMonthResult, GrossUpMeanFareSource, GrossUpStatus } from './fullMonth';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';
import {
  SIMULATED_LABEL_HEADER, SIMULATED_LABEL_VALUE, SIMULATED_NOTICE, REAL_ROWS_NOTICE, SIMULATED_SHEET_NAME, FAHRTENBUCH_REPORT_SHEET_NAME, STUDY_MODE_NOTICE, simulatedFileName,
} from './marker';
import {
  TOTAL_LABEL,
  monthTotals,
  reconcile,
  totalsByDriver,
  totalsByVehicle,
  type Totals,
} from './monthTotals';
import { VERDICT_TEXT, verifyMonth, type MonthVerification, type CheckOutcome } from './monthVerification';
import { NOTE_RIDE_REASON_TEXT } from './noteRides';
import { operatingDayIn } from './period';
import { SHARE_MEANING_TEXT } from './reconciliation';
import { cancellationFeeOf } from './revenue';
import type { RouteCheck } from './routeCheck';
import type { ShiftDecision } from './simulationConstraints';
import type { SimulationTenantSettings } from './tenantSettings';
import { bookHasRealRows, mergeBookRows } from './realBookRows';
import { formatStamp } from './time';
import { startsDuty, type SimRide } from './types';

export { TOTAL_LABEL, monthTotals, reconcile, totalsByDriver, totalsByVehicle };
export type { DriverTotals, ReconciliationRow, Totals, VehicleTotals } from './monthTotals';

/**
 * The reports of a simulated month, as workbooks the export service writes with
 * openpyxl (owner decision 6 of 29.10.2026: every operational Excel file comes
 * from the service; there is no JavaScript writer and no fallback).
 *
 * Two files carry the sheets built here. The **Fahrtenbuch report**
 * (`buildMonthReport`, the last section) is one sheet in Uber's 18 columns since
 * 01.12.2026. The **operational report** (`operationalReport.ts`) holds sheets A
 * to H2, built below and unchanged, beside its own two and the source sheet I.
 *
 * Every sheet is built by a pure function returning rows, header first, and the
 * assembly at the bottom only labels and checks them, so a test reads the data
 * without parsing a binary.
 *
 * ## The label travels with every row
 *
 * The first column of every row of every sheet of the operational report is `Kennzeichnung`, and its
 * data cells say `SIMULIERT`. Until round 4 the label lived in a second sheet,
 * the file name and a document property, all of which are lost the moment a
 * sheet is copied out of the file (FB-R4-UNVERIFIED-AUTH-001). The notice sheet
 * is the one exception: it is a single cell whose text begins with the label.
 *
 * ## No double counting
 *
 * Each ride lands in exactly one row of each breakdown (its day, its driver,
 * its vehicle), and the month total is taken from `result.revenue`, which is
 * counted over the whole ride list in one pass. The breakdowns are therefore
 * independent of the total, so "the parts sum to the total" is a real check
 * and not a restatement. Sheet F prints that check for every measure.
 *
 * Money is integer cents all the way; euros appear only in the cells, where
 * `cents / 100` is exact to two decimals. Kilometres are summed in hundredths,
 * because adding the sheet's two-decimal floats would drift. Numbers are bare:
 * the plain export carries no number format.
 *
 * ## What the report holds, and what it never holds (round 6)
 *
 * Passenger rides and cancelled rides, nothing else. The **empty drives** are
 * not rides either: they live in the separate operational report (`operationalReport.ts`). A cancelled ride stays,
 * with its cancellation fee under the company's setting and its financial
 * status on its row.
 */

export type Cell = string | number | null;
export type Row = Cell[];

export interface MonthReport {
  fileName: string;
  payload: WorkbookPayload;
}

export const SHEET_RIDES = 'A Fahrten';
export const SHEET_DAYS = 'B Monatsuebersicht';
export const SHEET_DRIVERS = 'C Summe je Fahrer';
export const SHEET_VEHICLES = 'D Summe je Fahrzeug';
export const SHEET_CANCELLED = 'E Stornierungen';
export const SHEET_CHECKS = 'F Pruefung und Grenzen';
export const SHEET_ROUTES = 'G Routenpruefung';
/** H is two tables, so two sheets: each keeps its own header row in row 1. */
export const SHEET_EVENTS = 'H Ereignisse';
export const SHEET_DECISIONS = 'H2 Schichtentscheidungen';
export const SHEET_SOURCE = 'I Quelle und Einstellungen';

/**
 * The sheets that were the Fahrtenbuch report until 01.12.2026 and are the
 * checks behind it now: the operational report (`operationalReport.ts`) holds
 * them, unchanged, beside its own L and O and the source sheet I. The Fahrtenbuch
 * report itself is the one sheet `SIMULIERT` (`buildMonthReport`).
 */
export const CHECK_SHEET_ORDER: readonly string[] = [
  SHEET_RIDES, SHEET_DAYS, SHEET_DRIVERS, SHEET_VEHICLES, SHEET_CANCELLED, SHEET_CHECKS,
  SHEET_ROUTES, SHEET_EVENTS, SHEET_DECISIONS,
];

/** Column 1 of every row: header text, then the value every data row carries. */
export const LABEL_HEADER = SIMULATED_LABEL_HEADER;
export const LABEL_VALUE = SIMULATED_LABEL_VALUE;

/** Prepends the label column; row 0 is the header. Blank spacer rows are not allowed. */
export function labelled(rows: readonly Row[]): Row[] {
  return rows.map((r, i) => [i === 0 ? LABEL_HEADER : LABEL_VALUE, ...r]);
}

const euro = (cents: number): number => cents / 100;
export const yesNo = (v: boolean): string => (v ? 'Ja' : 'Nein');

export const dayOfRide = (ride: SimRide, s: SimulationTenantSettings): string =>
  operatingDayIn(ride.startMs ?? ride.orderTransmittedMs, s.timeZone, s.operatingDayStartHour);

const stampOrEmpty = (ms: number | null, millis = false): string => (ms === null ? '' : formatStamp(ms, millis));

// ── Sheet A: the report's rides ────────────────────────────────────────────

/**
 * `Nr` is the row's number in this sheet; `Fahrt-ID` is the ride's identity in
 * the month, which the route sheet and the operational report name. They differ
 * because a position in a sheet is not an identity.
 */
export const RIDE_HEADERS: readonly string[] = [
  'Nr', 'Fahrt-ID', 'Datum der Fahrt', 'Status', 'Fahrer', 'Fahrer-ID', 'Kennzeichen', 'Schicht',
  'Auftragsuebermittlung', 'Fahrtbeginn', 'Fahrtende', 'Fahrpreis (EUR)', 'Trinkgeld (EUR)',
  'Stornogebuehr (EUR)', 'Finanzstatus', 'Kilometer', 'Zahlungsart', 'Abholort', 'Zielort',
];

export const STATUS_WORD: Record<SimRide['status'], string> = {
  completed: 'abgeschlossen', cancelled: 'storniert',
};

/** The financial status of a ride of the report, in words, so the fee's reason is on its own row. */
export function financialStatus(ride: SimRide, s: SimulationTenantSettings): string {
  if (ride.status === 'completed') return 'Fahrpreis abgerechnet';
  return cancellationFeeOf(ride, s) === null
    ? 'storniert, keine Stornogebuehr (Einstellung der Firma)'
    : 'storniert, Stornogebuehr berechnet (Einstellung der Firma)';
}

/** The report's rides in sheet order: completed and cancelled, by transmission. */
export function reportRides(result: FullMonthResult): SimRide[] {
  return result.month.rides;
}

/** Fare, tip and km count only for a completed ride; the others read 0 here by rule. */
function rideRow(ride: SimRide, nr: number, s: SimulationTenantSettings): Row {
  const done = ride.status === 'completed';
  const fee = cancellationFeeOf(ride, s);
  return [
    nr, ride.tripId ?? '', dayOfRide(ride, s), STATUS_WORD[ride.status], ride.driver.name, ride.driver.id ?? '',
    ride.vehicle.plate, ride.shiftId, stampOrEmpty(ride.orderTransmittedMs, true), stampOrEmpty(ride.startMs),
    stampOrEmpty(ride.endMs), done ? ride.fare : 0, done ? ride.tip : 0, euro(fee ?? 0), financialStatus(ride, s),
    done ? ride.km : 0, ride.payment, ride.pickup.label, ride.dropoff.label,
  ];
}

/** Appended at the end, and only in a month with typed rides, so a month without any keeps its sheet byte for byte. */
export const NOTE_SOURCE_HEADER = 'Quelle';
export const NOTE_SOURCE_WORD = 'laut Notiz';

export function ridesSheetRows(result: FullMonthResult): Row[] {
  const s = result.provenance.settings;
  const rows = reportRides(result).map((r, i) => rideRow(r, i + 1, s));
  if (result.noteRides.seen === 0) return [[...RIDE_HEADERS], ...rows];
  const rides = reportRides(result);
  return [
    [...RIDE_HEADERS, NOTE_SOURCE_HEADER],
    ...rows.map((row, i): Row => [...row, rides[i].note ? `${NOTE_SOURCE_WORD} ${rides[i].note!.noteId} / ${rides[i].note!.noteRideId}` : '']),
  ];
}

// ── Sheets B, C, D: the breakdowns ─────────────────────────────────────────

export const WEEKDAYS = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];

export const REASON_TEXT: Record<CapacityReason, string> = {
  no_vehicle_in_fleet: 'kein Fahrzeug im Bestand',
  no_driver_in_pool: 'kein Fahrer im Pool',
  operating_day_has_no_start_instant: 'Betriebstag hat keinen Startzeitpunkt (Zeitumstellung)',
  no_vehicle_free: 'kein Fahrzeug im Fenster des Fahrers frei',
  driver_blocked_by_note: 'Fahrer durch Notiz gesperrt',
  driver_weekday_not_allowed: 'Wochentag fuer Fahrer nicht erlaubt',
  driver_resting: 'Fahrer in Ruhezeit',
  driver_not_needed: 'Fahrer nicht benoetigt (Monatsziel mit weniger Tagen erreicht)',
  driver_window_too_short: 'Arbeitsfenster des Fahrers zu kurz',
  driver_window_unreadable: 'Arbeitsfenster in der Zeitumstellung nicht eindeutig',
  driver_no_uber_activity: 'Uber meldet keine Fahrt des Fahrers',
  driver_no_range_income: 'keine Uber-Einnahmen des Fahrers an den gewaehlten Tagen (kein Gehalt)',
  driver_has_real_trips: 'echte Fahrten des Fahrers - nicht simuliert',
  driver_configuration_required: 'Stundenrahmen oder Arbeitsfenster fehlt (CONFIGURATION_REQUIRED)',
  shift_produced_no_ride: 'Schicht ohne Fahrt',
  vehicle_tuev_expired: 'TUEV des Fahrzeugs abgelaufen',
  vehicle_unavailable: 'Fahrzeug laut Ausfallzeitraum nicht verfuegbar',
};

export const DAY_HEADERS: readonly string[] = [
  'Datum', 'Wochentag', 'Stunden', 'Schichten', 'Fahrer im Einsatz', 'Fahrten', 'Abgeschlossen',
  'Storniert', 'Fahrpreise (EUR)', 'Stornogebuehren (EUR)', 'Trinkgeld (EUR)', 'Kilometer',
  'Tag ohne Fahrt', 'Grund',
];

function emptyDayReason(result: FullMonthResult, day: string): string {
  const reasons = new Set(result.refusals.filter(r => r.day === day).map(r => REASON_TEXT[r.reason] ?? r.reason));
  return reasons.size > 0 ? [...reasons].join('; ') : 'keine Fahrt erzeugt, kein Grund erfasst';
}

/** Every calendar day of the month, including the days with no ride, each with its reason. */
export function daysSheetRows(result: FullMonthResult): Row[] {
  const body = result.days.map((d): Row => [
    d.day, WEEKDAYS[d.isoWeekday - 1] ?? '', d.hours, d.shifts, d.driversWorked, d.rides, d.completed,
    d.cancelled, euro(d.fareCents), euro(d.cancelledFeeCents), euro(d.tipCents), d.km,
    yesNo(d.zeroRideDay), d.zeroRideDay ? emptyDayReason(result, d.day) : '',
  ]);
  const t = monthTotals(result);
  const hours = result.days.reduce((n, d) => n + d.hours, 0);
  const total: Row = [
    TOTAL_LABEL, '', hours, result.month.shifts.filter(startsDuty).length, '', t.rides, t.completed,
    t.cancelled, euro(t.fareCents), euro(t.cancelledFeeCents), euro(t.tipCents), t.kmHundredths / 100, '', '',
  ];
  return [[...DAY_HEADERS], ...body, total];
}

const groupHeaders = (label: string, idLabel: string | null): string[] => [
  label, ...(idLabel ? [idLabel] : []), 'Fahrten', 'Abgeschlossen', 'Storniert', 'Fahrpreise (EUR)', 'davon App (EUR)',
  'davon Bar (EUR)', 'Stornogebuehren (EUR)', 'Trinkgeld (EUR)', 'Kilometer',
];

const groupRow = (t: Totals, withId: boolean): Row => [
  t.label, ...(withId ? [t.key === TOTAL_LABEL ? '' : t.key] : []), t.rides, t.completed, t.cancelled, euro(t.fareCents),
  euro(t.appFareCents), euro(t.cashFareCents), euro(t.cancelledFeeCents), euro(t.tipCents), t.kmHundredths / 100,
];

function groupSheetRows(label: string, idLabel: string | null, groups: Totals[], total: Totals): Row[] {
  return [groupHeaders(label, idLabel), ...groups.map(g => groupRow(g, idLabel !== null)), groupRow(total, idLabel !== null)];
}

export function driversSheetRows(result: FullMonthResult): Row[] {
  const groups = totalsByDriver(result.month.rides, result.provenance.settings);
  return groupSheetRows('Fahrer', 'Fahrer-ID', groups, monthTotals(result));
}

export function vehiclesSheetRows(result: FullMonthResult): Row[] {
  const groups = totalsByVehicle(result.month.rides, result.provenance.settings);
  return groupSheetRows('Fahrzeug', null, groups, monthTotals(result));
}

// ── Sheet E: cancellations ─────────────────────────────────────────────────

export const CANCELLED_HEADERS: readonly string[] = [
  'Fahrt-ID', 'Datum', 'Fahrer', 'Kennzeichen', 'Schicht', 'Auftragsuebermittlung', 'Stornogebuehr (EUR)',
  'Finanzstatus', 'Abholort', 'Zielort',
];

/** Every cancelled ride, each with its fee under the company's setting and its financial status. */
export function cancelledSheetRows(result: FullMonthResult): Row[] {
  const s = result.provenance.settings;
  const rows = reportRides(result).filter(r => r.status === 'cancelled').map((r): Row => [
    r.tripId ?? '', dayOfRide(r, s), r.driver.name, r.vehicle.plate, r.shiftId, stampOrEmpty(r.orderTransmittedMs, true),
    euro(cancellationFeeOf(r, s) ?? 0), financialStatus(r, s), r.pickup.label, r.dropoff.label,
  ]);
  return [[...CANCELLED_HEADERS], ...rows];
}

// ── Sheet F: verification, reconciliation, the report's revenue ────────────

const SECTION_RECON = 'Abgleich';
const SECTION_REVENUE = 'Einnahmen des Berichts';
const SECTION_VERIFY = 'Pruefung fuer den Export';
const SECTION_LIMITS = 'Pruefergebnisse und Einschraenkungen';

/** One uniform table: Abschnitt, Posten, Wert, then Gesamt/Differenz/Ergebnis. */
const reconciliationLines = (result: FullMonthResult): Row[] =>
  reconcile(result).map((r): Row => {
    const diff = r.partsSum - r.total;
    return [SECTION_RECON, r.label, r.partsSum, r.total, diff, diff === 0 ? 'OK' : 'ABWEICHUNG'];
  });

/**
 * The report's own revenue, for re-adding from sheet A. It carries no share
 * (29.11.2026, owner): the seeded 30 to 33 % on the simulated fares that sheet
 * F used to print beside it is gone from the calendar month, so a file states
 * one share only, D1's company share on the imported Uber `umsatz` (sheet I,
 * `financialLines`). The line that says so names no figure.
 */
export function revenueLines(result: FullMonthResult): Row[] {
  const { revenue } = result;
  const s = result.provenance.settings;
  const line = (label: string, value: Cell): Row => [SECTION_REVENUE, label, value];
  return [
    line('Fahrten im Bericht', revenue.counts.completed + revenue.counts.cancelled),
    line('Abgeschlossen', revenue.counts.completed),
    line('Storniert', revenue.counts.cancelled),
    line('Fahrpreise (EUR)', euro(revenue.fareCents)),
    line('Stornogebuehren (EUR)', euro(revenue.cancelledFeeCents)),
    line('Trinkgeld (EUR)', euro(revenue.tipCents)),
    line('Kilometer', revenue.km),
    line('Zahlung App (EUR)', euro(revenue.appFareCents)),
    line('Zahlung Bar (EUR)', euro(revenue.cashFareCents)),
    line('Monatssumme Fahrpreise App + Bar (EUR)', euro(revenue.appFareCents + revenue.cashFareCents)),
    line('Stornogebuehr der Firma (EUR)', s.cancellationFeeEnabled ? euro(s.cancellationFeeCents) : 'keine'),
    line('Unternehmensanteil', `kein Anteil auf den Fahrpreisen; nur der Unternehmensanteil laut Firmeneinstellung (D1) auf dem importierten Uber-Umsatz, Blatt ${SHEET_SOURCE}`),
  ];
}

const OUTCOME_TEXT: Record<CheckOutcome, string> = { passed: 'bestanden', failed: 'NICHT BESTANDEN', not_verified: 'nicht geprueft' };

function verificationLines(v: MonthVerification): Row[] {
  const line = (label: string, value: Cell, outcome: Cell = ''): Row => [SECTION_VERIFY, label, value, '', '', outcome];
  return [
    line('Erzeugung', v.generated ? 'erzeugt, keine Regel verletzt' : 'erzeugt mit Regelverstoessen'),
    line('Exportstatus', v.verdict, VERDICT_TEXT[v.verdict]),
    line('Fahrzeiten', v.routing === 'measured' ? 'berechnete Routen' : 'nur Schaetzung (ESTIMATE_ONLY)'),
    ...v.checks.map(c => line(c.label, c.detail, OUTCOME_TEXT[c.outcome])),
  ];
}

function limitLines(result: FullMonthResult): Row[] {
  const c = result.constraintSummary;
  const line = (label: string, value: Cell): Row => [SECTION_LIMITS, label, value];
  const violations: Row[] = result.violations.length > 0
    ? result.violations.map(v => line('Verstoss', v))
    : [line('Verstoesse', 'keine')];
  return [
    line('Einschraenkungen geprueft', c.rows),
    line('davon harte Sperren', c.hardBlocks),
    line('davon manuelle Pruefung', c.humanReview),
    ...(result.constraintConflicts > 0 ? [line('Konflikte zur Pruefung (Blatt H)', result.constraintConflicts)] : []),
    ...(result.noteRides.seen > 0
      ? [line('Fahrten laut Notiz', `${result.noteRides.seen}, davon nicht platziert: ${result.noteRides.notPlaced}`)]
      : []),
    ...(result.provenance.vehicleBindings.seen > 0
      ? [line('Fahrzeugbindungen aus Notizen', `${result.provenance.vehicleBindings.seen}, davon nicht erfuellt: ${result.provenance.vehicleBindings.notHonoured}`)]
      : []),
    line('Verweigerungen der Kapazitaet', result.refusals.length),
    line('Tage ohne Fahrt', result.days.filter(d => d.zeroRideDay).length),
    line('Nicht eingeplante Schichten', result.month.droppedShifts),
    line('Unlesbare Betraege', result.revenue.findings.length),
    line('Leerfahrten (im Betriebsbericht)', result.repositioningSummary.legs),
    ...violations,
  ];
}

export const CHECKS_HEADERS: readonly string[] = ['Abschnitt', 'Posten', 'Wert / Summe der Teile', 'Gesamt', 'Differenz', 'Ergebnis'];

export function checksSheetRows(result: FullMonthResult, verification: MonthVerification = verifyMonth(result)): Row[] {
  return [
    [...CHECKS_HEADERS], ...verificationLines(verification), ...reconciliationLines(result), ...revenueLines(result),
    ...limitLines(result),
  ];
}

// ── Sheet G: the route check ───────────────────────────────────────────────

export const ROUTE_HEADERS: readonly string[] = [
  'Gruppierung', 'Gruppe', 'Fahrt-ID frueher', 'Fahrt-ID spaeter', 'Gleiche Schicht', 'Ende frueher',
  'Beginn spaeter', 'Luecke (s)', 'Fahrzeit Strasse (s)', 'Strecke (km)', 'Sicherheitsreserve (s)',
  'Benoetigt (s)', 'Spielraum (s)', 'Status', 'Grund', 'Quelle',
];

const routeRow = (c: RouteCheck): Row => [
  c.grouping === 'vehicle' ? 'Fahrzeug' : 'Fahrer', c.groupLabel, c.prevTripId, c.nextTripId, yesNo(c.sameShift),
  formatStamp(c.prevEndMs, false), formatStamp(c.nextStartMs, false), c.availableSeconds, c.roadSeconds, c.roadKm,
  c.safetyMarginSeconds, c.requiredSeconds, c.slackSeconds, c.status, c.reason, c.source,
];

/** Every check, no summary rows above it: the header is row 1. */
export function routesSheetRows(result: FullMonthResult): Row[] {
  return [[...ROUTE_HEADERS], ...result.routeChecks.map(routeRow)];
}

// ── Sheets H and H2: events and shift decisions ────────────────────────────

export const EVENT_HEADERS: readonly string[] = [
  'Betrifft', 'Bezeichnung', 'Ereignis', 'Quelle', 'Sicherheit', 'Wirkung', 'Zeitraum', 'Pruefung noetig', 'Grund',
];

const CERTAINTY_WORD: Record<string, string> = {
  confirmed: 'bestaetigt',
  assumed_from_notice_date: 'aus Meldedatum angenommen',
  reported: 'gemeldet',
};
const certaintyWord = (c: string | null): string => (c === null ? '' : (CERTAINTY_WORD[c] ?? c));

function windowText(c: ConstraintDecision): string {
  if (!c.windowStart) return '';
  const from = [c.windowStart, c.windowStartTime].filter(Boolean).join(' ');
  const to = [c.windowEnd ?? c.windowStart, c.windowEndTime].filter(Boolean).join(' ');
  return `${from} bis ${to}`;
}

export function eventsSheetRows(result: FullMonthResult): Row[] {
  const rows = result.constraints.map((c): Row => [
    c.subject === 'driver' ? 'Fahrer' : 'Fahrzeug', c.subjectLabel, c.eventLabel, c.source,
    certaintyWord(c.certainty), c.effect, windowText(c), yesNo(c.needsHumanReview), c.reason,
  ]);
  return [[...EVENT_HEADERS], ...rows, ...noteRideRows(result)];
}

export const NOTE_RIDE_HEADERS: readonly string[] = [
  'Fahrt laut Notiz', 'Notiz', 'Betriebstag', 'Fahrer', 'Kennzeichen', 'Von', 'Nach', 'Kilometer', 'Beginn', 'Ende', 'Platziert', 'Grund',
];

/** One row per typed ride, placed or not, under its own header after a blank row. Empty in a month without typed rides. */
function noteRideRows(result: FullMonthResult): Row[] {
  if (result.noteRides.seen === 0) return [];
  return [
    [],
    [...NOTE_RIDE_HEADERS],
    ...result.noteRides.rows.map((r): Row => [
      r.ride.id, r.ride.noteId, r.day ?? '', r.driverName, r.plate, r.ride.fromAddress, r.ride.toAddress, r.ride.km,
      stampOrEmpty(r.ride.startMs), stampOrEmpty(r.ride.endMs), r.placed ? 'ja' : 'nein',
      r.reason ? `${NOTE_RIDE_REASON_TEXT[r.reason]} (${r.reason})` : '',
    ]),
  ];
}

export const DECISION_HEADERS: readonly string[] = [
  'Tag', 'Kennzeichen', 'Fahrer', 'Ergebnis', 'Code', 'Grund', 'Ereignis', 'Sicherheit', 'Anzahl',
  'Schichtbeginn', 'Schichtende', 'Dienst', 'Teil',
];

const OUTCOME_WORD: Record<ShiftDecision['outcome'], string> = {
  accepted: 'eingeplant',
  accepted_with_review: 'eingeplant, zu pruefen',
  excluded: 'nicht eingeplant',
};

/** A driver's label from the rides (by id), then from the constraint log; the id itself when neither knows him. */
function driverLabels(result: FullMonthResult): Map<string, string> {
  const labels = new Map<string, string>();
  for (const c of result.constraints) if (c.subject === 'driver' && c.subjectId) labels.set(c.subjectId, c.subjectLabel);
  for (const r of result.month.rides) if (r.driver.id) labels.set(r.driver.id, r.driver.name);
  return labels;
}

export function decisionsSheetRows(result: FullMonthResult): Row[] {
  const labels = driverLabels(result);
  const rows = result.decisions.map((d): Row => [
    d.day, d.plate, d.driverId === null ? '' : (labels.get(d.driverId) ?? d.driverId), OUTCOME_WORD[d.outcome],
    d.code, d.reason, d.eventRef ?? '', certaintyWord(d.certainty), d.count,
    stampOrEmpty(d.startMs), stampOrEmpty(d.endMs), d.dutyId ?? '', d.part ?? '',
  ]);
  return [[...DECISION_HEADERS], ...rows];
}

// ── Sheet I: source, settings, marking ─────────────────────────────────────

const SOURCE_HEADERS: readonly string[] = ['Angabe', 'Wert'];

function scalar(v: unknown): Cell {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return yesNo(v);
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

export function settingLines(prefix: string, values: object): Row[] {
  return Object.entries(values).map(([k, v]): Row => [`${prefix}${k}`, scalar(v)]);
}

export function routingLines(result: FullMonthResult): Row[] {
  const p = result.provenance;
  const r = p.routing;
  const rs = result.routeSummary;
  const rp = result.repositioningSummary;
  const base: Row[] = [
    ['Fahrzeitquelle', p.travel.source],
    ['Fahrzeit gemessen', yesNo(p.travel.measured)],
    ['Routenpruefungen gesamt', rs.checks],
    ...Object.entries(rs.byStatus).map(([status, n]): Row => [`Routenpruefungen: ${status}`, n]),
    ['Routenpruefungen: Konflikte (eindeutige Paare)', rs.uniqueConflicts],
    ['Routenpruefungen: nicht pruefbar (eindeutige Paare)', rs.uniqueUnverifiable],
    ['Routenpruefungen: gleiche Adresse', rs.sameAddress],
    ['Leerfahrten gesamt', rp.legs],
    ...Object.entries(rp.byStatus).map(([status, n]): Row => [`Leerfahrten: ${status}`, n]),
    ['Leerfahrten im Wunschfenster 2-5 Minuten', rp.preferredWindow],
    ['Leerfahrten mit Route', rp.withRoute],
    ['Leerfahrten Strecke (km)', rp.roadKm],
  ];
  if (!r) return [...base, ['Routing', 'keine Routing-Angaben uebergeben (Schaetzung ohne Messung)']];
  return [
    ...base,
    ['Routing: Punkte', r.points],
    ['Routing: berechnete Paare', r.routedPairs],
    ['Routing: fehlgeschlagene Paare', r.failedPairs],
    ...Object.entries(r.failuresByReason).map(([reason, n]): Row => [`Routing: Fehler ${reason}`, n]),
    ['Routing: berechnet am', r.computedAt ?? ''],
    ['Adressen geprueft', r.addressesChecked ?? ''],
    ['Adressen behalten', r.addressesKept ?? ''],
    ...Object.entries(r.addressesDroppedByReason ?? {}).map(([reason, n]): Row => [`Adressen verworfen: ${reason}`, n]),
    ['Geocoder-Quelle', r.geocoderSource ?? ''],
  ];
}

/** The fallback line of each reason; `too_few_trips` names the count (the owner's wording, 01.12.2026). */
function tariffStandardText(reason: StandardTariffReason, trips: number | null): string {
  if (reason === 'too_few_trips') return `Standard (zu wenige echte Fahrten: ${trips ?? 0})`;
  return reason === 'not_read' ? 'Standard (echte Fahrten nicht gelesen)' : 'Standard (Messung nicht plausibel)';
}

export const TARIFF_MEASURED_TEXT = 'gemessen aus echten Fahrten der Firma';

const TARIFF_METHOD_TEXT = {
  measured: 'kleinste absolute Abweichungen (LAD, IRLS): Grundpreis + EUR/km x km + EUR/Minute x Minuten; '
    + 'Untergrenze = 5. Perzentil der echten Fahrpreise, vor der Streuung; Streuung je Fahrt 0,90 bis 1,12 (nicht gemessen)',
  standard: 'feste Standardwerte (Rueckfall), nicht gemessen',
} as const;

/** What the tariff never reads, said on both sheets that print it. */
export const TARIFF_NEVER_READS = 'Uber-Umsatz, Unternehmensanteil, Trinkgeld, Bargeld, Einnahmen; der Tarif wird nie an einen Betrag angepasst';

const exclusionsText = (e: TariffExclusions): string =>
  `simuliert ${e.simulated}, nicht abgeschlossen ${e.notCompleted}, ohne Zeiten ${e.noTimes}, ausserhalb ${e.outsideWindow}, `
  + `Fahrpreis unlesbar ${e.fareUnreadable}, km unlesbar ${e.kmUnreadable}, ueber Grenze ${e.overCap}`;

/**
 * The fare tariff the month used (`fareTariff.ts`): measured, or the standard
 * one with the reason, and the values that were applied either way. German
 * report text; the screen says the same in one line through its own keys.
 */
export function fareTariffLines(record: FareTariffRecord): Row[] {
  const t = record.tariff;
  const read = record.trips !== null;
  return [
    ['Tarif', record.source === 'measured' ? TARIFF_MEASURED_TEXT : tariffStandardText(record.reason, record.trips)],
    ['Tarif Grundpreis (EUR)', t.base],
    ['Tarif je km (EUR)', t.perKm],
    ['Tarif je Minute (EUR)', t.perMin],
    ['Tarif Untergrenze vor Streuung (EUR)', t.minFare],
    ['Tarif Zeitraum', read ? `${record.window.firstDay} bis ${record.window.lastDay} (Fahrtbeginn, ${record.window.timeZone})` : 'nicht gelesen'],
    ['Tarif Fahrten gemessen', read ? record.trips : 'nicht gelesen'],
    ['Tarif Methode', TARIFF_METHOD_TEXT[record.source]],
    ['Tarif ausgeschlossen', read ? exclusionsText(record.excluded) : 'nicht gelesen'],
    ['Tarif Kilometerquelle', read ? 'Spalte Kilometer der importierten Fahrt, nur fuer den Tarif gelesen' : 'nicht gelesen'],
    ['Tarif liest nie', TARIFF_NEVER_READS],
  ];
}

const GROSS_UP_STATUS_TEXT: Record<GrossUpStatus, string> = {
  reduced: 'weniger Fahrten (laengere Wartezeit auf den naechsten Auftrag, Dienstzeiten unveraendert)',
  not_reduced: 'Fahrtenzahl unveraendert (der Monat hat nicht mehr Fahrten als das Ziel, oder keine laengere Wartezeit kam ihm naeher)',
};

const MEAN_FARE_SOURCE_TEXT: Record<GrossUpMeanFareSource, string> = {
  measured_band: 'echte Fahrten der Firma (gemessenes Band)',
  month_fares: 'Fahrpreise des Monats zum Standardtarif (keine echten Fahrten gemessen)',
};

const euros = (cents: number): string => (cents / 100).toFixed(2);

/**
 * The gross-up of the month (owner, 13.12.2026), only when the month has one:
 * the fares show what the customer paid before Uber's commission, Umsatz / (1 - r),
 * with r the month's rate (the same figure the share line uses). A month without
 * a gross-up writes no row here, as a month without typed rides writes none.
 */
export function grossUpLines(p: FullMonthResult['provenance']): Row[] {
  const g = p.grossUp;
  if (!g) return [];
  return [
    ['Fahrpreise als Brutto (Kundenpreis vor Uber-Provision)', 'Ja'],
    ['Uber-Provision r (%)', g.rateBasisPoints / 100],
    ['Umsatz netto laut Uber (EUR)', euros(g.netUmsatzCents)],
    ['Ziel Fahrpreise brutto = Umsatz / (1 - r) (EUR)', euros(g.grossTargetCents)],
    ['Mittlerer Fahrpreis (EUR)', g.meanFareCents === null ? 'nicht ermittelt (keine abgeschlossene Fahrt)' : euros(g.meanFareCents)],
    ['Mittlerer Fahrpreis, Herkunft', MEAN_FARE_SOURCE_TEXT[g.meanFareSource]],
    ['Fahrten bei bisheriger Wartezeit', g.rideCountBefore],
    ['Fahrten Ziel (Brutto / mittlerer Fahrpreis)', g.rideCountTarget ?? 'nicht ermittelt (keine abgeschlossene Fahrt)'],
    ['Fahrten im Monat (abgeschlossen)', g.rideCountAfter],
    ['Wartezeit-Faktor (Median bis zum naechsten Auftrag)', g.waitMedianScale],
    ['Durchschnitt je Fahrt im gemessenen Band (25.-75. Perzentil)', g.averageInBand === null ? 'nicht gemessen' : yesNo(g.averageInBand)],
    ['Brutto Fahrtenzahl', GROSS_UP_STATUS_TEXT[g.status]],
  ];
}

export const BASE_SOURCE_TEXT: Record<NonNullable<FullMonthResult['provenance']['base']['source']> | 'none', string> = {
  saved_point: 'gespeicherter Punkt (Fahrtenanalyse)',
  company_address: 'aus der Firmenadresse abgeleitet, auf Hausnummer genau geocodiert',
  none: 'nicht angegeben (CONFIGURATION_REQUIRED)',
};

/** The financial reconciliation's headline: its status, why, the tips and the share, never booked. */
export function financialLines(result: FullMonthResult): Row[] {
  const f = result.financial;
  return [
    ['Finanzabgleich mit Uber (getrennt vom Exportstatus)', f.status],
    ['Finanzabgleich Gruende', f.reasons.join(', ')],
    ['Uber-Zahlen gelesen', yesNo(f.uberRead)],
    ['Trinkgeld laut Uber (EUR)', euro(f.totals.tipsImportedCents)],
    ['Trinkgeld auf simulierte Fahrten verteilt (EUR, SIMULIERT)', euro(f.totals.tipsAllocatedCents)],
    ['Trinkgeld nicht verteilt (EUR)', euro(f.totals.tipsUnallocatedCents)],
    ['Trinkgeld-Rest (EUR, angezeigt, nicht auf Fahrten)', euro(f.totals.tipsRemainderCents)],
    ['Anteil: Grundlage', 'Uber-Umsatz je Fahrer und Betriebstag (importiert); Aktionen und Trinkgeld daneben, nicht darin'],
    ['Anteil: Bedeutung', `${SHARE_MEANING_TEXT[f.share.meaning]} (D1) - berechnet und angezeigt, nicht gebucht, nicht in den Fahrpreisen`],
    ['Unternehmensanteil berechnet (EUR, Summe der Tage)', euro(f.totals.shareCents)],
  ];
}

export function sourceSheetRows(result: FullMonthResult, verification: MonthVerification = verifyMonth(result)): Row[] {
  const p = result.provenance;
  return [
    [...SOURCE_HEADERS],
    ['Kennzeichnung', SIMULATED_NOTICE],
    ['Hinweis', 'Die Fahrten dieser Datei sind simuliert. Sie sind kein Nachweis tatsaechlich durchgefuehrter Fahrten.'],
    ['Simuliert', yesNo(p.simulated)],
    ['Exportstatus', `${verification.verdict} - ${VERDICT_TEXT[verification.verdict]}`],
    ['Lauf-ID', p.runId],
    ['Firma (Mandant)', p.tenantId ?? ''],
    ['Generatorversion', p.generatorVersion],
    ['Seed', p.seed],
    ['Jahr', p.year],
    ['Monat', p.month],
    ...(p.range ? [['Zeitraum', rangeLabelDe(p.range)] as Row] : []),
    ['Eingabequelle', 'period_driven: Tage aus dem Kalender, Einnahmen erzeugt, keine Messung'],
    ['Schichten je Fahrzeug und Tag', p.shiftsPerVehicleDay],
    ['Betriebssitz', p.base.label],
    ['Betriebssitz Herkunft', BASE_SOURCE_TEXT[p.base.source ?? 'none']],
    ['Betriebssitz Breite', p.base.lat],
    ['Betriebssitz Laenge', p.base.lon],
    ['Rueckkehr zum Betriebssitz am Schichtende', yesNo(p.returnToBase)],
    // The real trips are records; this file holds the simulation only and names how many it left alone.
    // Cars with no Fahrzeugtyp: the column Fahrzeugtyp reads the word Mietwagen there (07.12.2026).
    ...(p.vehiclesWithoutType.length > 0 ? [['Fahrzeuge ohne Fahrzeugtyp (Spalte schreibt Mietwagen)', p.vehiclesWithoutType.join(', ')] as Row] : []),
    [`Echte Fahrten im ${p.range ? 'Zeitraum' : 'Monat'} (IMPORTIERT, unveraendert, nicht in dieser Datei)`, p.realTrips ? p.realTrips.trips : 'nicht gelesen'],
    ['Fahrertage mit echten Fahrten (nicht simuliert)', p.realTrips ? p.realTrips.driverDays : 'nicht gelesen'],
    ['Echte Fahrten ohne eindeutigen Fahrer', p.realTrips ? p.realTrips.unattributed : 'nicht gelesen'],
    ['Echte Fahrten mit unlesbarem Betrag', p.realTrips ? p.realTrips.unreadableAmounts : 'nicht gelesen'],
    // The fare tariff, measured from the company's real trips or the standard one with its reason (01.12.2026).
    ...fareTariffLines(p.fareTariff),
    // Study mode (owner request 02.12.2026): whether fares were calibrated to a target Umsatz
    ['Studienmodus', p.studyMode ? (p.studyMode.enabled ? 'JA' : 'NEIN') : 'nicht uebergeben'],
    ['Ziel-Umsatz (EUR)', p.studyMode?.enabled && p.studyMode.targetUmsatzCents ? (p.studyMode.targetUmsatzCents / 100).toFixed(2) : ''],
    ['Skalierungsfaktor', p.studyMode?.enabled && p.studyMode.scaleFactor ? p.studyMode.scaleFactor.toFixed(4) : ''],
    // The gross-up (owner, 13.12.2026): the target above is Umsatz / (1 - r), not the Umsatz.
    ...grossUpLines(p),
    // Section 5 and 6: the money against Uber, a status of its own beside the export status (D10).
    ...financialLines(result),
    ...settingLines('Einstellung ', p.settings),
    ...settingLines('Option ', p.options),
    ...settingLines('Eingabe ', p.inputs),
    ...routingLines(result),
  ];
}

// ── Assembly ───────────────────────────────────────────────────────────────

/** Excel cannot store C0 control characters and the service refuses the file; a stray one in a label must not cost the export. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

export function toPayloadCell(cell: Cell): PayloadCell {
  if (typeof cell === 'string') return cell.replace(CONTROL_CHARS, ' ').slice(0, CONTRACT_LIMITS.maxStringLength);
  if (typeof cell === 'number' && !Number.isFinite(cell)) return String(cell);
  return cell;
}

/** What a payload costs against the contract, so a too-large month fails here and says why. */
export interface PayloadCost { sheets: number; cells: number; maxRows: number; maxColumns: number; bytes: number }

export function payloadCost(payload: WorkbookPayload): PayloadCost {
  let cells = 0;
  let maxRows = 0;
  let maxColumns = 0;
  for (const sheet of payload.sheets) {
    maxRows = Math.max(maxRows, sheet.rows.length);
    for (const row of sheet.rows) { cells += row.length; maxColumns = Math.max(maxColumns, row.length); }
  }
  return { sheets: payload.sheets.length, cells, maxRows, maxColumns, bytes: new TextEncoder().encode(JSON.stringify(payload)).length };
}

/** A German sentence for the first limit the payload would break, or null. */
export function contractProblem(cost: PayloadCost): string | null {
  const L = CONTRACT_LIMITS;
  if (cost.sheets > L.maxSheets) return `Der Bericht hat ${cost.sheets} Blaetter, erlaubt sind ${L.maxSheets}.`;
  if (cost.maxRows > L.maxRowsPerSheet) return `Ein Blatt hat ${cost.maxRows} Zeilen, erlaubt sind ${L.maxRowsPerSheet}.`;
  if (cost.maxColumns > L.maxColumns) return `Ein Blatt hat ${cost.maxColumns} Spalten, erlaubt sind ${L.maxColumns}.`;
  if (cost.cells > L.maxCells) return `Der Bericht hat ${cost.cells} Zellen, erlaubt sind ${L.maxCells}. Bitte einen kleineren Monat waehlen.`;
  if (cost.bytes > L.maxBodyBytes) return `Der Bericht ist ${cost.bytes} Bytes gross, erlaubt sind ${L.maxBodyBytes}.`;
  return null;
}

/**
 * Labelled sheets, the notice sheet last, checked against the contract. Shared
 * by both reports of a month, so both carry the label the same way.
 */
export function assemblePayload(tables: ReadonlyArray<readonly [string, Row[]]>): WorkbookPayload {
  const sheets = tables.map(([name, rows]) => ({
    name,
    header: true as const,
    rows: labelled(rows).map(r => r.map(toPayloadCell)),
  }));
  // Last, so the data stays first; it is a single cell whose text opens with the label.
  sheets.push({ name: SIMULATED_SHEET_NAME, header: true as const, rows: [[SIMULATED_NOTICE]] });
  const payload: WorkbookPayload = { version: CONTRACT_VERSION, sheets };
  const problem = contractProblem(payloadCost(payload));
  if (problem) throw new Error(problem);
  return payload;
}

/** The verdict in the file's own name, so a file that was not validated cannot pass for one that was. */
export function reportFileName(kind: string, result: FullMonthResult, verification: MonthVerification): string {
  const p = result.provenance;
  const routing = verification.routing === 'estimate' ? '_ESTIMATE_ONLY' : '';
  return simulatedFileName(`${kind}_${periodFileTag(p.year, p.month, p.range)}_${p.seed}_${verification.verdict}${routing}.xlsx`);
}

/** What the simulator's Fahrtenbuch report needs from the company to be named like Uber's file. */
export interface ReportNaming {
  /** The company's Uber organisation uuid as Reidey reported it, or null when none is known. */
  uberOrgUuid: string | null;
}

/** The shape the database's CHECK holds the stored value to: lower case, 8-4-4-4-12. */
const UBER_ORG_UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type ReportNameBasis = 'uber' | 'org_uuid_missing' | 'not_validated';

/**
 * Why the report carries the name it does. Uber's name needs both a uuid of the
 * stored shape and a month that passed every mandatory check; a missing id is
 * named first because the operator can fix it and the verdict is the month's.
 */
export function reportNameBasis(verification: MonthVerification, naming?: ReportNaming | null): ReportNameBasis {
  const uuid = naming?.uberOrgUuid ?? null;
  if (uuid === null || !UBER_ORG_UUID_SHAPE.test(uuid)) return 'org_uuid_missing';
  return verification.verdict === 'VALIDATED_FOR_EXPORT' ? 'uber' : 'not_validated';
}

/**
 * `<YYYY-MM-01>_<YYYY-MM-DD last day>_Fahrtenbuch_<uuid>.xlsx`, from the month's own year and month only;
 * the two days of the range when chosen days were generated.
 */
export function uberStyleFileName(year: number, month: number, uberOrgUuid: string, range?: DayRange): string {
  if (range) return `${range.from}_${range.to}_Fahrtenbuch_${uberOrgUuid}.xlsx`;
  const mm = String(month).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${mm}-01_${year}-${mm}-${String(lastDay).padStart(2, '0')}_Fahrtenbuch_${uberOrgUuid}.xlsx`;
}

/** The Fahrtenbuch report's name: Uber's when `reportNameBasis` allows it, else `reportFileName`'s, unchanged. */
export function fahrtenbuchReportFileName(
  result: FullMonthResult,
  verification: MonthVerification,
  naming?: ReportNaming | null,
): string {
  if (reportNameBasis(verification, naming) !== 'uber') return reportFileName('Monatsbericht', result, verification);
  const p = result.provenance;
  return uberStyleFileName(p.year, p.month, naming!.uberOrgUuid!, p.range);
}

/** The tables of the checks, in `CHECK_SHEET_ORDER`; the operational report adds its own and the source sheet. */
export function checkTables(
  result: FullMonthResult,
  verification: MonthVerification = verifyMonth(result),
): Array<[string, Row[]]> {
  return [
    [SHEET_RIDES, ridesSheetRows(result)],
    [SHEET_DAYS, daysSheetRows(result)],
    [SHEET_DRIVERS, driversSheetRows(result)],
    [SHEET_VEHICLES, vehiclesSheetRows(result)],
    [SHEET_CANCELLED, cancelledSheetRows(result)],
    [SHEET_CHECKS, checksSheetRows(result, verification)],
    [SHEET_ROUTES, routesSheetRows(result)],
    [SHEET_EVENTS, eventsSheetRows(result)],
    [SHEET_DECISIONS, decisionsSheetRows(result)],
  ];
}

// ── The Fahrtenbuch report: one sheet, Uber's 18 columns ───────────────────

/**
 * What Uber's export writes in a cell that has no value: the two-character null
 * marker the importer reads as an empty cell (`isMissingCell`, and the parser's
 * own fixtures write it in `Geplante Abholzeit`, in the clock times of a
 * cancelled ride and in its driver). Used only where the generator has no value
 * to write, never to hide one it has.
 */
export const FAHRTENBUCH_NO_VALUE = '\\N';

/** The words the importer already reads: `abgeschlossen`, a cancel word, `Bar`, and anything else as online. */
// Uber's own word for the in-app payment, measured on staging 08.12.2026.
const BOOK_PAYMENT_WORD: Record<SimRide['payment'], string> = { App: 'App', Bar: 'Bar' };

/** `lat lon`, a dot as the decimal point and six decimals, as the return check reads the column. */
const positionText = (p: { lat: number; lon: number }): string => `${p.lat.toFixed(6)} ${p.lon.toFixed(6)}`;

const stampOrNoValue = (ms: number | null, millis = false): string =>
  (ms === null ? FAHRTENBUCH_NO_VALUE : formatStamp(ms, millis));

/**
 * One ride in Uber's 18 columns, then the label.
 *
 * A cancelled ride has no clock times, no destination and no kilometres; its
 * Fahrpreis is the company's cancellation fee when it charges one and 0 when it
 * does not (the importer reads `0`, an empty cell and the null marker as the
 * same 0, and keeps a cancelled ride's fee as its price). Its Trinkgeld and
 * Kilometer are 0 for the same reason. Nothing is drawn for a ride that did not
 * happen, so the Zielort the generator picked for it is not written.
 */
function bookRow(ride: SimRide, s: SimulationTenantSettings): Row {
  const done = ride.status === 'completed';
  const fee = cancellationFeeOf(ride, s);
  return [
    formatStamp(ride.orderReceivedMs, true), formatStamp(ride.orderTransmittedMs, true),
    stampOrNoValue(ride.plannedPickupMs, true), formatStamp(ride.orderTransmittedMs, false).slice(0, 10),
    STATUS_WORD[ride.status], ride.note ? '' : positionText(ride.vehiclePosition),
    stampOrNoValue(ride.startMs), stampOrNoValue(ride.endMs), ride.vehicle.plate,
    ride.vehicle.type || FAHRTENBUCH_NO_VALUE, ride.driver.name,
    done ? ride.fare : euro(fee ?? 0), done ? ride.tip : 0, done ? ride.km : 0,
    BOOK_PAYMENT_WORD[ride.payment], ride.pickup.label, done ? ride.dropoff.label : FAHRTENBUCH_NO_VALUE,
    yesNo(ride.prebooked), SIMULATED_LABEL_VALUE,
  ];
}

/**
 * Row 1 is the importer's own 18 headers (imported, never copied) and `Kennzeichnung` in column S.
 * The month's real rides stand between the generated ones in time order as IMPORTIERT rows, unchanged
 * (`realBookRows.ts`); the generated rows keep their order, and a month with no real ride is the old array.
 */
export function bookRows(result: FullMonthResult): Row[] {
  const s = result.provenance.settings;
  return [
    [...FAHRTENBUCH_ORIGINAL_COLUMNS, SIMULATED_LABEL_HEADER],
    ...mergeBookRows(reportRides(result).map(ride => ({ ride, row: bookRow(ride, s) })), result),
  ];
}

/** The book's payload: the rows, one empty row, then the notice in column A. Checked against the contract. */
export function assembleBookPayload(rows: Row[], studyModeEnabled: boolean = false, realRows: boolean = false): WorkbookPayload {
  const noticeRows: Row[] = [[SIMULATED_NOTICE]];
  if (realRows) noticeRows.push([REAL_ROWS_NOTICE]);
  if (studyModeEnabled) {
    noticeRows.push([STUDY_MODE_NOTICE]);
  }
  const sheetRows = [...rows, [], ...noticeRows].map(r => r.map(toPayloadCell));
  const payload: WorkbookPayload = {
    version: CONTRACT_VERSION,
    sheets: [{ name: FAHRTENBUCH_REPORT_SHEET_NAME, header: true, rows: sheetRows }],
  };
  const problem = contractProblem(payloadCost(payload));
  if (problem) throw new Error(problem);
  return payload;
}

/**
 * The Fahrtenbuch report of a simulated month, as the payload the export
 * service writes: ONE sheet, `Sheet1` like Uber's export (owner, 07.12.2026),
 * in Uber's 18 columns (owner, 01.12.2026: "only 1 page", the cancellation in
 * the Fahrpreis column too). It still says SIMULIERT inside the data, two ways,
 * each enough alone for `findSimulationMarker`: the `Kennzeichnung` column S
 * with SIMULIERT in every row, and the notice sentence under the data (the
 * marker also still refuses a sheet NAMED SIMULIERT). It is never a file a
 * real Fahrtenbuch import takes.
 *
 * Everything else the month produced (the breakdowns, the checks, the route
 * sheet, the decisions) is in the operational report. Throws a German message
 * when the month is larger than the contract carries.
 */
export function buildMonthReport(
  result: FullMonthResult,
  verification: MonthVerification = verifyMonth(result),
  naming?: ReportNaming | null,
): MonthReport {
  return {
    fileName: fahrtenbuchReportFileName(result, verification, naming),
    payload: assembleBookPayload(bookRows(result), result.provenance.studyMode?.enabled ?? false, bookHasRealRows(result)),
  };
}
