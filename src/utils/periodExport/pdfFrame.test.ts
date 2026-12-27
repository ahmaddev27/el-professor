import jsPDF from 'jspdf';
import { describe, expect, it, vi } from 'vitest';
import { CONTENT_W, MAX_CELL_LINES, renderTablePdf, type PdfRow, type PdfTableModel } from './pdfFrame';
import { PLAIN, type PageFitter } from './pageFit';
import type { TextPicture, TextPictureDrawer, PictureRequest } from './textPicture';
import { EXPORT_HEADERS } from '../incomeExport/text';
import { COLUMN_W as INCOME_WIDTHS } from '../incomeExport/pdf';
import { CASH_BOOK_BLOCK_LABELS, CASH_BOOK_SALDO_LABEL, CASH_SUMMARY_HEADERS } from '../cashBookExport/documentText';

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
    // The fit measures each size it tries (`pageFit.ts`), so a text may be asked for more than once; only these two are.
    expect([...new Set(asked)]).toEqual(['Şükrü Yıldız', 'رحلة إلى المطار']);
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
    const heights: number[] = [];
    const drawer: TextPictureDrawer = request => {
      heights.push(request.lineHeightMm);
      return recorder().drawer(request);
    };
    const blob = renderTablePdf(model([row('x', 'Łukasz')]), null, drawer);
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
    // As high as the line it was asked for: 4.2 mm on a full page, more on a short one that draws larger type.
    expect(h).toBeCloseTo(heights[heights.length - 1], 5);
    expect(h).toBeGreaterThanOrEqual(4.2);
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
    const seen = new Map<string, Set<boolean | undefined>>();
    const drawer: TextPictureDrawer = request => {
      seen.set(request.text, (seen.get(request.text) ?? new Set()).add(request.grey));
      return { dataUrl: PIXEL, widthMm: 20, heightMm: request.lineHeightMm, lines: 1, baselineMm: 3 };
    };
    await render(model([{ ...row('x', 'Şükrü'), muted: true }, row('y', 'Ağaç')]), drawer);
    // Measured and drawn alike: every ask for the muted row's text is grey, none for the other.
    expect(seen).toEqual(new Map([['Şükrü', new Set([true])], ['Ağaç', new Set([false])]]));
  });
});

// ── A short document uses its page (owner, 27.12.2026; `pageFit.ts`) ─────────────────────────────────────────────────

const MM = 25.4 / 72;
/** The frame with the fit switched off: what it drew before a short document got larger type. */
const FULL_PAGE: PageFitter = () => ({ fit: PLAIN, offset: 0 });
/** The last line a table row may reach (`BOTTOM`), the lowest any box may reach, and the footer's baseline. */
const TABLE_BOTTOM = 190;
const LOWEST = 194;
const FOOTER_Y = 202;
/** Every kind the Kassenübersicht can list under its table, the Saldo last: eight at most. */
const KINDS: string[] = [...Object.values(CASH_BOOK_BLOCK_LABELS), CASH_BOOK_SALDO_LABEL];
const LETTERHEAD = ['Musterweg 1', '12345 Musterstadt', '+49 000 000000', 'USt-IdNr.: DE000000000'];

interface DrawnLine { text: string; x: number; y: number }
/** One text as the page holds it: positions in mm from the page's top left, every line of it. */
interface DrawnText { bold: boolean; size: number; lines: DrawnLine[] }
interface DrawnBox { left: number; right: number; top: number; bottom: number }

/** The content stream of every page, in page order. */
const pageStreams = (pdf: string): string[] =>
  [...pdf.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map(m => m[1]).filter(stream => /(^|\n)BT\n/.test(stream));

const unescape = (text: string): string => text.replace(/\\(.)/g, '$1').replace(/\x80/g, '€');

function textsOf(stream: string): DrawnText[] {
  return [...stream.matchAll(/BT\n([\s\S]*?)\nET/g)].map(([, block]) => {
    const [, font, size] = /\/F(\d+) ([\d.]+) Tf/.exec(block)!;
    const lines: DrawnLine[] = [];
    let at: [number, number] | null = null;
    // The first Td places the text; a later one moves to its next line.
    for (const [, dx, dy, shown] of block.matchAll(/([\d.-]+) ([\d.-]+) Td|\(((?:\\.|[^\\)])*)\) Tj/g)) {
      if (shown === undefined) at = at ? [at[0] + Number(dx), at[1] + Number(dy)] : [Number(dx), Number(dy)];
      else lines.push({ text: unescape(shown), x: at![0] * MM, y: PAGE_HEIGHT_MM - at![1] * MM });
    }
    return { bold: font === '2', size: Number(size), lines };
  });
}

