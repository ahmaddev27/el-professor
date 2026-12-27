/**
 * Draws the one-page "Monatsübersicht Arbeitsstunden" (jsPDF, A4 portrait).
 *
 * The proportions are the sample's: a ruled header, the nine-column table with the
 * "davon" group, the Summe row, the § 3b box beside the Lesehinweise, a footer
 * with `Seite n / m`. It draws what `buildMonthlyHoursSummary` made and computes no
 * figure.
 *
 * ## One page, then more, never fewer drivers
 *
 * Up to 28 drivers fit one page at the base row height. Above that the row height
 * shrinks to a floor (and the row font with it, never below 7.5 pt); beyond the
 * floor the rows continue on a further page with the table header repeated. A
 * driver is never dropped, and a name that is too long for its cell is set smaller
 * and then on two lines, never cut. The Summe row, the "Nicht enthalten" lines and
 * the two boxes follow the last row.
 *
 * A simulated provenance is stamped on every page by the same function the
 * per-driver sheets use (`stampSimulated`), and the notice line is in the header.
 * jsPDF is imported here and nowhere on a screen's first paint: the screens
 * `import()` this module lazily, like the per-driver renderer.
 */
import jsPDF from 'jspdf';
import { stampSimulated } from '../stundennachweisPdfExport';
import {
  HOURS_SUMMARY_COLUMNS,
  HOURS_SUMMARY_GROUP_KEY,
  HOURS_SUMMARY_GROUP_LABEL,
  READING_NOTES,
  READING_NOTES_TITLE,
  STATUTE_BOX,
  type MonthlyHoursSummary,
} from './monthlyHoursSummary';

const PAGE_W = 210;
const MARGIN_X = 13;
const CONTENT_W = PAGE_W - 2 * MARGIN_X;
const TOP = 14;
/** The last y a table row or box may reach; the footer and the stamp sit below. */
const BOTTOM = 283;
const FOOTER_RULE_Y = 284.5;
const FOOTER_TEXT_Y = 288;

/** Row height at the sample's size, and the floor below which a further page starts. */
export const ROW_H_BASE = 5.7;
export const ROW_H_FLOOR = 4.6;
const ROW_FONT_BASE = 9;
const ROW_FONT_FLOOR = 7.5;
/** A single-line cell is set no smaller than this before it wraps. */
const CELL_FONT_MIN = 6.5;

/** Column widths in mm, in `HOURS_SUMMARY_COLUMNS` order; they add up to `CONTENT_W`. */
const SUBSET_W = 17.8;
const COLUMN_W: readonly number[] = [8, 19, 46, 22, SUBSET_W, SUBSET_W, SUBSET_W, SUBSET_W, SUBSET_W];

const GROUP_ROW_H = 6.5;
/** The first column under the box "davon (Zuschlagsstunden …)"; counted, never written, since a column can go. */
const FIRST_SUBSET = HOURS_SUMMARY_COLUMNS.findIndex(col => col.subset);
const HEAD_FONT = 7.5;
const HEAD_LINE_H = 3.1;
const PAD = 1.5;

const GREY_LINE = 153;
const FILL_HEAD = [238, 241, 245] as const;
const FILL_TOTAL = [245, 247, 250] as const;
const FILL_SUM = [250, 250, 250] as const;

type Pdf = jsPDF;
const mmOf = (pt: number): number => pt * 0.3528;

function setFont(pdf: Pdf, size: number, style: 'normal' | 'bold' = 'normal'): void {
  pdf.setFont('helvetica', style);
  pdf.setFontSize(size);
  pdf.setTextColor(17, 17, 17);
}

function wrap(pdf: Pdf, text: string, width: number, size: number, style: 'normal' | 'bold' = 'normal'): string[] {
  setFont(pdf, size, style);
  return pdf.splitTextToSize(text, width) as string[];
}

function columnX(index: number): number {
  return MARGIN_X + COLUMN_W.slice(0, index).reduce((a, b) => a + b, 0);
}

// ── Header block ─────────────────────────────────────────────────────────────

function noticeLinesOf(pdf: Pdf, summary: MonthlyHoursSummary): string[] {
  return summary.noticeLines.flatMap(line => wrap(pdf, line, CONTENT_W, 8.5, 'bold'));
}

