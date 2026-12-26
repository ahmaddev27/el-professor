import { describe, expect, it } from 'vitest';
import { renderTablePdf } from '../periodExport/pdfFrame';
import type { TextPicture, TextPictureDrawer } from '../periodExport/textPicture';
import { buildCashBookDocument } from './documentModel';
import { cashBookPdfModel } from './exportModels';
import type { CashLedgerEntry } from '../cashLedger';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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

const entry = (id: string, date: string, description: string, driverName = 'Max Muster', amountCents = 500): CashLedgerEntry => ({
  id, date, description, driverName, amountCents, direction: 'out', source: 'beleg',
});

const pdf = async (entries: CashLedgerEntry[], drawer: TextPictureDrawer) => {
  const doc = buildCashBookDocument({
    entries, from: '2026-11-01', to: '2026-11-30', companyName: 'Beispiel Taxi GmbH', letterheadLines: ['Musterweg 1'],
  });
  const blob = renderTablePdf(cashBookPdfModel(doc, new Date('2026-12-01T10:00:00Z')), null, drawer);
  return Buffer.from(await blob.arrayBuffer()).toString('latin1');
};
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('the Kassenbuch PDF', () => {
  it('draws a text outside the PDF font as a picture and keeps the rest as text', async () => {
    const { drawer, asked } = recorder();
    const text = await pdf([
      entry('a', '2026-11-03', 'مصاريف وقود', 'Ayşe Demir'),
      entry('b', '2026-11-04', 'Tanken', 'Zeynep Çelik'),
    ], drawer);
    expect(asked).toEqual(expect.arrayContaining(['مصاريف وقود', 'Ayşe Demir']));
    expect(asked).not.toContain('Tanken');
    expect(asked).not.toContain('Zeynep Çelik');
    expect(text).toContain('(Tanken)');
  });

  it('wraps a long description to four lines with an ellipsis and repeats the header on a second page', async () => {
    const long = Array.from({ length: 120 }, (_, i) => `wort${i}`).join(' ');
    const rows = Array.from({ length: 14 }, (_, i) => entry(`id${i}`, '2026-11-03', long));
    const text = await pdf(rows, recorder().drawer);
    const pages = pagesOf(text);
    expect(pages).toBeGreaterThan(1);
    // Every page that carries rows has the header; a last page may hold only the block under the table.
    expect(count(text, '(Beschreibung)')).toBeGreaterThanOrEqual(pages - 1);
    expect(count(text, '(Beschreibung)')).toBeGreaterThanOrEqual(2);
    expect(text).toContain('\u0085');
    expect(text).not.toContain('wort60');
    expect(text).toContain(`Seite ${pages} / ${pages}`);
  });

  it('lists the rows ascending by date', async () => {
    const text = await pdf([
      entry('z', '2026-11-20', 'Spaeter'), entry('y', '2026-11-02', 'Frueher'),
    ], recorder().drawer);
    expect(text.indexOf('(Frueher)')).toBeGreaterThan(-1);
    expect(text.indexOf('(Frueher)')).toBeLessThan(text.indexOf('(Spaeter)'));
  });

  it('carries no product mark, no document number and no issue date', async () => {
    const text = await pdf([entry('a', '2026-11-03', 'Tanken')], recorder().drawer);
    expect(text).not.toMatch(/El-Professor|El Professor|ElProfessor/i);
    expect(text).not.toMatch(/Rechnungsnummer|Belegnummer|Nr\.|Ausgestellt|Ausstellungsdatum|Rechnungsdatum/);
    expect(text).toContain('Saldo des Zeitraums');
  });
});
