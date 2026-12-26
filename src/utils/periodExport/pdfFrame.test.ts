import jsPDF from 'jspdf';
import { describe, expect, it, vi } from 'vitest';
import { CONTENT_W, MAX_CELL_LINES, renderTablePdf, type PdfRow, type PdfTableModel } from './pdfFrame';
import type { TextPicture, TextPictureDrawer } from './textPicture';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const WIDTHS = [30, 30, 30, 117, 35, 35];
/** A4 landscape. */
const PAGE_HEIGHT_MM = 210;
const HEADERS = ['Datum', 'Art', 'Fahrer', 'Beschreibung', 'Einnahme', 'Ausgabe'];

const model = (rows: PdfRow[], more: Partial<PdfTableModel> = {}): PdfTableModel => ({
  companyName: 'Muster Fahrdienst GmbH',
  letterheadLines: ['Musterweg 1'],
  title: 'Testtitel',
  periodLine: 'Zeitraum: 01.12.2026 bis 07.12.2026',
  headers: HEADERS,
  columnWidths: WIDTHS,
  align: ['left', 'left', 'left', 'left', 'right', 'right'],
  rows,
  totals: ['Summe', '', '', '', '10,00 €', '2,00 €'],
  notes: [],
  createdAt: new Date('2026-12-26T09:00:00Z'),
  ...more,
});

const row = (description: string, driver = 'Anna Muster'): PdfRow =>
  ({ cells: ['01.12.2026', 'Beleg', driver, description, '', '5,00 €'] });

const bytes = async (blob: Blob): Promise<string> => Buffer.from(await blob.arrayBuffer()).toString('latin1');
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

/** A drawer that answers one line per call and records what it was asked to draw. */
function recorder(): { drawer: TextPictureDrawer; asked: string[] } {
  const asked: string[] = [];
  const drawer: TextPictureDrawer = request => {
    asked.push(request.text);
    const picture: TextPicture = {
      dataUrl: PIXEL, widthMm: 20, heightMm: request.lineHeightMm, lines: 1, baselineMm: 3,
    };
    return picture;
  };
  return { drawer, asked };
}

const render = (m: PdfTableModel, drawer: TextPictureDrawer = recorder().drawer) =>
  bytes(renderTablePdf(m, null, drawer));

