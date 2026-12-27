/**
 * The one-page "Monatsübersicht Arbeitsstunden" for the Steuerberater (brief of
 * 09.12.2026): per driver the month's hours and the night, Sunday and holiday
 * hours, from the Stundennachweise.
 *
 * Pure: no database, no `t()`, no clock of its own, no jsPDF. Two producers (the
 * simulator's ZIP and the plan's documents step) hand it the per-driver sheets
 * the builder made, and one renderer draws the result.
 *
 * ## One source
 *
 * Every figure printed is `formatPlanHours(sheet.totals.<x>)` of a sheet
 * `buildMonthlyPlanStundennachweise` made. Nothing is recomputed from blocks or rides, and
 * `computePlanDriverHours` (the removed payroll summary's fallback, which cut
 * Grundlohn at 06:00–20:00) is called nowhere. A zero prints `0,00`: a blank cell
 * on a summary reads as "not computed".
 *
 * ## What the columns are
 *
 * Grundlohn is the sheet's Grundlohn total, the driver's whole worked time. The
 * five "davon" columns are subsets of it and are never added to each other: a
 * Sunday hour at 23:00 is in Nacht 23–06 and in Sonntag. On a holiday the sheet's
 * Sonntag is 0 (Feiertag wins), and the minutes on 25.12., 26.12. and 01.05. and
 * on 24.12. from 14:00 are in Feiertag AND in Weihn. / 1. Mai; 31.12. from 14:00
 * is in Feiertag only. The Summe row adds one column over the drivers, never across.
 *
 * ## What it deliberately leaves out
 *
 * No money, no rate, no percentage applied: the ceilings in the §3b box are the
 * product's rates (owner, 09.12.2026), which are the § 3b ceilings. No Samstag column (owner, 09.12.2026): the sheet
 * computes `totals.samstag` and prints it nowhere, and so does this. The night
 * window is the sheet's, 23:00–06:00, and Lohnart 1501 is the sheet's 00:00–04:00
 * of work begun before 0 Uhr. § 3b Abs. 3 EStG is applied by the classifier since
 * 09.12.2026 (owner): 00:00–04:00 of work begun at or after 0 Uhr is in Nacht
 * 23–06, and 00:00–04:00 after a Sunday or a holiday is in Sonntag or Feiertag
 * when the work began before 0 Uhr. Reading note 5 says both on the paper.
 */
import { MONTHS_DE } from '../fahreruebersichtColumns';
import { PREMIUM_KEYS, PREMIUM_RATES } from '../premiumRates';
import {
  formatPlanHours,
  planningNoticeLine,
  type MonthlyPlanStundennachweis,
} from '../monthlyPlanStundennachweis';
import { SIMULATED_SHORT_NOTICE } from '../simulatedRides/marker';
import { SIMULATED_SHEET_NOTICE } from '../simulatedRides/stundennachweisFromSim';

export const HOURS_SUMMARY_TITLE = 'Monatsübersicht Arbeitsstunden';
export const HOURS_SUMMARY_SUBTITLE = 'Zusammenfassung der Stundennachweise aller Fahrer – eine Seite für die Lohnabrechnung';
/** The label over the five subset columns. */
export const HOURS_SUMMARY_GROUP_LABEL = 'davon (Zuschlagsstunden – Teilmengen des Grundlohns, nicht addieren)';
/** First word of the group label: the bold part. */
export const HOURS_SUMMARY_GROUP_KEY = 'davon';

export type HoursSummaryColumnKey =
  | 'nr' | 'personalnummer' | 'driverName' | 'total'
  | 'night' | 'night04' | 'sunday' | 'holiday' | 'christmas';

export interface HoursSummaryColumn {
  key: HoursSummaryColumnKey;
  /** Exactly as printed. */
  header: string;
  /** True for the five columns under the "davon" heading. */
  subset: boolean;
  numeric: boolean;
}