function headerBlockHeight(pdf: Pdf, summary: MonthlyHoursSummary): number {
  return noticeLinesOf(pdf, summary).length * 4 + 6.5 + 5 + 5 + 4;
}

function drawHeaderBlock(pdf: Pdf, summary: MonthlyHoursSummary, y0: number): number {
  let y = y0;
  for (const line of noticeLinesOf(pdf, summary)) {
    setFont(pdf, 8.5, 'bold');
    pdf.text(line, MARGIN_X, y + 2.6);
    y += 4;
  }
  setFont(pdf, 16, 'bold');
  pdf.text(summary.title, MARGIN_X, y + 4.6);
  y += 6.5;
  setFont(pdf, 10.5, 'bold');
  pdf.text(summary.periodLine, MARGIN_X, y + 3.2);
  y += 5;
  setFont(pdf, 9.5);
  pdf.text(summary.subtitle, MARGIN_X, y + 3.2);
  y += 5;
  pdf.setDrawColor(17, 17, 17);
  pdf.setLineWidth(0.6);
  pdf.line(MARGIN_X, y + 1, MARGIN_X + CONTENT_W, y + 1);
  return y + 4;
}

const NOTICE_LINE_H = 4;

/** The height of a continuation page's top block: the notice lines and the running title. */
function runningTitleHeight(pdf: Pdf, summary: MonthlyHoursSummary): number {
  return noticeLinesOf(pdf, summary).length * NOTICE_LINE_H + 5;
}

/**
 * The top of a continuation page: the same notice lines as page 1 (a loose page
 * of a plan preview must not read like a record), then a short running title.
 */
function drawRunningTitle(pdf: Pdf, summary: MonthlyHoursSummary, y0: number): number {
  let y = y0;
  for (const line of noticeLinesOf(pdf, summary)) {
    setFont(pdf, 8.5, 'bold');
    pdf.text(line, MARGIN_X, y + 2.6);
    y += NOTICE_LINE_H;
  }
  setFont(pdf, 8.5, 'bold');
  pdf.text(`${summary.title} · ${summary.periodLine}`, MARGIN_X, y + 2.6);
  return y + 5;
}

// ── Table ────────────────────────────────────────────────────────────────────

function subHeaderLines(pdf: Pdf): string[][] {
  return HOURS_SUMMARY_COLUMNS.map((col, i) => wrap(pdf, col.header, COLUMN_W[i] - 2 * PAD, HEAD_FONT, 'bold'));
}

function tableHeaderHeight(pdf: Pdf): number {
  const lines = Math.max(...subHeaderLines(pdf).slice(FIRST_SUBSET).map(l => l.length));
  return GROUP_ROW_H + lines * HEAD_LINE_H + 2;
}

function cellBox(pdf: Pdf, x: number, y: number, w: number, h: number, fill?: readonly number[]): void {
  pdf.setDrawColor(GREY_LINE);
  pdf.setLineWidth(0.2);
  if (fill) pdf.setFillColor(fill[0], fill[1], fill[2]);
  pdf.rect(x, y, w, h, fill ? 'FD' : 'S');
}

function centredLines(pdf: Pdf, lines: string[], x: number, w: number, y: number, h: number): void {
  const total = lines.length * HEAD_LINE_H;
  let ly = y + (h - total) / 2 + HEAD_LINE_H * 0.78;
  for (const line of lines) {
    pdf.text(line, x + w / 2, ly, { align: 'center' });
    ly += HEAD_LINE_H;
  }
}

function drawTableHeader(pdf: Pdf, y: number): number {
  const h = tableHeaderHeight(pdf);
  const lines = subHeaderLines(pdf);
  setFont(pdf, HEAD_FONT, 'bold');
  HOURS_SUMMARY_COLUMNS.forEach((col, i) => {
    const x = columnX(i);
    if (!col.subset) {
      cellBox(pdf, x, y, COLUMN_W[i], h, FILL_HEAD);
      setFont(pdf, HEAD_FONT, 'bold');
      if (i < 3) pdf.text(lines[i], x + PAD, y + h / 2 + 1);
      else centredLines(pdf, lines[i], x, COLUMN_W[i], y, h);
    } else {
      cellBox(pdf, x, y + GROUP_ROW_H, COLUMN_W[i], h - GROUP_ROW_H, FILL_HEAD);
      setFont(pdf, HEAD_FONT, 'bold');
      centredLines(pdf, lines[i], x, COLUMN_W[i], y + GROUP_ROW_H, h - GROUP_ROW_H);
    }
  });
  drawGroupHeader(pdf, y);
  return y + h;
}

