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

const pdf = async (entries: CashLedgerEntry[], drawer: TextPictureDrawer, from = '2026-11-01', to = '2026-11-30') => {
  const doc = buildCashBookDocument({
    entries, from, to, companyName: 'Beispiel Taxi GmbH', letterheadLines: ['Musterweg 1'],
  });
  const blob = renderTablePdf(cashBookPdfModel(doc, new Date('2026-12-01T10:00:00Z')), null, drawer);
  return Buffer.from(await blob.arrayBuffer()).toString('latin1');
};
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('the Kassenübersicht PDF', () => {
  it('draws no driver and no description, as text or as a picture', async () => {
    const { drawer, asked } = recorder();
    const text = await pdf([
      entry('a', '2026-11-03', 'مصاريف وقود', 'Ayşe Demir'),
      entry('b', '2026-11-04', 'Tanken', 'Zeynep Çelik'),
      entry('c', '2026-11-05', 'Waschanlage', 'Max Muster'),
    ], drawer);
    for (const word of ['Tanken', 'Waschanlage', 'Max Muster', 'Ay', 'Zeynep']) expect(text).not.toContain(word);
    expect(asked).not.toEqual(expect.arrayContaining(['مصاريف وقود']));
    expect(asked).not.toEqual(expect.arrayContaining(['Ayşe Demir']));
    expect(asked).not.toEqual(expect.arrayContaining(['Zeynep Çelik']));
    expect(text).toContain('(02.11.2026 bis 08.11.2026)');
  });

  it('lists the weeks ascending and repeats the header on every page of a whole year', async () => {
    const text = await pdf([entry('a', '2026-06-03', 'Tanken')], recorder().drawer, '2026-01-01', '2026-12-31');
    const pages = pagesOf(text);
    expect(count(text, ' bis ')).toBeGreaterThanOrEqual(53);
    expect(text.indexOf('(01.01.2026 bis 04.01.2026)')).toBeGreaterThan(-1);
    expect(text.indexOf('(01.01.2026 bis 04.01.2026)')).toBeLessThan(text.indexOf('(28.12.2026 bis 31.12.2026)'));
    // Every page that carries rows has the header; a last page may hold only the block under the table.
    expect(count(text, '(Einnahmen \\(bar\\))')).toBeGreaterThanOrEqual(Math.max(1, pages - 1));
    expect(text).toContain(`Seite ${pages} / ${pages}`);
  });

  it('carries no product mark, no document number and no issue date', async () => {
    const text = await pdf([entry('a', '2026-11-03', 'Tanken')], recorder().drawer);
    expect(text).not.toMatch(/El-Professor|El Professor|ElProfessor/i);
    expect(text).not.toMatch(/Rechnungsnummer|Belegnummer|Nr\.|Ausgestellt|Ausstellungsdatum|Rechnungsdatum/);
    expect(text).toContain('Saldo des Zeitraums');
    expect(text).toContain('Kassenübersicht');
  });
});
