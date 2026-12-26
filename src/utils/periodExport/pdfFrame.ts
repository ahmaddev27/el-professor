/**
 * The frame of a period document (jsPDF, A4 landscape): company and logo at the
 * top, title and period, a table whose header repeats on every page, a totals
 * row and the page numbers. It draws what the caller's model holds and
 * computes no figure. The file names the company and nobody else: the title is
 * the only metadata set.
 */
import jsPDF from 'jspdf';
import type { LogoImage } from './logoImage';
import { pageLine } from './text';
import { canvasPictureDrawer, type TextPictureDrawer } from './textPicture';
import { isWinAnsi } from './winAnsi';

const PAGE_W = 297;
const MARGIN = 10;
export const CONTENT_W = PAGE_W - 2 * MARGIN;
/** The last y a table row may reach; the footer sits below. */
const BOTTOM = 190;
const FOOTER_Y = 202;
const LOGO_W = 45;
const LOGO_H = 22;
/** One line of a cell; a row of one line is 6.8 mm high. */
const LINE_H = 4.2;
const HEAD_LINE_H = 4;
/** A longer text ends in an ellipsis. */
export const MAX_CELL_LINES = 4;
export const PAD = 1.6;
const FILL_HEAD = 235;
const GREY_LINE = 153;
const GREY_TEXT = 120;
const BLACK = 17;

export type Align = 'left' | 'right';

export interface PdfRow {
  cells: string[];
  /** Drawn grey: a line the sums leave out. */
  muted?: boolean;
}

export interface PdfTableModel {
  companyName: string;
  letterheadLines: string[];
  title: string;
  periodLine: string;
  headers: readonly string[];
  /** Millimetres per column, in header order; they add up to `CONTENT_W`. */
  columnWidths: readonly number[];
  /** Per column; the header is always centred. */
  align: readonly Align[];
  rows: PdfRow[];
  /** One cell per column, the first the label; `null` draws no totals row. */
  totals: string[] | null;
  /** Plain lines under the table. */
  notes: string[];
  /** Label and value lines of a small block under the notes; the value is right-aligned. */
  summary?: { label: string; value: string; bold?: boolean }[];
  /** The PDF's creation date: a re-print of the same document carries the same one. */
  createdAt: Date;
}

type Pdf = jsPDF;

interface Ctx {
  pdf: Pdf;
  model: PdfTableModel;
  picture: TextPictureDrawer;
}

type Style = 'normal' | 'bold' | 'italic';

function setFont(pdf: Pdf, size: number, style: Style = 'normal'): void {
  pdf.setFont('helvetica', style);
  pdf.setFontSize(size);
  pdf.setTextColor(BLACK);
}

const columnX = (model: PdfTableModel, index: number): number =>
  MARGIN + model.columnWidths.slice(0, index).reduce((a, b) => a + b, 0);

/** The first `maxLines` lines of `text` in `widthMm`; a longer text ends in an ellipsis. */
function textLines(pdf: Pdf, text: string, widthMm: number, maxLines: number): string[] {
  const lines = pdf.splitTextToSize(text, widthMm) as string[];
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = kept[maxLines - 1];
  while (last.length > 0 && pdf.getTextWidth(`${last}…`) > widthMm) last = last.slice(0, -1);
  kept[maxLines - 1] = `${last.trimEnd()}…`;
  return kept;
}

interface Placed {
  lines: number;
  /** Draws the text with the first line's baseline at `y`; `x` is the cell's left or right edge. */
  draw: (x: number, y: number) => void;
}

interface TextSpec {
  size: number;
  style: Style;
  align: 'left' | 'right' | 'center';
  widthMm: number;
  maxLines: number;
  lineH: number;
  grey?: boolean;
}