function boxesOf(stream: string): DrawnBox[] {
  return [...stream.matchAll(/([\d.-]+) ([\d.-]+) ([\d.-]+) ([\d.-]+) re\n/g)].map(([, x, y, w, h]) => {
    const [a, b] = [PAGE_HEIGHT_MM - Number(y) * MM, PAGE_HEIGHT_MM - (Number(y) + Number(h)) * MM];
    return { left: Number(x) * MM, right: (Number(x) + Number(w)) * MM, top: Math.min(a, b), bottom: Math.max(a, b) };
  });
}

const ruler = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
const widthOf = (text: string, size: number, bold: boolean): number => {
  ruler.setFont('helvetica', bold ? 'bold' : 'normal');
  ruler.setFontSize(size);
  return ruler.getTextWidth(text);
};

const de = (day: Date): string =>
  `${String(day.getUTCDate()).padStart(2, '0')}.${String(day.getUTCMonth() + 1).padStart(2, '0')}.${day.getUTCFullYear()}`;
/** Week `i` of 2026, from Monday 05.01.2026 on. */
const weekOf = (i: number): string =>
  `${de(new Date(Date.UTC(2026, 0, 5 + 7 * i)))} bis ${de(new Date(Date.UTC(2026, 0, 11 + 7 * i)))}`;

/** The Kassenübersicht's shape: three columns, two of them `figures`, and the kinds of the period under the table. */
const cashDoc = (weeks: number, kinds = KINDS.length, value = (i: number) => `-12${i}.456,78 €`): PdfTableModel => model([], {
  title: 'Kassenübersicht', letterheadLines: LETTERHEAD, headers: CASH_SUMMARY_HEADERS,
  columnWidths: [97, 90, 90], align: ['left', 'figures', 'figures'],
  rows: Array.from({ length: weeks }, (_, i) => ({ cells: [weekOf(i), '12.345,67 €', '-1.234,50 €'] })),
  totals: ['Summe', '123.456,78 €', '98.765,43 €'],
  summary: KINDS.slice(-kinds).map((label, i) => ({ label, value: value(i), bold: label === CASH_BOOK_SALDO_LABEL })),
});

/** The Umsatzübersicht's shape: six right-aligned columns and the notes under the table. */
const incomeDoc = (weeks: number, notes = 0): PdfTableModel => model([], {
  title: 'Umsatzübersicht', letterheadLines: LETTERHEAD, headers: EXPORT_HEADERS, columnWidths: INCOME_WIDTHS,
  align: ['left', 'right', 'right', 'right', 'right', 'right'],
  rows: Array.from({ length: weeks }, (_, i) => ({ cells: [weekOf(i), ...Array<string>(5).fill('12.345,67 €')] })),
  totals: ['Summe', ...Array<string>(5).fill('123.456,78 €')],
  notes: Array<string>(notes).fill('Nicht enthalten: Buchungen vom 28.12.2026 bis 03.01.2027, sie reichen über den Zeitraum hinaus.'),
});

const drawPages = async (m: PdfTableModel, fitter?: PageFitter): Promise<string[]> =>
  pageStreams(await bytes(renderTablePdf(m, null, recorder().drawer, fitter)));
const textNamed = (stream: string, text: string): DrawnText | undefined =>
  textsOf(stream).find(drawn => drawn.lines[0].text === text);