/** The nine columns, in order. No Samstag, no day count, no money, no manual column. */
export const HOURS_SUMMARY_COLUMNS: readonly HoursSummaryColumn[] = [
  { key: 'nr', header: 'Nr.', subset: false, numeric: false },
  { key: 'personalnummer', header: 'Personalnr.', subset: false, numeric: false },
  { key: 'driverName', header: 'Fahrername', subset: false, numeric: false },
  { key: 'total', header: 'Grundlohn', subset: false, numeric: true },
  { key: 'night', header: 'Nacht 23–06 Uhr (ohne LA 1501 · LA 1500)', subset: true, numeric: true },
  { key: 'night04', header: 'Nacht 00–04 Uhr (LA 1501)', subset: true, numeric: true },
  { key: 'sunday', header: 'Sonntag (LA 1510)', subset: true, numeric: true },
  { key: 'holiday', header: 'Feiertag (gesetzlich; 31.12. ab 14 Uhr)', subset: true, numeric: true },
  { key: 'christmas', header: 'Weihn. / 1. Mai (24.12. ab 14 Uhr)', subset: true, numeric: true },
];

/** The statute box: § 3b EStG's windows and tax-free ceilings, read from `PREMIUM_RATES`: the product's rates (owner, 09.12.2026), which are the § 3b ceilings. */
export const STATUTE_BOX = {
  title: 'Zeitfenster der Zuschlagsstunden (§ 3b EStG)',
  headers: ['Spalte', 'Zeitraum', 'steuerfrei bis'],
  rows: PREMIUM_KEYS.map(key => [PREMIUM_RATES[key].label, PREMIUM_RATES[key].window, `${PREMIUM_RATES[key].percent} %`]),
  closing: 'Der Nachtzeitraum ist 23:00–06:00 Uhr und für alle Unternehmen gleich; er liegt im gesetzlichen Fenster des § 3b EStG (20:00–06:00 Uhr) und ist daher voll steuerfrei. '
    + 'Das Blatt weist nur Stunden aus; den Zuschlagssatz wendet die Lohnabrechnung an.',
} as const;

export const READING_NOTES_TITLE = 'Lesehinweise';
export const READING_NOTES: readonly string[] = [
  'Grundlohn ist die Arbeitszeit des Fahrers im Monat – dieselbe Zahl wie die Summenzeile seines Stundennachweises.',
  'Die davon-Spalten sind Teilmengen des Grundlohns und werden nicht addiert: eine Stunde am Sonntag um 23 Uhr zählt in Nacht 23–06 und in Sonntag.',
  'Fällt ein Feiertag auf einen Sonntag, steht die Zeit nur unter Feiertag. Die Stunden am 25.12., 26.12., 01.05. und am 24.12. ab 14:00 Uhr stehen unter Feiertag und zusätzlich unter Weihn. / 1. Mai (dieselben Stunden, höherer Satz); der 31.12. ab 14:00 Uhr steht nur unter Feiertag.',
  'Jede Zeile ist mit dem Stundennachweis des Fahrers (eine Seite je Fahrer, Tag für Tag) abgestimmt – eine Quelle, gleiche Zahlen.',
  'Nacht 00–04 zählt nur Arbeit, die vor 0 Uhr begann; begann sie ab 0 Uhr, stehen diese Stunden unter Nacht 23–06. Begann die Arbeit an einem Sonntag oder Feiertag vor 0 Uhr, stehen ihre Stunden bis 04:00 Uhr des Folgetags unter Sonntag bzw. Feiertag (§ 3b Abs. 3 EStG).',
];

export type HoursSummaryProvenance =
  | { kind: 'planung'; /** True when a ride behind the plan is simulated: the sheet says so too. */ simulated?: boolean }
  | { kind: 'simuliert'; shifts: number; rides: number };

export interface HoursSummaryWithheld {
  driverName: string;
  reasons: readonly string[];
}