function drawGroupHeader(pdf: Pdf, y: number): void {
  const x = columnX(FIRST_SUBSET);
  const w = CONTENT_W - (x - MARGIN_X);
  cellBox(pdf, x, y, w, GROUP_ROW_H, FILL_HEAD);
  const lines = wrap(pdf, HOURS_SUMMARY_GROUP_LABEL, w - 2 * PAD, 7, 'normal');
  setFont(pdf, 7);
  const first = lines[0] ?? '';
  const keyWidth = pdf.getTextWidth(HOURS_SUMMARY_GROUP_KEY);
  const startY = y + (GROUP_ROW_H - lines.length * 2.9) / 2 + 2.3;
  if (first.startsWith(HOURS_SUMMARY_GROUP_KEY)) {
    setFont(pdf, 7, 'bold');
    pdf.text(HOURS_SUMMARY_GROUP_KEY, x + w / 2 - pdf.getTextWidth(first) / 2, startY);
    setFont(pdf, 7);
    pdf.text(first.slice(HOURS_SUMMARY_GROUP_KEY.length), x + w / 2 - pdf.getTextWidth(first) / 2 + keyWidth, startY);
  } else {
    pdf.text(first, x + w / 2, startY, { align: 'center' });
  }
  lines.slice(1).forEach((line, n) => pdf.text(line, x + w / 2, startY + (n + 1) * 2.9, { align: 'center' }));
}

interface RowStyle {
  height: number;
  font: number;
  bold: boolean;
  fill?: readonly number[];
}

function rowFontFor(height: number): number {
  const t = (height - ROW_H_FLOOR) / (ROW_H_BASE - ROW_H_FLOOR);
  return ROW_FONT_FLOOR + Math.min(1, Math.max(0, t)) * (ROW_FONT_BASE - ROW_FONT_FLOOR);
}

interface FittedText {
  size: number;
  lines: string[];
  gap: number;
}

/** A left-aligned cell: smaller first, then on as many lines as it needs. Never cut. */
function fitText(pdf: Pdf, text: string, w: number, style: RowStyle): FittedText {
  const inner = w - 2 * PAD;
  const face = style.bold ? 'bold' : 'normal';
  let size = style.font;
  setFont(pdf, size, face);
  while (pdf.getTextWidth(text) > inner && size > CELL_FONT_MIN) {
    size -= 0.5;
    setFont(pdf, size, face);
  }
  if (pdf.getTextWidth(text) <= inner) return { size, lines: [text], gap: 0 };
  const small = Math.min(size, 6);
  return { size: small, lines: wrap(pdf, text, inner, small, face), gap: mmOf(small) * 1.05 };
}

/** The row's height: the style's, or what its longest left-aligned cell needs. */
function rowHeightOf(pdf: Pdf, cells: readonly string[], style: RowStyle): number {
  let h = style.height;
  HOURS_SUMMARY_COLUMNS.forEach((col, i) => {
    if (col.numeric || !cells[i]) return;
    const fit = fitText(pdf, cells[i], COLUMN_W[i], style);
    h = Math.max(h, fit.lines.length * fit.gap + 1.6);
  });
  return h;
}

function drawFittedText(pdf: Pdf, text: string, x: number, y: number, w: number, style: RowStyle, h: number): void {
  const fit = fitText(pdf, text, w, style);
  setFont(pdf, fit.size, style.bold ? 'bold' : 'normal');
  fit.lines.forEach((line, n) => {
    pdf.text(line, x + PAD, y + h / 2 + mmOf(fit.size) * 0.35 + (n - (fit.lines.length - 1) / 2) * fit.gap);
  });
}

function drawRow(pdf: Pdf, cells: readonly string[], y: number, style: RowStyle): number {
  const h = rowHeightOf(pdf, cells, style);
  HOURS_SUMMARY_COLUMNS.forEach((col, i) => {
    const x = columnX(i);
    const fill = style.fill ?? (col.key === 'total' ? FILL_TOTAL : undefined);
    cellBox(pdf, x, y, COLUMN_W[i], h, fill);
    setFont(pdf, style.font, style.bold || col.key === 'total' ? 'bold' : 'normal');
    if (col.numeric) {
      pdf.text(cells[i], x + COLUMN_W[i] - PAD, y + h / 2 + mmOf(style.font) * 0.35, { align: 'right' });
    } else if (cells[i]) {
      drawFittedText(pdf, cells[i], x, y, COLUMN_W[i], style, h);
    }
  });
  return h;
}

