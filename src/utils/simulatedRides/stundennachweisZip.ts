/**
 * The ZIP behind "Fahrtenbuch + Stundennachweise": the Fahrtenbuch workbook
 * exactly as the export service returned it, plus one PDF per driver and one page
 * of monthly hours summary built from the same sheet set.
 *
 * The workbook is never written here. It comes from `deps.fetchWorkbook` (the
 * export service) and is stored byte for byte; when that call fails this throws
 * and no ZIP exists (CLAUDE.md, "The Excel export service": no fallback, ever).
 * The PDFs are rendered by `deps.renderPdf`, lazily, so this module and its tests
 * need no canvas. Nothing is stored, mailed or booked.
 */
import { periodFileTag, rangeLabelDe } from './period';
import JSZip from 'jszip';
import type { WorkbookPayload } from '../../lib/workbookContract';
import type { StundennachweisExportData } from '../stundennachweisPdfExport';
import type { FullMonthResult } from './fullMonth';
import { buildMonthReport, type ReportNaming } from './monthWorkbook';
import { buildSimulatedStundennachweise, type SimulatedSheetSet } from './stundennachweisFromSim';
import { simulatedFileName } from './marker';
import { buildMonthlyHoursSummary, type MonthlyHoursSummary } from '../hoursSummary/monthlyHoursSummary';
import { importedDaysLine } from './realTripBlocks';

export interface ZipDeps {
  /** The export service's call: the complete workbook, or a throw. */
  fetchWorkbook: (payload: WorkbookPayload) => Promise<Blob>;
  /** Renders one Stundennachweis PDF. */
  renderPdf: (data: StundennachweisExportData) => Promise<Blob> | Blob;
  /** Renders the one-page monthly hours summary. Separate so this module needs no canvas. */
  renderSummaryPdf: (summary: MonthlyHoursSummary) => Promise<Blob> | Blob;
}

/** What the ZIP needs besides the month: the company's name and the drivers' numbers. */
export interface ZipSummaryContext {
  companyName: string;
  /** Driver id to the number from the driver file. Empty when the drivers carry none. */
  personalnummerByDriverId: ReadonlyMap<string, string>;
}

export interface FahrtenbuchZip {
  blob: Blob;
  fileName: string;
  /** The sheet set the PDFs were drawn from: withheld drivers and the zone flag for the screen. */
  set: SimulatedSheetSet;
}

/** `SIMULIERT_Fahrtenbuch_und_Stundennachweise_<YYYY>-<MM>_<seed>.zip` */
export function fahrtenbuchZipFileName(result: FullMonthResult): string {
  const { year, month, seed, range } = result.provenance;
  return `SIMULIERT_Fahrtenbuch_und_Stundennachweise_${periodFileTag(year, month, range)}_${seed}.zip`;
}

/** `SIMULIERT_Monatsuebersicht_Arbeitsstunden_<YYYY>-<MM>_<seed>.pdf` */
export function hoursSummaryFileName(result: FullMonthResult): string {
  const { year, month, seed, range } = result.provenance;
  return simulatedFileName(`Monatsuebersicht_Arbeitsstunden_${periodFileTag(year, month, range)}_${seed}.pdf`);
}

/** The summary of the very set the per-driver PDFs come from: one call, one source. */
export function summaryOfSet(
  result: FullMonthResult,
  set: SimulatedSheetSet,
  generatedAt: Date,
  context: ZipSummaryContext,
): MonthlyHoursSummary {
  return buildMonthlyHoursSummary({
    year: set.year,
    month: set.month,
    companyName: context.companyName,
    ...(result.provenance.range ? { rangeLabel: rangeLabelDe(result.provenance.range) } : {}),
    generatedAt,
    sheets: set.sheets.map(s => s.sheet),
    withheld: set.withheld,
    importedLines: set.sheets.filter(s => s.importedDays.length > 0).map(s => `${s.driverName}: ${importedDaysLine(s.importedDays)}`),
    notCounted: set.realLeftOutLines,
    personalnummerByDriverId: context.personalnummerByDriverId,
    provenance: { kind: 'simuliert', shifts: result.month.shifts.length, rides: result.month.rides.length },
  });
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

export async function buildFahrtenbuchZip(
  result: FullMonthResult,
  generatedAt: Date,
  deps: ZipDeps,
  context: ZipSummaryContext = { companyName: '', personalnummerByDriverId: new Map() },
  naming?: ReportNaming | null,
): Promise<FahrtenbuchZip> {
  // Default verification, as the screen's direct download uses, so both files carry one name.
  const report = buildMonthReport(result, undefined, naming);
  const set = buildSimulatedStundennachweise(result, generatedAt);
  // First, so a failed service call stops before any PDF is drawn.
  const workbook = await deps.fetchWorkbook(report.payload);
  const zip = new JSZip();
  zip.file(report.fileName, await bytesOf(workbook), { binary: true });
  for (const sheet of set.sheets) {
    zip.file(sheet.fileName, await bytesOf(await deps.renderPdf(sheet.exportData)), { binary: true });
  }
  const summary = summaryOfSet(result, set, generatedAt, context);
  zip.file(hoursSummaryFileName(result), await bytesOf(await deps.renderSummaryPdf(summary)), { binary: true });
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  return { blob: new Blob([bytes], { type: 'application/zip' }), fileName: fahrtenbuchZipFileName(result), set };
}