export interface BuildMonthlyHoursSummaryInput {
  /** The chosen days, when the sheets cover only part of the month (24.12.2026). */
  rangeLabel?: string;
  year: number;
  /** 1–12. */
  month: number;
  companyName: string;
  generatedAt: Date;
  /** The builder's own objects, exportable ones only. */
  sheets: readonly MonthlyPlanStundennachweis[];
  withheld: readonly HoursSummaryWithheld[];
  /**
   * Lines that name, per driver, the days whose times come from real rides (simulated month, 27.12.2026).
   * Printed under the table, before `Nicht enthalten`. None: nothing printed.
   */
  importedLines?: readonly string[];
  /** Whole `Nicht enthalten: …` lines added after the withheld drivers': real rides that count in no sheet. */
  notCounted?: readonly string[];
  /** Keyed by driver id. The value is the number from the driver file, never an id. */
  personalnummerByDriverId: ReadonlyMap<string, string>;
  provenance: HoursSummaryProvenance;
}

export interface HoursSummaryRow {
  driverId: string;
  /** One formatted cell per column, in `HOURS_SUMMARY_COLUMNS` order. */
  cells: string[];
}

export interface MonthlyHoursSummary {
  year: number;
  month: number;
  monthLabel: string;
  companyName: string;
  title: string;
  /** `<Monat Jahr> · <Unternehmen>`. */
  periodLine: string;
  subtitle: string;
  /** The notice lines above the title, first line first. */
  noticeLines: string[];
  columns: readonly HoursSummaryColumn[];
  rows: HoursSummaryRow[];
  /** The Summe row: same cell layout; Nr. and Personalnr. are empty. */
  summe: string[];
  /** `<Name>: Zeiten vom … aus echten Fahrten (IMPORTIERT), …`, one line per driver with real days. */
  importedLines: string[];
  /** `Nicht enthalten: <Name> – <Grund>`, one line per driver left out, then the real rides counted nowhere. */
  notIncluded: string[];
  /** True when every page of the document must carry the SIMULIERT stamp. */
  simulated: boolean;
  /** `Erstellt: DD.MM.YYYY HH:MM`. */
  createdLabel: string;
  /** The footer line: created, data basis, source of Personalnr. */
  footerLine: string;
  provenance: HoursSummaryProvenance;
}

/** Hours for a cell: the sheet's formatter, and `0,00` where it answers blank. */
export function summaryHours(minutes: number): string {
  return formatPlanHours(minutes) || '0,00';
}

function berlinParts(at: Date): Record<string, string> {
  const parts = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(at);
  return Object.fromEntries(parts.map(p => [p.type, p.value]));
}

