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

const PAGE_W = 297;
const MARGIN = 10;
export const CONTENT_W = PAGE_W - 2 * MARGIN;
/** The last y a table row may reach; the footer sits below. */
const BOTTOM = 190;
const FOOTER_Y = 202;
const LOGO_W = 45;
const LOGO_H = 22;
const ROW_H = 6.8;
const HEAD_LINE_H = 4;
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
  /** The PDF's creation date: a re-print of the same document carries the same one. */
  createdAt: Date;
}

type Pdf = jsPDF;

function setFont(pdf: Pdf, size: number, style: 'normal' | 'bold' | 'italic' = 'normal'): void {
  pdf.setFont('helvetica', style);
  pdf.setFontSize(size);
  pdf.setTextColor(BLACK);
}

const columnX = (model: PdfTableModel, index: number): number =>
  MARGIN + model.columnWidths.slice(0, index).reduce((a, b) => a + b, 0);

function drawLogo(pdf: Pdf, logo: LogoImage): void {
  const scale = Math.min(LOGO_W / logo.width, LOGO_H / logo.height);
  pdf.addImage(logo.dataUrl, 'PNG', MARGIN, MARGIN, logo.width * scale, logo.height * scale);
}

/** The company at the top right; answers the y below it. */
function drawLetterhead(pdf: Pdf, model: PdfTableModel): number {
  const right = PAGE_W - MARGIN;
  setFont(pdf, 12, 'bold');
  const name = pdf.splitTextToSize(model.companyName, 150) as string[];
  pdf.text(name, right, MARGIN + 4, { align: 'right' });
  let y = MARGIN + 4 + name.length * 5;
  setFont(pdf, 9.5);
  for (const line of model.letterheadLines) {
    pdf.text(line, right, y, { align: 'right' });
    y += 4.4;
  }
  return y;
}

/** Page 1's top block; answers the y the table starts at. */
function drawTop(pdf: Pdf, model: PdfTableModel, logo: LogoImage | null): number {
  if (logo) drawLogo(pdf, logo);
  let y = Math.max(drawLetterhead(pdf, model), MARGIN + LOGO_H) + 6;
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

function drawTableHeader(pdf: Pdf, model: PdfTableModel, y: number): number {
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

function drawCells(
  pdf: Pdf, model: PdfTableModel, cells: readonly string[], y: number, style: 'normal' | 'bold', grey: boolean,
): void {
  cells.forEach((cell, i) => {
    const width = model.columnWidths[i];
    box(pdf, columnX(model, i), y, width, ROW_H, false);
    setFont(pdf, 9.5, style);
    if (grey) pdf.setTextColor(GREY_TEXT);
    const baseline = y + ROW_H / 2 + 1.2;
    if (model.align[i] === 'right') pdf.text(cell, columnX(model, i) + width - PAD, baseline, { align: 'right' });
    else pdf.text(cell, columnX(model, i) + PAD, baseline);
  });
}

function nextPage(pdf: Pdf, model: PdfTableModel): number {
  pdf.addPage();
  return drawTableHeader(pdf, model, MARGIN);
}

function drawRows(pdf: Pdf, model: PdfTableModel, start: number): number {
  let y = start;
  for (const row of model.rows) {
    if (y + ROW_H > BOTTOM) y = nextPage(pdf, model);
    drawCells(pdf, model, row.cells, y, 'normal', !!row.muted);
    y += ROW_H;
  }
  return y;
}

function drawTotals(pdf: Pdf, model: PdfTableModel, start: number): number {
  if (!model.totals) return start;
  const y = start + ROW_H + 0.8 > BOTTOM ? nextPage(pdf, model) : start;
  pdf.setDrawColor(BLACK);
  pdf.setLineWidth(0.3);
  pdf.line(MARGIN, y + 0.1, MARGIN + CONTENT_W, y + 0.1);
  drawCells(pdf, model, model.totals, y + 0.8, 'bold', false);
  return y + 0.8 + ROW_H;
}

function drawNotes(pdf: Pdf, model: PdfTableModel, start: number): void {
  let y = start + 5;
  for (const note of model.notes) {
    const lines = pdf.splitTextToSize(note, CONTENT_W) as string[];
    if (y + lines.length * 4 > BOTTOM + 4) { pdf.addPage(); y = MARGIN + 4; }
    setFont(pdf, 9);
    pdf.text(lines, MARGIN, y);
    y += lines.length * 4 + 1;
  }
}

function drawFooters(pdf: Pdf, model: PdfTableModel): void {
  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    pdf.setPage(page);
    setFont(pdf, 8);
    pdf.text(model.companyName, MARGIN, FOOTER_Y);
    pdf.text(pageLine(page, pages), PAGE_W - MARGIN, FOOTER_Y, { align: 'right' });
  }
}

export function renderTablePdf(model: PdfTableModel, logo: LogoImage | null): Blob {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  pdf.setProperties({ title: `${model.title} ${model.periodLine}` });
  pdf.setCreationDate(model.createdAt);
  const tableTop = drawTableHeader(pdf, model, drawTop(pdf, model, logo));
  const end = drawTotals(pdf, model, drawRows(pdf, model, tableTop));
  drawNotes(pdf, model, end);
  drawFooters(pdf, model);
  return pdf.output('blob');
}