describe('the shared period PDF frame: a short document uses its page', () => {
  /** Draws a short document and checks its one page: the room left is split equally above and below. Answers the type size of its rows. */
  async function splitPage(doc: PdfTableModel): Promise<number> {
    const name = `${doc.title} ${doc.rows.length} weeks, ${doc.summary?.length ?? 0} kinds`;
    const pages = await drawPages(doc);
    expect(pages, name).toHaveLength(1);
    // The title, the period and the footer keep their size.
    expect(textNamed(pages[0], doc.title)!.size).toBe(16);
    expect(textNamed(pages[0], doc.periodLine)!.size).toBe(11);
    expect(textNamed(pages[0], 'Seite 1 / 1')!.size).toBe(8);
    // Larger type cuts no word of a header: each one is drawn whole, over one line or more.
    const drawn = textsOf(pages[0]).map(text => text.lines.map(line => line.text).join(' '));
    for (const header of doc.headers) expect(drawn, `${name}: ${header}`).toContain(header);
    // A full page starts its table right under the period line: the room above is measured from there.
    const top = Math.min(...boxesOf((await drawPages(doc, FULL_PAGE))[0]).map(box => box.top));
    const boxes = boxesOf(pages[0]);
    const above = Math.min(...boxes.map(box => box.top)) - top;
    const below = TABLE_BOTTOM - Math.max(...boxes.map(box => box.bottom));
    expect(above, name).toBeGreaterThan(1);
    expect(Math.abs(above - below), name).toBeLessThanOrEqual(0.2);
    return textNamed(pages[0], doc.rows[0].cells[0])!.size;
  }

  it('draws one week and five weeks on one page in larger type, the room left split equally above and below', async () => {
    for (const doc of [cashDoc(1, 7), cashDoc(5, 7), cashDoc(1, 3), incomeDoc(1), incomeDoc(5)]) {
      expect(await splitPage(doc), `${doc.title} ${doc.rows.length}`).toBeGreaterThan(9.5);
    }
  });

  it('keeps the type of a full page when all eight kinds stand under the table: a larger one would wrap their names', async () => {
    // In 277 / 8 mm, `Sonstige Einnahmen` and `Saldo des Zeitraums` take two lines at any size above 9 pt.
    for (const doc of [cashDoc(1), cashDoc(5)]) expect(await splitPage(doc)).toBe(9.5);
  });

  it('keeps every box above 194 mm for 1 to 40 weeks, and the income document gains no page and draws a long one as before', async () => {
    for (let weeks = 1; weeks <= 40; weeks += 1) {
      for (const doc of [cashDoc(weeks, 1), cashDoc(weeks), incomeDoc(weeks), incomeDoc(weeks, 3)]) {
        const name = `${doc.title} ${weeks}`;
        const pages = await drawPages(doc);
        expect(Math.max(...pages.flatMap(boxesOf).map(box => box.bottom)), name).toBeLessThanOrEqual(LOWEST + 0.05);
        if (doc.title !== 'Umsatzübersicht') continue;
        const before = await drawPages(doc, FULL_PAGE);
        expect(pages.length, name).toBeLessThanOrEqual(before.length);
        if (before.length >= 2) expect(pages, name).toEqual(before);
      }
    }
  });

  it('keeps the last week with the Summe row, and the notes and the kinds off the footer', async () => {
    for (let weeks = 1; weeks <= 40; weeks += 1) {
      for (const doc of [cashDoc(weeks), incomeDoc(weeks, 3)]) {
        const name = `${doc.title} ${weeks}`;
        const pages = await drawPages(doc);
        const withSumme = pages.find(page => textNamed(page, 'Summe'));
        expect(withSumme && textNamed(withSumme, doc.rows[weeks - 1].cells[0]), name).toBeDefined();
        for (const page of pages) {
          const body = textsOf(page).flatMap(text => text.lines).filter(line => Math.abs(line.y - FOOTER_Y) > 0.01);
          expect(Math.max(...body.map(line => line.y)), name).toBeLessThanOrEqual(LOWEST);
        }
      }
    }
  });

  it('draws all eight kinds with no name cut and no amount outside its cell', async () => {
    expect(KINDS).toHaveLength(8);
    for (const weeks of [1, 5, 12, 30]) {
      const doc = cashDoc(weeks, KINDS.length, i => `-${i + 1}.234.567,89 €`);
      const pages = await drawPages(doc);
      const page = pages[pages.length - 1];
      expect(pages.join('\f')).not.toContain('\u0085');
      const width = CONTENT_W / KINDS.length;
      doc.summary!.forEach((kind, i) => {
        const [left, right] = [10 + i * width, 10 + (i + 1) * width];
        const name = textsOf(page).find(text => text.lines.map(line => line.text).join(' ') === kind.label);
        expect(name, `${kind.label}, ${weeks} weeks`).toBeDefined();
        for (const line of name!.lines) {
          expect(line.x).toBeGreaterThanOrEqual(left);
          expect(line.x + widthOf(line.text, name!.size, true)).toBeLessThanOrEqual(right);
        }
        const value = textNamed(page, kind.value)!;
        expect(value, `${kind.value}, ${weeks} weeks`).toBeDefined();
        expect(value.lines[0].x).toBeGreaterThanOrEqual(left + 1.6 - 0.01);
        expect(value.lines[0].x + widthOf(kind.value, value.size, value.bold)).toBeLessThanOrEqual(right - 1.6 + 0.01);
      });
    }
  });

  it("ends the amounts of a 'figures' column at one x and centres the widest under its header", async () => {
    const rows = [['1,00 €', '5,00 €'], ['-123,40 €', '-1.234,50 €'], ['99,99 €', '7,10 €']];
    const doc = model([], {
      headers: CASH_SUMMARY_HEADERS, columnWidths: [97, 90, 90], align: ['left', 'figures', 'figures'],
      rows: rows.map((cells, i) => ({ cells: [weekOf(i), ...cells] })), totals: ['Summe', '-22,41 €', '-1.222,40 €'],
    });
    // A short document in larger type, and a long one of two pages at a full page's size.
    const long = { ...doc, rows: [...doc.rows, ...Array.from({ length: 40 }, (_, i) => ({ cells: [weekOf(i + 3), '2,00 €', '3,00 €'] }))] };
    for (const shown of [doc, long]) {
      const texts = (await drawPages(shown)).flatMap(textsOf);
      for (const column of [1, 2]) {
        const [left, width] = [10 + shown.columnWidths.slice(0, column).reduce((a, b) => a + b, 0), shown.columnWidths[column]];
        const cells = [...rows.map(cells => cells[column - 1]), shown.totals![column]];
        const drawn = cells.map(cell => {
          const text = texts.find(t => t.lines[0].text === cell && t.lines[0].x > left && t.lines[0].x < left + width);
          if (!text) throw new Error(`${cell} is not drawn in column ${column}`);
          return { end: text.lines[0].x + widthOf(cell, text.size, text.bold), width: widthOf(cell, text.size, text.bold) };
        });
        for (const { end } of drawn) expect(end).toBeCloseTo(drawn[0].end, 3);
        const widest = Math.max(...drawn.map(d => d.width));
        expect(drawn[0].end - widest / 2).toBeCloseTo(left + width / 2, 3);
      }
    }
  });

  it('draws a text outside the font as a picture that grows with the type', async () => {
    const asked = async (m: PdfTableModel): Promise<PictureRequest[]> => {
      const requests: PictureRequest[] = [];
      const drawer: TextPictureDrawer = request => {
        requests.push(request);
        return recorder().drawer(request);
      };
      const pages = pageStreams(await bytes(renderTablePdf(m, null, drawer)));
      expect(pages.length).toBeGreaterThan(0);
      return requests.filter(request => request.text === 'Şükrü Yıldız');
    };
    const short = model([row('x', 'Şükrü Yıldız')]);
    const drawnLast = (await asked(short)).pop()!;
    const page = (await drawPages(short))[0];
    // As large as the text beside it in the same row, and as high as its line.
    expect(drawnLast.sizePt).toBeGreaterThan(9.5);
    expect(drawnLast.sizePt).toBeCloseTo(textNamed(page, 'x')!.size, 5);
    expect(drawnLast.lineHeightMm).toBeCloseTo((4.2 * drawnLast.sizePt) / 9.5, 5);
    const long = model(Array.from({ length: 40 }, (_, i) => row(`Zeile${i}`, 'Şükrü Yıldız')));
    expect(new Set((await asked(long)).map(request => request.sizePt))).toEqual(new Set([9.5]));
  });
});