function summeStyle(height: number): RowStyle {
  return { height, font: rowFontFor(height), bold: true, fill: FILL_SUM };
}

function drawSummeRow(pdf: Pdf, cells: readonly string[], y: number, height: number): number {
  const h = drawRow(pdf, cells, y, summeStyle(height));
  pdf.setDrawColor(17, 17, 17);
  pdf.setLineWidth(0.5);
  pdf.line(MARGIN_X, y, MARGIN_X + CONTENT_W, y);
  return h;
}

// ── The "Nicht enthalten" lines and the two boxes ───────────────────────────

// The statute box is the wider of the two because its windows carry § 3b Abs. 3's
// "began before 0 Uhr" (09.12.2026); with equal halves and the old 8 pt text the
// two boxes no longer left room for 28 drivers on one page.
const BOX_GAP = 4;
const STATUTE_W = 96;
const NOTES_W = CONTENT_W - BOX_GAP - STATUTE_W;
const BOX_PAD = 2.5;
const BOX_FONT = 7.5;
const BOX_LINE = 3.2;
const STATUTE_COLUMN_W = [27, STATUTE_W - 2 * BOX_PAD - 27 - 13, 13];

function notIncludedLines(pdf: Pdf, summary: MonthlyHoursSummary): string[] {
  return summary.notIncluded.flatMap(line => wrap(pdf, line, CONTENT_W, 8.5, 'bold'));
}

function statuteRowLines(pdf: Pdf, row: readonly string[]): string[][] {
  return row.map((cell, i) => wrap(pdf, cell, STATUTE_COLUMN_W[i] - 1.5, BOX_FONT));
}

function statuteHeight(pdf: Pdf): number {
  const rows = STATUTE_BOX.rows.map(r => Math.max(...statuteRowLines(pdf, r).map(l => l.length)) * BOX_LINE + 1.4);
  const closing = wrap(pdf, STATUTE_BOX.closing, STATUTE_W - 2 * BOX_PAD, BOX_FONT).length * BOX_LINE;
  return BOX_PAD + 5 + 4.6 + rows.reduce((a, b) => a + b, 0) + 2 + closing + BOX_PAD;
}

function notesLines(pdf: Pdf): string[][] {
  return READING_NOTES.map((note, i) => wrap(pdf, `${i + 1}. ${note}`, NOTES_W - 2 * BOX_PAD - 1, BOX_FONT));
}

function notesHeight(pdf: Pdf): number {
  return BOX_PAD + 5 + notesLines(pdf).reduce((a, l) => a + l.length * BOX_LINE + 1.4, 0) + BOX_PAD;
}

function importedLines(pdf: Pdf, summary: MonthlyHoursSummary): string[] {
  return summary.importedLines.flatMap(line => wrap(pdf, line, CONTENT_W, 8.5));
}

function tailHeight(pdf: Pdf, summary: MonthlyHoursSummary): number {
  const imported = importedLines(pdf, summary).length;
  const lines = notIncludedLines(pdf, summary).length;
  const boxes = Math.max(statuteHeight(pdf), notesHeight(pdf));
  return (imported > 0 ? imported * 3.8 + 3 : 0) + (lines > 0 ? lines * 3.8 + 3 : 0) + 4 + boxes;
}

