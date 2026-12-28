/**
 * The frame of a period document (jsPDF, A4 landscape): company and logo at the
 * top, title and period, a table whose header repeats on every page, a totals
 * row and the page numbers. It draws what the caller's model holds and
 * computes no figure. The file names the company and nobody else: the title is
 * the only metadata set.
 */
import jsPDF from 'jspdf';
import type { LogoImage } from './logoImage';
import { fitPage, type Measured, type PageFit, type PageFitter } from './pageFit';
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
/** One line of a cell; a row of one line is 6.8 mm high. Sizes and heights below are those of a full page (`PLAIN`). */
const LINE_H = 4.2;
const HEAD_LINE_H = 4;
const ROW_PAD = 2.6;
/** The rule above the totals row. */
const RULE = 0.8;
const NOTE_LINE_H = 4;
/** Between the notes, or the table, and the kinds of the period. */
const SUMMARY_GAP = 2;
/** A longer text ends in an ellipsis. */
export const MAX_CELL_LINES = 4;
export const PAD = 1.6;
const FILL_HEAD = 235;
const GREY_LINE = 153;
const GREY_TEXT = 120;
const BLACK = 17;

/** `figures`: right-aligned among themselves, the widest one centred under its header; for a wide money column. */
export type Align = 'left' | 'right' | 'figures';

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
  /** A second table under the first: one column per entry, its label over its value. */
  summary?: { label: string; value: string; bold?: boolean }[];
  /** The PDF's creation date: a re-print of the same document carries the same one. */
  createdAt: Date;
}

type Pdf = jsPDF;

interface Page {
  pdf: Pdf;
  model: PdfTableModel;
  picture: TextPictureDrawer;
}

