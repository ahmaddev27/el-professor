/**
 * The ZIP behind "Fahrtenbuch + Stundennachweise": the Fahrtenbuch workbook
 * exactly as the export service returned it, plus one PDF per driver.
 *
 * The workbook is never written here. It comes from `deps.fetchWorkbook` (the
 * export service) and is stored byte for byte; when that call fails this throws
 * and no ZIP exists (CLAUDE.md, "The Excel export service": no fallback, ever).
 * The PDFs are rendered by `deps.renderPdf`, lazily, so this module and its tests
 * need no canvas. Nothing is stored, mailed or booked.
 */
import JSZip from 'jszip';
import type { WorkbookPayload } from '../../lib/workbookContract';
import type { StundennachweisExportData } from '../stundennachweisPdfExport';
import type { FullMonthResult } from './fullMonth';
import { buildMonthReport, type ReportNaming } from './monthWorkbook';
import { buildSimulatedStundennachweise, type SimulatedSheetSet } from './stundennachweisFromSim';

export interface ZipDeps {
  /** The export service's call: the complete workbook, or a throw. */
  fetchWorkbook: (payload: WorkbookPayload) => Promise<Blob>;
  /** Renders one Stundennachweis PDF. */
  renderPdf: (data: StundennachweisExportData) => Promise<Blob> | Blob;
}

export interface FahrtenbuchZip {
  blob: Blob;
  fileName: string;
  /** The sheet set the PDFs were drawn from: withheld drivers and the zone flag for the screen. */
  set: SimulatedSheetSet;
}

/** `SIMULIERT_Fahrtenbuch_und_Stundennachweise_<YYYY>-<MM>_<seed>.zip` */
export function fahrtenbuchZipFileName(result: FullMonthResult): string {
  const { year, month, seed } = result.provenance;
  return `SIMULIERT_Fahrtenbuch_und_Stundennachweise_${year}-${String(month).padStart(2, '0')}_${seed}.zip`;
}

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

export async function buildFahrtenbuchZip(
  result: FullMonthResult,
  generatedAt: Date,
  deps: ZipDeps,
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
  const bytes = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' });
  return { blob: new Blob([bytes], { type: 'application/zip' }), fileName: fahrtenbuchZipFileName(result), set };
}