describe('the shared period PDF frame', () => {
  it('has column widths that fill the content width', () => {
    expect(WIDTHS.reduce((a, b) => a + b, 0)).toBe(CONTENT_W);
  });

  it('repeats the header row and numbers the pages', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => row(`Beleg ${i}`));
    const text = await render(model(rows));
    const pages = pagesOf(text);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(count(text, '(Beschreibung)')).toBe(pages);
    expect(text).toContain(`Seite ${pages} / ${pages}`);
    expect(text).toContain(`Seite 1 / ${pages}`);
  });

  it('grows a row for a long description and stops at four lines with an ellipsis', async () => {
    const long = Array.from({ length: 120 }, (_, i) => `wort${i}`).join(' ');
    const one = await render(model([row('kurz')]));
    const many = await render(model(Array.from({ length: 12 }, () => row(long))));
    expect(pagesOf(one)).toBe(1);
    expect(pagesOf(many)).toBeGreaterThan(1);
    expect(many).toContain('\u0085');
    expect(count(many, 'wort0 wort1')).toBe(12);
    expect(many).not.toContain('wort60');
    expect(MAX_CELL_LINES).toBe(4);
  });

  it('a row of four lines takes about four lines of height, not one', async () => {
    const long = Array.from({ length: 120 }, (_, i) => `wort${i}`).join(' ');
    const rows = (description: string) => Array.from({ length: 18 }, () => row(description));
    expect(pagesOf(await render(model(rows('kurz'))))).toBe(1);
    expect(pagesOf(await render(model(rows(long))))).toBeGreaterThan(2);
  });

  it('draws what the font cannot as a picture and the rest as text', async () => {
    const { drawer, asked } = recorder();
    const text = await render(model([row('Fahrt', 'Şükrü Yıldız'), row('رحلة إلى المطار'), row('Beleg')]), drawer);
    expect(asked).toEqual(['Şükrü Yıldız', 'رحلة إلى المطار']);
    expect(count(text, '/Subtype /Image')).toBe(2);
    expect(text).toContain('(Anna Muster)');
  });

  it('draws the company name as a picture when it has letters outside the font', async () => {
    const { drawer, asked } = recorder();
    await render(model([row('x')], { companyName: 'Şahin Taksi' }), drawer);
    // letterhead and every page's footer
    expect(asked.filter(a => a === 'Şahin Taksi')).toHaveLength(2);
  });

  it('places a picture at the baseline spot of the text it replaces', async () => {
    const imageSpy = vi.spyOn(jsPDF.API as unknown as { addImage: (...args: unknown[]) => unknown }, 'addImage');
    const blob = renderTablePdf(model([row('x', 'Łukasz')]), null, recorder().drawer);
    const images = imageSpy.mock.calls as unknown as unknown[][];
    imageSpy.mockRestore();
    const picture = images.find(call => call[4] === 20);
    if (!picture) throw new Error('no picture was drawn');
    const [x, y, w, h] = [picture[2], picture[3], picture[4], picture[5]] as number[];
    // a text cell of the same row: its baseline is where the picture's own baseline (3 mm below its top) must land
    const pdfText = await bytes(blob);
    const found = /([\d.]+) ([\d.]+) Td\s*\(x\) Tj/.exec(pdfText);
    if (!found) throw new Error('no text cell in the row');
    const textBaselineMm = PAGE_HEIGHT_MM - (Number(found[2]) * 25.4) / 72;
    expect(x).toBeCloseTo(10 + WIDTHS[0] + WIDTHS[1] + 1.6, 5);
    expect(w).toBe(20);
    expect(h).toBeCloseTo(4.2, 5);
    expect(y + 3).toBeCloseTo(textBaselineMm, 2);
  });

  it('draws the summary block and the notes under the table', async () => {
    const text = await render(model([row('x')], {
      notes: ['Nicht enthalten: Buchung vom 01.12.2026 bis 09.12.2026.'],
      summary: [{ label: 'Bareinnahmen', value: '10,00 €' }, { label: 'Saldo des Zeitraums', value: '8,00 €', bold: true }],
    }));
    expect(text).toContain('Nicht enthalten: Buchung');
    expect(text).toContain('(Saldo des Zeitraums)');
  });

  it('names the software nowhere, and a company named so is seen', async () => {
    expect(await render(model([row('x')]))).not.toMatch(/professor/i);
    expect(await render(model([row('x')], { companyName: 'Professor Test GmbH' }))).toMatch(/professor/i);
  });

  it('draws a cell of white space only as nothing and does not throw', async () => {
    const { drawer, asked } = recorder();
    const text = await render(model([row('\t'), row('\n'), row('\u2003'), row('ok')]), drawer);
    expect(asked).toEqual([]);
    expect(text).toContain('(ok)');
  });

  it('keeps the last data row and the totals on one page, whatever the row count', async () => {
    for (let n = 1; n <= 45; n += 1) {
      const rows = Array.from({ length: n }, (_, i) => row(`Zeile${i}`));
      const text = await render(model(rows));
      const streams = text.split('endstream');
      const totalsStream = streams.find(s => s.includes('(Summe)'));
      expect(totalsStream, `n=${n}`).toBeDefined();
      expect(totalsStream, `n=${n}`).toContain(`(Zeile${n - 1})`);
    }
  });

  it('wraps a long letterhead line over up to three lines instead of cutting it', async () => {
    const long = Array.from({ length: 60 }, (_, i) => `strasse${i}`).join(' ');
    const text = await render(model([row('x')], { letterheadLines: [long] }));
    const shown = text.match(/\(strasse\d[^)]*\) Tj/g) ?? [];
    expect(shown.length).toBeGreaterThanOrEqual(2);
    expect(shown.length).toBeLessThanOrEqual(3);
  });

  it('asks the picture drawer for the grey of a muted row', async () => {
    const seen: (boolean | undefined)[] = [];
    const drawer: TextPictureDrawer = request => {
      seen.push(request.grey);
      return { dataUrl: PIXEL, widthMm: 20, heightMm: request.lineHeightMm, lines: 1, baselineMm: 3 };
    };
    await render(model([{ ...row('x', 'Şükrü'), muted: true }, row('y', 'Ağaç')]), drawer);
    expect(seen).toEqual([true, false]);
  });
});