/** `DD.MM.YYYY HH:MM` on Europe/Berlin's clock, whatever the browser's zone. */
export function createdLabel(at: Date): string {
  const p = berlinParts(at);
  return `Erstellt: ${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}

function dataBasis(provenance: HoursSummaryProvenance): string {
  return provenance.kind === 'simuliert'
    ? `simulierter Monat, ${provenance.shifts} Schichten, ${provenance.rides} Fahrten`
    : 'bestätigter Monatsplan';
}

function noticeLinesFor(input: BuildMonthlyHoursSummaryInput): string[] {
  const { provenance } = input;
  if (provenance.kind === 'simuliert') return [SIMULATED_SHEET_NOTICE];
  const lines = [planningNoticeLine(input.generatedAt)];
  if (provenance.simulated) lines.push(SIMULATED_SHORT_NOTICE);
  return lines;
}

/** A number from the driver file, or blank. A blank or whitespace value is no number. */
function numberFor(input: BuildMonthlyHoursSummaryInput, driverId: string): string {
  return input.personalnummerByDriverId.get(driverId)?.trim() ?? '';
}

type MinuteTotals = Pick<MonthlyPlanStundennachweis['totals'],
  'grundlohn' | 'nachtarbeit' | 'nacht04' | 'sonntag' | 'feiertag' | 'weihnachten'>;

/** The six hour cells of a row, in column order: every one the sheet's own total. */
function hourCells(totals: MinuteTotals): string[] {
  return [
    summaryHours(totals.grundlohn),
    summaryHours(totals.nachtarbeit),
    summaryHours(totals.nacht04),
    summaryHours(totals.sonntag),
    summaryHours(totals.feiertag),
    summaryHours(totals.weihnachten),
  ];
}

function rowFor(input: BuildMonthlyHoursSummaryInput, sheet: MonthlyPlanStundennachweis, index: number): HoursSummaryRow {
  const [total, ...rest] = hourCells(sheet.totals);
  return {
    driverId: sheet.driverId,
    cells: [String(index + 1), numberFor(input, sheet.driverId), sheet.driverName, total, ...rest],
  };
}

function summeFor(sheets: readonly MonthlyPlanStundennachweis[]): string[] {
  const sum = (pick: (s: MonthlyPlanStundennachweis) => number): number => sheets.reduce((acc, s) => acc + pick(s), 0);
  const [total, ...rest] = hourCells({
    grundlohn: sum(s => s.totals.grundlohn),
    nachtarbeit: sum(s => s.totals.nachtarbeit),
    nacht04: sum(s => s.totals.nacht04),
    sonntag: sum(s => s.totals.sonntag),
    feiertag: sum(s => s.totals.feiertag),
    weihnachten: sum(s => s.totals.weihnachten),
  });
  return ['', '', `Summe (${sheets.length} Fahrer)`, total, ...rest];
}

function notIncludedLine(w: HoursSummaryWithheld): string {
  const reason = w.reasons.length > 0 ? w.reasons.join(' ') : 'Die Zahlen sind unvollständig.';
  return `Nicht enthalten: ${w.driverName} – ${reason}`;
}

export function buildMonthlyHoursSummary(input: BuildMonthlyHoursSummaryInput): MonthlyHoursSummary {
  const monthLabel = `${MONTHS_DE[input.month - 1] ?? 'Monat'} ${input.year}`;
  const company = input.companyName.trim();
  const created = createdLabel(input.generatedAt);
  return {
    year: input.year,
    month: input.month,
    monthLabel,
    companyName: company,
    title: HOURS_SUMMARY_TITLE,
    periodLine: [monthLabel, input.rangeLabel, company].filter(Boolean).join(' · '),
    subtitle: HOURS_SUMMARY_SUBTITLE,
    noticeLines: noticeLinesFor(input),
    columns: HOURS_SUMMARY_COLUMNS,
    rows: input.sheets.map((sheet, i) => rowFor(input, sheet, i)),
    summe: summeFor(input.sheets),
    importedLines: [...(input.importedLines ?? [])],
    notIncluded: [...input.withheld.map(notIncludedLine), ...(input.notCounted ?? [])],
    simulated: input.provenance.kind === 'simuliert' || input.provenance.simulated === true,
    createdLabel: created,
    footerLine: `${created} · Datenstand: ${dataBasis(input.provenance)} · Personalnr. aus der Fahrerkartei`,
    provenance: input.provenance,
  };
}

/**
 * Splits a plan's sheet set into the sheets that print and the drivers named under
 * the table. A driver the plan gave no block has an exportable but EMPTY sheet; a
 * row of zeros would claim the driver worked no hours, so the driver is named under
 * the table instead, like the Stundennachweis picker leaves such a driver out.
 */
export function splitPlanSheets(drivers: readonly MonthlyPlanStundennachweis[]): {
  sheets: MonthlyPlanStundennachweis[];
  withheld: HoursSummaryWithheld[];
} {
  const sheets: MonthlyPlanStundennachweis[] = [];
  const withheld: HoursSummaryWithheld[] = [];
  for (const doc of drivers) {
    if (!doc.exportable) {
      withheld.push({ driverName: doc.driverName, reasons: doc.problems.filter(p => p.blocking).map(p => p.detail) });
    } else if (doc.assignedBlockCount === 0) {
      withheld.push({ driverName: doc.driverName, reasons: ['Der Planung ist kein Block zugeteilt.'] });
    } else {
      sheets.push(doc);
    }
  }
  return { sheets, withheld };
}