function drawStatuteBox(pdf: Pdf, x: number, y: number, h: number): void {
  pdf.setDrawColor(187);
  pdf.setLineWidth(0.25);
  pdf.rect(x, y, STATUTE_W, h, 'S');
  setFont(pdf, 9.5, 'bold');
  pdf.text(STATUTE_BOX.title, x + BOX_PAD, y + BOX_PAD + 3.2);
  let ry = y + BOX_PAD + 5;
  let cx = x + BOX_PAD;
  setFont(pdf, BOX_FONT, 'bold');
  STATUTE_BOX.headers.forEach((head, i) => {
    pdf.text(head, i === 2 ? cx + STATUTE_COLUMN_W[i] - 1.5 : cx, ry + 3, { align: i === 2 ? 'right' : 'left' });
    cx += STATUTE_COLUMN_W[i];
  });
  ry += 4.6;
  for (const row of STATUTE_BOX.rows) {
    const cells = statuteRowLines(pdf, row);
    const lines = Math.max(...cells.map(l => l.length));
    cx = x + BOX_PAD;
    setFont(pdf, BOX_FONT);
    cells.forEach((cell, i) => {
      cell.forEach((line, n) => pdf.text(line, i === 2 ? cx + STATUTE_COLUMN_W[i] - 1.5 : cx, ry + 2.7 + n * BOX_LINE, { align: i === 2 ? 'right' : 'left' }));
      cx += STATUTE_COLUMN_W[i];
    });
    ry += lines * BOX_LINE + 1.4;
    pdf.setDrawColor(221);
    pdf.line(x + BOX_PAD, ry - 0.5, x + STATUTE_W - BOX_PAD, ry - 0.5);
  }
  setFont(pdf, BOX_FONT);
  wrap(pdf, STATUTE_BOX.closing, STATUTE_W - 2 * BOX_PAD, BOX_FONT).forEach((line, n) => {
    pdf.text(line, x + BOX_PAD, ry + 2.5 + n * BOX_LINE);
  });
}

function drawNotesBox(pdf: Pdf, x: number, y: number, h: number): void {
  pdf.setDrawColor(187);
  pdf.setLineWidth(0.25);
  pdf.rect(x, y, NOTES_W, h, 'S');
  setFont(pdf, 9.5, 'bold');
  pdf.text(READING_NOTES_TITLE, x + BOX_PAD, y + BOX_PAD + 3.2);
  let ry = y + BOX_PAD + 5;
  setFont(pdf, BOX_FONT);
  for (const lines of notesLines(pdf)) {
    lines.forEach((line, n) => pdf.text(line, x + BOX_PAD + (n > 0 ? 3 : 0), ry + 2.6 + n * BOX_LINE));
    ry += lines.length * BOX_LINE + 1.4;
  }
}

function drawTail(pdf: Pdf, summary: MonthlyHoursSummary, y0: number): void {
  let y = y0;
  const imported = importedLines(pdf, summary);
  if (imported.length > 0) {
    setFont(pdf, 8.5);
    imported.forEach((line, n) => pdf.text(line, MARGIN_X, y + 3 + n * 3.8));
    y += imported.length * 3.8 + 3;
  }
  const missing = notIncludedLines(pdf, summary);
  if (missing.length > 0) {
    setFont(pdf, 8.5, 'bold');
    missing.forEach((line, n) => pdf.text(line, MARGIN_X, y + 3 + n * 3.8));
    y += missing.length * 3.8 + 3;
  }
  y += 4;
  const h = Math.max(statuteHeight(pdf), notesHeight(pdf));
  drawStatuteBox(pdf, MARGIN_X, y, h);
  drawNotesBox(pdf, MARGIN_X + STATUTE_W + BOX_GAP, y, h);
}

// ── Footer ───────────────────────────────────────────────────────────────────

function drawFooters(pdf: Pdf, summary: MonthlyHoursSummary): void {
  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page++) {
    pdf.setPage(page);
    pdf.setDrawColor(GREY_LINE);
    pdf.setLineWidth(0.25);
    pdf.line(MARGIN_X, FOOTER_RULE_Y, MARGIN_X + CONTENT_W, FOOTER_RULE_Y);
    setFont(pdf, 7.5);
    pdf.setTextColor(68, 68, 68);
    wrap(pdf, summary.footerLine, CONTENT_W - 24, 7.5).forEach((line, n) => pdf.text(line, MARGIN_X, FOOTER_TEXT_Y + n * 3));
    pdf.text(`Seite ${page} / ${pages}`, MARGIN_X + CONTENT_W, FOOTER_TEXT_Y, { align: 'right' });
  }
  pdf.setTextColor(0, 0, 0);
}

// ── Flow ─────────────────────────────────────────────────────────────────────