/** Text the PDF's font draws stays text; anything else becomes a picture at the same spot and height. */
function layout(ctx: Ctx, rawText: string, spec: TextSpec): Placed {
  const { pdf } = ctx;
  // White space only (a tab, U+2003) is no WinAnsi and would give a picture of no height; fold every run to one space.
  const text = rawText.replace(/\s+/g, ' ').trim();
  if (isWinAnsi(text)) {
    setFont(pdf, spec.size, spec.style);
    const lines = textLines(pdf, text, spec.widthMm, spec.maxLines);
    return {
      lines: lines.length,
      draw: (x, y) => {
        setFont(pdf, spec.size, spec.style);
        if (spec.grey) pdf.setTextColor(GREY_TEXT);
        lines.forEach((line, i) => pdf.text(line, x, y + i * spec.lineH, { align: spec.align }));
      },
    };
  }
  const picture = ctx.picture({
    text, sizePt: spec.size, bold: spec.style === 'bold', maxWidthMm: spec.widthMm,
    maxLines: spec.maxLines, lineHeightMm: spec.lineH, align: spec.align, grey: spec.grey,
  });
  return {
    lines: picture.lines,
    draw: (x, y) => {
      const left = spec.align === 'right' ? x - picture.widthMm : spec.align === 'center' ? x - picture.widthMm / 2 : x;
      pdf.addImage(picture.dataUrl, 'PNG', left, y - picture.baselineMm, picture.widthMm, picture.heightMm);
    },
  };
}

function drawLogo(pdf: Pdf, logo: LogoImage): void {
  const scale = Math.min(LOGO_W / logo.width, LOGO_H / logo.height);
  pdf.addImage(logo.dataUrl, 'PNG', MARGIN, MARGIN, logo.width * scale, logo.height * scale);
}

/** The company at the top right; answers the y below it. */
function drawLetterhead(ctx: Ctx): number {
  const right = PAGE_W - MARGIN;
  const name = layout(ctx, ctx.model.companyName, {
    size: 12, style: 'bold', align: 'right', widthMm: 150, maxLines: 3, lineH: 5,
  });
  name.draw(right, MARGIN + 4);
  let y = MARGIN + 4 + name.lines * 5;
  for (const line of ctx.model.letterheadLines) {
    const placed = layout(ctx, line, { size: 9.5, style: 'normal', align: 'right', widthMm: 150, maxLines: 3, lineH: 4.4 });
    placed.draw(right, y);
    y += Math.max(1, placed.lines) * 4.4;
  }
  return y;
}

/** Page 1's top block; answers the y the table starts at. */
function drawTop(ctx: Ctx, logo: LogoImage | null): number {
  const { pdf, model } = ctx;
  if (logo) drawLogo(pdf, logo);
  let y = Math.max(drawLetterhead(ctx), MARGIN + LOGO_H) + 6;
  setFont(pdf, 16, 'bold');
  pdf.text(model.title, MARGIN, y);
  y += 6.5;
  setFont(pdf, 11, 'bold');
  pdf.text(model.periodLine, MARGIN, y);
  return y + 5.5;
}

function box(pdf: Pdf, x: number, y: number, w: number, h: number, fill: boolean): void {
  pdf.setDrawColor(GREY_LINE, GREY_LINE, GREY_LINE);
  pdf.setLineWidth(0.2);
  pdf.setFillColor(FILL_HEAD, FILL_HEAD, FILL_HEAD);
  pdf.rect(x, y, w, h, fill ? 'FD' : 'S');
}

function drawTableHeader(ctx: Ctx, y: number): number {
  const { pdf, model } = ctx;
  setFont(pdf, 9, 'bold');
  const lines = model.headers.map((h, i) => pdf.splitTextToSize(h, model.columnWidths[i] - 2 * PAD) as string[]);
  const height = Math.max(...lines.map(l => l.length)) * HEAD_LINE_H + 2 * PAD;
  lines.forEach((cell, i) => {
    box(pdf, columnX(model, i), y, model.columnWidths[i], height, true);
    setFont(pdf, 9, 'bold');
    pdf.text(cell, columnX(model, i) + model.columnWidths[i] / 2, y + PAD + 3, { align: 'center' });
  });
  return y + height;
}

/** Wraps every cell in its column; the row is as high as its tallest cell. */
function placeRow(ctx: Ctx, cells: readonly string[], style: Style, grey: boolean): { height: number; draw: (y: number) => void } {
  const { model } = ctx;
  const placed = cells.map((cell, i) => layout(ctx, cell, {
    size: 9.5, style, align: model.align[i], widthMm: model.columnWidths[i] - 2 * PAD,
    maxLines: MAX_CELL_LINES, lineH: LINE_H, grey,
  }));
  const height = Math.max(...placed.map(p => p.lines)) * LINE_H + 2.6;
  const draw = (y: number) => placed.forEach((cell, i) => {
    const x = columnX(model, i);
    box(ctx.pdf, x, y, model.columnWidths[i], height, false);
    cell.draw(model.align[i] === 'right' ? x + model.columnWidths[i] - PAD : x + PAD, y + 4.6);
  });
  return { height, draw };
}

