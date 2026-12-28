import jsPDF from 'jspdf';
import { describe, expect, it } from 'vitest';
import type { TextPicture, TextPictureDrawer } from '../periodExport/textPicture';
import { buildIncomeExportDocument } from './documentModel';
import { COLUMN_W, CONTENT_W, PAD, renderIncomeExportPdf } from './pdf';
import { samplePreview, sampleSegments } from './samplePreview';
import type { InvoicePreview } from './types';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const CREATED = new Date('2026-02-15T11:00:00Z');

const pdfText = async (blob: Blob): Promise<string> => Buffer.from(await blob.arrayBuffer()).toString('latin1');
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

function modelOf(weeks: number, overrides: Partial<InvoicePreview> = {}) {
  const preview = samplePreview({ segments: sampleSegments(weeks), ...overrides });
  const segments = preview.segments;
  return buildIncomeExportDocument(preview, { start: segments[0].start, end: segments[weeks - 1].end }, CREATED);
}

/** Answers every request with a one-pixel picture and remembers what was asked. */
function recorder(): { drawer: TextPictureDrawer; asked: string[] } {
  const asked: string[] = [];
  const drawer: TextPictureDrawer = request => {
    asked.push(request.text);
    const picture: TextPicture = { dataUrl: PIXEL, widthMm: 20, heightMm: request.lineHeightMm, lines: 1, baselineMm: 3 };
    return picture;
  };
  return { drawer, asked };
}

const render = (weeks: number, overrides: Partial<InvoicePreview> = {}) =>
  pdfText(renderIncomeExportPdf(modelOf(weeks, overrides), null));

describe('the Umsatzübersicht PDF', () => {
  it('is one A4 landscape page for a few rows', async () => {
    const text = await render(4);
    expect(pagesOf(text)).toBe(1);
    expect(text).toMatch(/MediaBox \[0 0 841\.8899\d* 595/);
    expect(text).toContain('Seite 1 / 1');
    expect(text).toContain('Summe');
    expect(text).toContain('Umsatzübersicht');
  });

  it('repeats the table header on every page, a year of weeks included', async () => {
    const text = await render(53);
    const pages = pagesOf(text);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(count(text, 'Überweisungssumme')).toBe(pages);
    expect(text).toContain(`Seite ${pages} / ${pages}`);
  });

  it('prints none of the four hidden items, no number and no issue date', async () => {
    const text = await render(4);
    for (const gone of ['Dashboard', 'Rechnungsnummer', 'Umsatzrechnung', 'Erstellt am', 'Ein Tag umfasst', '04:00 Uhr', '15.02.2026']) {
      expect(text, gone).not.toContain(gone);
    }
    expect(text).toContain('Muster Fahrdienst GmbH');
  });

  it('says in the document which booking was left out, one line for each', async () => {
    const text = await render(2, { cutRows: [{ start: '2026-01-30', end: '2026-02-03' }, { start: '2026-02-20', end: '2026-02-24' }] });
    expect(text).toContain('Nicht enthalten: Buchungen vom 30.01.2026 bis 03.02.2026, sie reichen über den Zeitraum hinaus.');
    expect(text).toContain('Nicht enthalten: Buchungen vom 20.02.2026 bis 24.02.2026');
  });

  it('prints no such line when nothing is cut', async () => {
    expect(await render(2)).not.toContain('Nicht enthalten');
  });

  it('has six columns that fill the content width', () => {
    expect(COLUMN_W).toHaveLength(6);
    expect(COLUMN_W.reduce((a, b) => a + b, 0)).toBe(CONTENT_W);
  });

  it('draws the last amount column right-aligned like the other amounts', async () => {
    const model = modelOf(2);
    const text = await render(2);
    // A short document draws larger type (`pageFit.ts`): measure at the size the PDF states for this very text.
    const at = text.match(/\/F1 ([\d.]+) Tf\n[^\n]*\n[^\n]*\n([\d.]+) ([\d.]+) Td\s*\(664,19/);
    expect(at, 'the last amount is drawn').not.toBeNull();
    const pdf = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
    pdf.setFont('helvetica', 'normal');
    pdf.setFontSize(Number(at![1]));
    // The frame folds every run of white space (a no-break space included) to one space before it draws and aligns.
    const drawn = model.rows[0].cells[5].replace(/\s+/g, ' ').trim();
    const endMm = (Number(at![2]) * 25.4) / 72 + pdf.getTextWidth(drawn);
    expect(Math.abs(endMm - (CONTENT_W + 10 - PAD))).toBeLessThan(0.3);
  });

  it('names the software nowhere, metadata and file name included', async () => {
    const model = modelOf(2);
    const text = await render(2);
    expect(text).not.toMatch(/professor/i);
    expect(text).not.toMatch(/\/(Author|Creator|Keywords|Subject) /);
    expect(model.pdfFileName).not.toMatch(/professor/i);
    expect(model.excelFileName).not.toMatch(/professor/i);
  });

  it('would catch the word: a company named so is seen', async () => {
    const letterhead = { ...samplePreview().letterhead, name: 'Professor Test GmbH' };
    expect(await render(1, { letterhead })).toMatch(/professor/i);
  });

  it('draws with a logo', async () => {
    const blob = renderIncomeExportPdf(modelOf(1), { dataUrl: PIXEL, width: 1, height: 1 });
    expect(await pdfText(blob)).toContain('/Subtype /Image');
  });
});

describe('text Helvetica cannot draw', () => {
  const arabic = 'شركة النقل المثالية';
  const turkish = 'Şahin Taşımacılık';

  it('goes through the picture path for an Arabic company and a name with ş, and nothing else does', () => {
    const { drawer, asked } = recorder();
    const letterhead = { ...samplePreview().letterhead, name: arabic, streetLine: `${turkish} Str. 1` };
    renderIncomeExportPdf(modelOf(2, { letterhead }), null, drawer);
    expect(asked).toContain(arabic);
    expect(asked.some(text => text.includes(turkish))).toBe(true);
    expect(asked.filter(text => !/[^\u0000-ÿ€]/.test(text) && !text.includes(arabic))).toEqual([]);
  });

  it('draws the table, the totals and the page line as text in that same document', async () => {
    const { drawer } = recorder();
    const letterhead = { ...samplePreview().letterhead, name: arabic };
    const text = await pdfText(renderIncomeExportPdf(modelOf(2, { letterhead }), null, drawer));
    expect(text).toContain('Seite 1 / 1');
    expect(text).toContain('664,19');
    expect(text).toContain('Summe');
  });

  it('asks for no picture when everything is Latin', () => {
    const { drawer, asked } = recorder();
    renderIncomeExportPdf(modelOf(2), null, drawer);
    expect(asked).toEqual([]);
  });
});