/** The page with the sizes of this document. */
interface Ctx extends Page {
  fit: PageFit;
  /** Per column, where its right-aligned text ends. */
  edges: readonly number[];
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
function layout(ctx: Page, rawText: string, spec: TextSpec): Placed {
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
function drawLetterhead(ctx: Page): number {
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
function drawTop(ctx: Page, logo: LogoImage | null): number {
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

/** A part of the page that knows its height before it is drawn. */
interface Block {
  height: number;
  /** The most lines a cell of it takes; what `fitPage` compares between two sizes. */
  lines: number;
  /** False when a word had to be cut to fit its column. */
  whole: boolean;
  draw: (y: number) => void;
}

/** Grey cells with centred words, as high as the tallest one. */
function placeHeadCells(ctx: Ctx, texts: readonly string[], widths: readonly number[]): Block {
  const { pdf, fit } = ctx;
  setFont(pdf, 9 * fit.scale, 'bold');
  const cells = texts.map((text, i) => pdf.splitTextToSize(text, widths[i] - 2 * PAD) as string[]);
  const lines = Math.max(...cells.map(cell => cell.length));
  const height = lines * HEAD_LINE_H * fit.scale + 2 * PAD;
  const draw = (y: number) => {
    let x = MARGIN;
    cells.forEach((cell, i) => {
      box(pdf, x, y, widths[i], height, true);
      setFont(pdf, 9 * fit.scale, 'bold');
      pdf.text(cell, x + widths[i] / 2, y + PAD + 3 * fit.scale, { align: 'center' });
      x += widths[i];
    });
  };
  return { height, lines, whole: cells.every((cell, i) => cell.join(' ') === texts[i]), draw };
}

const placeTableHeader = (ctx: Ctx): Block => placeHeadCells(ctx, ctx.model.headers, ctx.model.columnWidths);

function drawTableHeader(ctx: Ctx, y: number): number {
  const header = placeTableHeader(ctx);
  header.draw(y);
  return y + header.height;
}

/** Where the right-aligned text of a column ends: at the cell's edge, or with the widest figure centred in the column. */
function rightEdges({ pdf, model }: Page, fit: PageFit): number[] {
  return model.align.map((align, i) => {
    const edge = columnX(model, i) + model.columnWidths[i];
    if (align !== 'figures') return edge - PAD;
    setFont(pdf, 9.5 * fit.scale);
    const plain = model.rows.map(row => pdf.getTextWidth(row.cells[i]));
    setFont(pdf, 9.5 * fit.scale, 'bold');
    const widest = Math.max(...plain, model.totals ? pdf.getTextWidth(model.totals[i]) : 0);
    return Math.min(edge - PAD, edge - (model.columnWidths[i] - widest) / 2);
  });
}

const sizedPage = (page: Page, fit: PageFit): Ctx => ({ ...page, fit, edges: rightEdges(page, fit) });

/** Wraps every cell in its column; the row is as high as its tallest cell. */
function placeRow(ctx: Ctx, cells: readonly string[], style: Style, grey: boolean): Block {
  const { model, fit } = ctx;
  const placed = cells.map((cell, i) => layout(ctx, cell, {
    size: 9.5 * fit.scale, style, align: model.align[i] === 'left' ? 'left' : 'right', widthMm: model.columnWidths[i] - 2 * PAD,
    maxLines: MAX_CELL_LINES, lineH: LINE_H * fit.scale, grey,
  }));
  const lines = Math.max(...placed.map(p => p.lines));
  const height = lines * LINE_H * fit.scale + ROW_PAD * fit.scale + fit.air;
  const draw = (y: number) => placed.forEach((cell, i) => {
    const x = columnX(model, i);
    box(ctx.pdf, x, y, model.columnWidths[i], height, false);
    cell.draw(model.align[i] === 'left' ? x + PAD : ctx.edges[i], y + 4.6 * fit.scale + fit.air / 2);
  });
  return { height, lines, whole: true, draw };
}

function nextPage(ctx: Ctx): number {
  ctx.pdf.addPage();
  return drawTableHeader(ctx, MARGIN);
}

const placeTotals = (ctx: Ctx): Block | null => (ctx.model.totals ? placeRow(ctx, ctx.model.totals, 'bold', false) : null);

function drawRows(ctx: Ctx, start: number): number {
  let y = start;
  const { rows } = ctx.model;
  const totals = placeTotals(ctx);
  const reserve = totals ? totals.height + RULE : 0;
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
  const { pdf } = ctx;
  const placed = placeTotals(ctx);
  if (!placed) return start;
  const y = start + placed.height + RULE > BOTTOM ? nextPage(ctx) : start;
  pdf.setDrawColor(BLACK);
  pdf.setLineWidth(0.3);
  pdf.line(MARGIN, y + 0.1, MARGIN + CONTENT_W, y + 0.1);
  placed.draw(y + RULE);
  return y + RULE + placed.height;
}

const placeNote = (ctx: Ctx, note: string): Placed => layout(ctx, note, {
  size: 9 * ctx.fit.scale, style: 'normal', align: 'left', widthMm: CONTENT_W, maxLines: 3, lineH: NOTE_LINE_H * ctx.fit.scale,
});

/** Lines under the table; a block that does not fit goes to a new page (without the table header). */
function drawNotes(ctx: Ctx, start: number): number {
  const lineH = NOTE_LINE_H * ctx.fit.scale;
  let y = start + 5 * ctx.fit.scale;
  for (const note of ctx.model.notes) {
    const placed = placeNote(ctx, note);
    if (y + placed.lines * lineH > BOTTOM + 4) { ctx.pdf.addPage(); y = MARGIN + 4; }
    placed.draw(MARGIN, y);
    y += placed.lines * lineH + 1;
  }
  return y;
}

/** The kinds of the period side by side on the table's width: the names grey, the amounts under them. */
function placeSummary(ctx: Ctx): Block | null {
  const { pdf, fit } = ctx;
  const entries = ctx.model.summary ?? [];
  if (entries.length === 0) return null;
  const width = CONTENT_W / entries.length;
  const head = placeHeadCells(ctx, entries.map(entry => entry.label), entries.map(() => width));
  const valueH = (LINE_H + ROW_PAD) * fit.scale + fit.air;
  const draw = (y: number) => {
    head.draw(y);
    entries.forEach((entry, i) => {
      box(pdf, MARGIN + i * width, y + head.height, width, valueH, false);
      layout(ctx, entry.value, {
        size: 9.5 * fit.scale, style: entry.bold ? 'bold' : 'normal', align: 'center', widthMm: width - 2 * PAD, maxLines: 1, lineH: LINE_H * fit.scale,
      }).draw(MARGIN + (i + 0.5) * width, y + head.height + 4.6 * fit.scale + fit.air / 2);
    });
  };
  return { height: head.height + valueH, lines: head.lines, whole: head.whole, draw };
}

function drawSummary(ctx: Ctx, start: number): void {
  const placed = placeSummary(ctx);
  if (!placed) return;
  let y = start + SUMMARY_GAP * ctx.fit.scale;
  if (y + placed.height > BOTTOM + 4) { ctx.pdf.addPage(); y = MARGIN; }
  placed.draw(y);
}

/** What stands between the title and the footer when it is drawn with `fit`. */
function measure(page: Page, fit: PageFit, room: number): Measured {
  const sized = sizedPage(page, fit);
  const { model } = page;
  const blocks: Block[] = [placeTableHeader(sized)];
  let height = blocks[0].height;
  const add = (block: Block | null, gap = 0) => {
    if (!block) return;
    blocks.push(block);
    height += block.height + gap;
  };
  for (const row of model.rows) {
    add(placeRow(sized, row.cells, 'normal', !!row.muted));
    // A long document is not measured to its end: it is not going to fit.
    if (height > room) break;
  }
  add(placeTotals(sized), RULE);
  const notes = model.notes.map(note => placeNote(sized, note).lines);
  if (notes.length > 0) height += 5 * fit.scale + notes.reduce((sum, lines) => sum + lines * NOTE_LINE_H * fit.scale + 1, 0);
  const summary = placeSummary(sized);
  add(summary, (SUMMARY_GAP + (notes.length > 0 ? 0 : 5)) * fit.scale);
  return {
    height,
    rows: model.rows.length + (model.totals ? 1 : 0) + (summary ? 1 : 0),
    lines: [...blocks.slice(1).map(block => block.lines), ...notes],
    whole: blocks.every(block => block.whole),
  };
}

function drawFooters(ctx: Page): void {
  const { pdf, model } = ctx;
  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    pdf.setPage(page);
    layout(ctx, model.companyName, { size: 8, style: 'normal', align: 'left', widthMm: 150, maxLines: 1, lineH: 4 }).draw(MARGIN, FOOTER_Y);
    setFont(pdf, 8);
    pdf.text(pageLine(page, pages), PAGE_W - MARGIN, FOOTER_Y, { align: 'right' });
  }
}

/** `fitter` decides how a short document uses its page; a test passes one that answers `PLAIN` to draw a full page's sizes. */
export function renderTablePdf(
  model: PdfTableModel, logo: LogoImage | null, picture: TextPictureDrawer = canvasPictureDrawer, fitter: PageFitter = fitPage,
): Blob {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  pdf.setProperties({ title: `${model.title} ${model.periodLine}` });
  pdf.setCreationDate(model.createdAt);
  const page: Page = { pdf, model, picture };
  const top = drawTop(page, logo);
  const room = BOTTOM - top;
  const { fit, offset } = fitter(room, candidate => measure(page, candidate, room));
  const ctx = sizedPage(page, fit);
  const tableTop = drawTableHeader(ctx, top + offset);
  const afterTable = drawTotals(ctx, drawRows(ctx, tableTop));
  drawSummary(ctx, drawNotes(ctx, afterTable));
  drawFooters(ctx);
  return pdf.output('blob');
}