function nextPage(ctx: Ctx): number {
  ctx.pdf.addPage();
  return drawTableHeader(ctx, MARGIN);
}

/** The room the totals row needs under the last data row (its rule and its own height). */
function totalsHeight(ctx: Ctx): number {
  return ctx.model.totals ? placeRow(ctx, ctx.model.totals, 'bold', false).height + 0.8 : 0;
}

function drawRows(ctx: Ctx, start: number): number {
  let y = start;
  const { rows } = ctx.model;
  const reserve = totalsHeight(ctx);
  for (const [index, row] of rows.entries()) {
    const placed = placeRow(ctx, row.cells, 'normal', !!row.muted);
    // The last data row keeps the totals with it: both move to the next page together.
    const need = placed.height + (index === rows.length - 1 ? reserve : 0);
    if (y + need > BOTTOM) y = nextPage(ctx);
    placed.draw(y);
    y += placed.height;
  }
  return y;
}

function drawTotals(ctx: Ctx, start: number): number {
  const { pdf, model } = ctx;
  if (!model.totals) return start;
  const placed = placeRow(ctx, model.totals, 'bold', false);
  const y = start + placed.height + 0.8 > BOTTOM ? nextPage(ctx) : start;
  pdf.setDrawColor(BLACK);
  pdf.setLineWidth(0.3);
  pdf.line(MARGIN, y + 0.1, MARGIN + CONTENT_W, y + 0.1);
  placed.draw(y + 0.8);
  return y + 0.8 + placed.height;
}

/** Lines under the table; a block that does not fit goes to a new page (without the table header). */
function drawNotes(ctx: Ctx, start: number): number {
  let y = start + 5;
  for (const note of ctx.model.notes) {
    const placed = layout(ctx, note, { size: 9, style: 'normal', align: 'left', widthMm: CONTENT_W, maxLines: 3, lineH: 4 });
    if (y + placed.lines * 4 > BOTTOM + 4) { ctx.pdf.addPage(); y = MARGIN + 4; }
    placed.draw(MARGIN, y);
    y += placed.lines * 4 + 1;
  }
  return y;
}

const SUMMARY_W = 110;

function drawSummary(ctx: Ctx, start: number): void {
  const { pdf, model } = ctx;
  const lines = model.summary ?? [];
  if (lines.length === 0) return;
  let y = start + 4;
  if (y + lines.length * 5 > BOTTOM + 4) { pdf.addPage(); y = MARGIN + 4; }
  for (const line of lines) {
    const style: Style = line.bold ? 'bold' : 'normal';
    layout(ctx, line.label, { size: 10, style, align: 'left', widthMm: SUMMARY_W - 40, maxLines: 1, lineH: 5 }).draw(MARGIN, y);
    layout(ctx, line.value, { size: 10, style, align: 'right', widthMm: 40, maxLines: 1, lineH: 5 }).draw(MARGIN + SUMMARY_W, y);
    y += 5;
  }
}

function drawFooters(ctx: Ctx): void {
  const { pdf, model } = ctx;
  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    pdf.setPage(page);
    layout(ctx, model.companyName, { size: 8, style: 'normal', align: 'left', widthMm: 150, maxLines: 1, lineH: 4 }).draw(MARGIN, FOOTER_Y);
    setFont(pdf, 8);
    pdf.text(pageLine(page, pages), PAGE_W - MARGIN, FOOTER_Y, { align: 'right' });
  }
}

export function renderTablePdf(
  model: PdfTableModel, logo: LogoImage | null, picture: TextPictureDrawer = canvasPictureDrawer,
): Blob {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  pdf.setProperties({ title: `${model.title} ${model.periodLine}` });
  pdf.setCreationDate(model.createdAt);
  const ctx: Ctx = { pdf, model, picture };
  const tableTop = drawTableHeader(ctx, drawTop(ctx, logo));
  const afterTable = drawTotals(ctx, drawRows(ctx, tableTop));
  drawSummary(ctx, drawNotes(ctx, afterTable));
  drawFooters(ctx);
  return pdf.output('blob');
}
