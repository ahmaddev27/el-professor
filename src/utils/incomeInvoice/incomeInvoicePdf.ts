/**
 * Draws an Umsatzrechnung (jsPDF, A4 landscape). It draws what
 * `buildIncomeInvoiceDocument` made and computes no figure. The file names the
 * company and nobody else: title is the only metadata set.
 */
import jsPDF from 'jspdf';
import { INVOICE_TOTALS_LABEL, pageLine } from './documentText';
import type { DocumentLine, InvoiceDocumentModel } from './documentModel';
import type { LogoImage } from './logoImage';

const PAGE_W = 297;
const MARGIN = 10;
const CONTENT_W = PAGE_W - 2 * MARGIN;
/** The last y a table row may reach; the footnote and footer sit below. */
const BOTTOM = 190;
const FOOTNOTE_Y = 196;
const FOOTER_Y = 202;
/** Column widths in mm, in header order; they add up to `CONTENT_W`. */
const COLUMN_W = [52, 36, 36, 40, 36, 42, 35];
const LOGO_W = 45;
const LOGO_H = 22;
const ROW_H = 6.8;
const HEAD_LINE_H = 4;
const PAD = 1.6;
const FILL_HEAD = 235;
const GREY_LINE = 153;
const GREY_TEXT = 120;
const BLACK = 17;

type Pdf = jsPDF;

function setFont(pdf: Pdf, size: number, style: 'normal' | 'bold' | 'italic' = 'normal'): void {
  pdf.setFont('helvetica', style);
  pdf.setFontSize(size);
  pdf.setTextColor(BLACK);
}

const columnX = (index: number): number =>
  MARGIN + COLUMN_W.slice(0, index).reduce((a, b) => a + b, 0);

function drawLogo(pdf: Pdf, logo: LogoImage): void {
  const scale = Math.min(LOGO_W / logo.width, LOGO_H / logo.height);
  pdf.addImage(logo.dataUrl, 'PNG', MARGIN, MARGIN, logo.width * scale, logo.height * scale);
}

/** The company at the top right; answers the y below it. */
function drawLetterhead(pdf: Pdf, model: InvoiceDocumentModel): number {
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
function drawTop(pdf: Pdf, model: InvoiceDocumentModel, logo: LogoImage | null): number {
  if (logo) drawLogo(pdf, logo);
  let y = Math.max(drawLetterhead(pdf, model), MARGIN + LOGO_H) + 6;
  setFont(pdf, 16, 'bold');
  pdf.text(model.title, MARGIN, y);
  y += 6.5;
  setFont(pdf, 11, 'bold');
  pdf.text(model.periodLine, MARGIN, y);
  y += 5.5;
  setFont(pdf, 10, 'italic');
  pdf.text(model.subtitle, MARGIN, y);
  return y + 4;
}

function box(pdf: Pdf, x: number, y: number, w: number, h: number, fill: boolean): void {
  pdf.setDrawColor(GREY_LINE, GREY_LINE, GREY_LINE);
  pdf.setLineWidth(0.2);
  pdf.setFillColor(FILL_HEAD, FILL_HEAD, FILL_HEAD);
  pdf.rect(x, y, w, h, fill ? 'FD' : 'S');
}

function drawTableHeader(pdf: Pdf, model: InvoiceDocumentModel, y: number): number {
  setFont(pdf, 9, 'bold');
  const lines = model.headers.map((h, i) => pdf.splitTextToSize(h, COLUMN_W[i] - 2 * PAD) as string[]);
  const height = Math.max(...lines.map(l => l.length)) * HEAD_LINE_H + 2 * PAD;
  lines.forEach((cell, i) => {
    box(pdf, columnX(i), y, COLUMN_W[i], height, true);
    setFont(pdf, 9, 'bold');
    pdf.text(cell, columnX(i) + COLUMN_W[i] / 2, y + PAD + 3, { align: 'center' });
  });
  return y + height;
}

/** Date left, money right, number centred. */
function drawCells(pdf: Pdf, cells: readonly string[], y: number, style: 'normal' | 'bold', grey: boolean): void {
  cells.forEach((cell, i) => {
    box(pdf, columnX(i), y, COLUMN_W[i], ROW_H, false);
    setFont(pdf, 9.5, style);
    if (grey) pdf.setTextColor(GREY_TEXT);
    const baseline = y + ROW_H / 2 + 1.2;
    if (i === 0) pdf.text(cell, columnX(i) + PAD, baseline);
    else if (i === cells.length - 1) pdf.text(cell, columnX(i) + COLUMN_W[i] / 2, baseline, { align: 'center' });
    else pdf.text(cell, columnX(i) + COLUMN_W[i] - PAD, baseline, { align: 'right' });
  });
}

function nextPage(pdf: Pdf, model: InvoiceDocumentModel): number {
  pdf.addPage();
  return drawTableHeader(pdf, model, MARGIN);
}

function drawRows(pdf: Pdf, model: InvoiceDocumentModel, rows: DocumentLine[], start: number): number {
  let y = start;
  for (const row of rows) {
    if (y + ROW_H > BOTTOM) y = nextPage(pdf, model);
    drawCells(pdf, row.cells, y, 'normal', row.cancelled);
    y += ROW_H;
  }
  return y;
}

function drawTotals(pdf: Pdf, model: InvoiceDocumentModel, start: number): void {
  const y = start + ROW_H + 0.8 > BOTTOM ? nextPage(pdf, model) : start;
  pdf.setDrawColor(BLACK);
  pdf.setLineWidth(0.3);
  pdf.line(MARGIN, y + 0.1, MARGIN + CONTENT_W, y + 0.1);
  drawCells(pdf, [INVOICE_TOTALS_LABEL, ...model.totals, ''], y + 0.8, 'bold', false);
}

function drawFooters(pdf: Pdf, model: InvoiceDocumentModel): void {
  const pages = pdf.getNumberOfPages();
  for (let page = 1; page <= pages; page += 1) {
    pdf.setPage(page);
    setFont(pdf, 8);
    pdf.text(model.footnote, MARGIN, FOOTNOTE_Y);
    pdf.text(model.companyName, MARGIN, FOOTER_Y);
    pdf.text(model.issuedLine, PAGE_W / 2, FOOTER_Y, { align: 'center' });
    pdf.text(pageLine(page, pages), PAGE_W - MARGIN, FOOTER_Y, { align: 'right' });
  }
}

export function renderIncomeInvoicePdf(model: InvoiceDocumentModel, logo: LogoImage | null): Blob {
  const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  pdf.setProperties({ title: `${model.title} ${model.periodLine}` });
  // A re-print of the same invoice carries the same date.
  pdf.setCreationDate(model.issuedAt);
  const tableTop = drawTableHeader(pdf, model, drawTop(pdf, model, logo));
  drawTotals(pdf, model, drawRows(pdf, model, model.rows, tableTop));
  drawFooters(pdf, model);
  return pdf.output('blob');
}