/** The row height: the base when it fits one page, else shrunk to the floor. */
export function rowHeightFor(pdf: Pdf, summary: MonthlyHoursSummary): number {
  const fixed = headerBlockHeight(pdf, summary) + tableHeaderHeight(pdf) + tailHeight(pdf, summary);
  const fit = (BOTTOM - TOP - fixed) / (summary.rows.length + 1);
  return Math.min(ROW_H_BASE, Math.max(ROW_H_FLOOR, fit));
}

/** Rows kept together with the Summe row, so it is never alone under a repeated header. */
const ROWS_WITH_SUMME = 3;

/**
 * `rowHeightFor` shrinks the rows to fill the page exactly, and the sum of 29
 * float row heights can then land a hair past BOTTOM (283.00000000000006 for 28
 * drivers, measured 09.12.2026), which pushed a page that fits onto two. A
 * hundredth of a millimetre is invisible on paper.
 */
const FIT_TOLERANCE = 0.01;
const LIMIT = BOTTOM + FIT_TOLERANCE;

/**
 * Which rows go on which page. Rows fill a page greedily; the Summe row then
 * shares its page with at least the last few rows (they move over from the page
 * before when it would be alone), and when everything fits one page but the
 * boxes do not, the last rows and the Summe row go over together.
 */
export function planPages(pdf: Pdf, summary: MonthlyHoursSummary, height: number): number[][] {
  const style: RowStyle = { height, font: rowFontFor(height), bold: false };
  const heights = summary.rows.map(r => rowHeightOf(pdf, r.cells, style));
  const summeH = rowHeightOf(pdf, summary.summe, summeStyle(height));
  const firstTop = headerBlockHeight(pdf, summary) + tableHeaderHeight(pdf);
  const nextTop = runningTitleHeight(pdf, summary) + tableHeaderHeight(pdf);
  const pages: number[][] = [[]];
  let y = TOP + firstTop;
  heights.forEach((h, i) => {
    if (y + h > LIMIT && pages[pages.length - 1].length > 0) {
      pages.push([]);
      y = TOP + nextTop;
    }
    pages[pages.length - 1].push(i);
    y += h;
  });
  const last = (): number[] => pages[pages.length - 1];
  const moveTail = (count: number): void => {
    const moved = last().splice(Math.max(0, last().length - count));
    pages.push(moved);
  };
  const used = (page: number[]): number => page.reduce((a, i) => a + heights[i], 0);
  const top = (n: number): number => TOP + (n === 0 ? firstTop : nextTop);
  if (pages.length > 1 && last().length < ROWS_WITH_SUMME) {
    const prev = pages[pages.length - 2];
    const take = Math.min(ROWS_WITH_SUMME - last().length, prev.length - 1);
    last().unshift(...prev.splice(prev.length - take, take));
  }
  if (top(pages.length - 1) + used(last()) + summeH > LIMIT) moveTail(ROWS_WITH_SUMME);
  const afterSumme = top(pages.length - 1) + used(last()) + summeH;
  if (pages.length === 1 && afterSumme + tailHeight(pdf, summary) > LIMIT && last().length > ROWS_WITH_SUMME) moveTail(ROWS_WITH_SUMME);
  return pages;
}

/** The document, as a jsPDF object (tests read its pages). */
export function buildMonthlyHoursSummaryDoc(summary: MonthlyHoursSummary): jsPDF {
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const height = rowHeightFor(pdf, summary);
  const style: RowStyle = { height, font: rowFontFor(height), bold: false };
  const pages = planPages(pdf, summary, height);
  let y = 0;
  pages.forEach((page, n) => {
    if (n === 0) y = drawTableHeader(pdf, drawHeaderBlock(pdf, summary, TOP));
    else {
      pdf.addPage();
      y = drawTableHeader(pdf, drawRunningTitle(pdf, summary, TOP));
    }
    for (const i of page) y += drawRow(pdf, summary.rows[i].cells, y, style);
  });
  y += drawSummeRow(pdf, summary.summe, y, height);
  if (y + tailHeight(pdf, summary) > LIMIT) {
    pdf.addPage();
    y = drawRunningTitle(pdf, summary, TOP);
  }
  drawTail(pdf, summary, y + 1);
  drawFooters(pdf, summary);
  if (summary.simulated) stampSimulated(pdf);
  return pdf;
}

export function renderMonthlyHoursSummaryPdf(summary: MonthlyHoursSummary): Blob {
  return buildMonthlyHoursSummaryDoc(summary).output('blob');
}
