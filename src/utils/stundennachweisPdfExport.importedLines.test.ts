import { describe, expect, it } from 'vitest';
import { getStundennachweisBlob, type PdfNote, type StundennachweisExportData } from './stundennachweisPdfExport';

/**
 * The notes box on page 1 is drawn when its rows fit above the signature line. A long line of real
 * days (importedDayLines) wraps to several printed rows, so the fit check must count those rows.
 */

const PT_PER_MM = 72 / 25.4;
const PAGE_H_PT = 297 * PT_PER_MM;
// SIG_LINE_Y in the exporter: A4 height 297 mm - 12 mm margin - 8 mm.
const SIG_LINE_PT = PAGE_H_PT - (297 - 12 - 8) * PT_PER_MM;

const ZERO = { grundlohn: 0, nachtarbeit: 0, nacht04: 0, sonntag: 0, feiertag: 0, weihnachten: 0 };

const DAYS = Array.from({ length: 150 }, (_, i) => `${String(i % 30 + 1).padStart(2, '0')}.09.2026`).join(', ');
const LONG_LINE = `Zeiten vom ${DAYS} aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft`;

function note(i: number): PdfNote {
  return { note_date: `2026-09-${String(i + 1).padStart(2, '0')}`, note_text: `Hinweis ${i}` } as PdfNote;
}

function data(importedDayLines: string[] | undefined, noteCount: number): StundennachweisExportData {
  return {
    driver: { name: 'Test Fahrer' }, month: 9, year: 2026, rows: [], totals: ZERO,
    notes: Array.from({ length: noteCount }, (_, i) => note(i)),
    simulated: false,
    ...(importedDayLines ? { importedDayLines } : {}),
  };
}

async function pagesOf(d: StundennachweisExportData): Promise<string[]> {
  const raw = Buffer.from(await getStundennachweisBlob(d).arrayBuffer()).toString('latin1');
  // jsPDF writes one uncompressed content stream per page, in page order.
  return [...raw.matchAll(/stream\n([\s\S]*?)\nendstream/g)].map(m => m[1]);
}

/** Every `x y Td (text) Tj` of a page, y in pt from the page bottom. */
function textRows(page: string): { y: number; text: string }[] {
  const out: { y: number; text: string }[] = [];
  for (const m of page.matchAll(/([\d.]+) ([\d.]+) Td\s*\((.*?)\) Tj/g)) out.push({ y: Number(m[2]), text: m[3] });
  return out;
}

/** The printed rows of the notes box: everything after its title, page by page. */
function boxRowsOf(pages: string[]): { page: number; y: number; text: string }[] {
  return pages.flatMap((p, page) => {
    const rows = textRows(p);
    const at = rows.findIndex(r => r.text === 'Notizen / Hinweise');
    return at < 0 ? [] : rows.slice(at + 1).map(r => ({ page, ...r }));
  });
}

describe('importedDayLines in the notes box', () => {
  it('keeps every printed row of the box above the signature line, wherever the box lands', async () => {
    for (let n = 0; n <= 36; n++) {
      const rows = boxRowsOf(await pagesOf(data([LONG_LINE], n)));
      expect(rows.length).toBeGreaterThan(n);
      for (const r of rows.filter(x => x.page === 0)) expect(r.y, `${n} notes: ${r.text}`).toBeGreaterThan(SIG_LINE_PT);
    }
  });

  it('puts the box on a second page once the wrapped rows no longer fit', async () => {
    const pageOfBox = async (n: number) => boxRowsOf(await pagesOf(data([LONG_LINE], n)))[0].page;
    expect(await pageOfBox(0)).toBe(0);
    expect(await pageOfBox(36)).toBe(1);
  });

  it('draws the whole line, wrapped into rows inside the box width', async () => {
    const rows = boxRowsOf(await pagesOf(data([LONG_LINE], 0)));
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.map(r => r.text).join(' ')).toContain('Zeiten vom 01.09.2026');
    expect(rows[rows.length - 1].text).toContain('letzte Ankunft');
    expect(rows.every(r => r.text.length < LONG_LINE.length / 2)).toBe(true);
  });
});
