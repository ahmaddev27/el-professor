import { describe, expect, it } from 'vitest';
import { buildIncomeExportDocument } from './documentModel';
import { exportExcelName, exportPdfName } from './fileName';
import { samplePreview, sampleSegments } from './samplePreview';

const NBSP = ' ';
const CREATED = new Date('2026-02-15T11:00:00Z');
const WEEKS = { start: '2026-01-05', end: '2026-01-25' };

describe('the Umsatzübersicht model', () => {
  const model = buildIncomeExportDocument(samplePreview({ segments: sampleSegments(3) }), WEEKS, CREATED);

  it('carries the six headers verbatim and the title Umsatzübersicht', () => {
    expect(model.title).toBe('Umsatzübersicht');
    expect(model.headers).toEqual([
      'Datum (von ... bis ...)', 'Vom Rechnungsbetrag Bar erhalten', 'Vom Rechnungsbetrag überwiesen',
      'Überwiesene Trinkgelder (Unversteuert)', 'Überweisungssumme',
      'Gesamtbetrag ohne Trinkgeld (Versteuert)',
    ]);
  });

  it('holds no number and no issue date', () => {
    expect(model.rows.every(row => row.cells.length === 6)).toBe(true);
    expect(Object.keys(model).sort()).toEqual([
      'companyName', 'createdAt', 'excelFileName', 'headers', 'letterheadLines', 'notes', 'pdfFileName',
      'periodLine', 'rows', 'title', 'totals', 'totalsCents',
    ]);
  });

  it('writes German money and dates, one row per week', () => {
    expect(model.periodLine).toBe('Zeitraum: 05.01.2026 bis 25.01.2026');
    expect(model.rows).toHaveLength(3);
    expect(model.rows[0].cells).toEqual([
      '05.01.2026 bis 11.01.2026', `226,26${NBSP}€`, `437,93${NBSP}€`, `28,00${NBSP}€`,
      `465,93${NBSP}€`, `664,19${NBSP}€`,
    ]);
    expect(model.totals[0]).toBe(`678,78${NBSP}€`);
  });

  it('keeps a week without any row, as the issued document did', () => {
    const empty = { ...sampleSegments(1)[0], bargeldCents: 0, umsatzCents: 0, trinkgeldCents: 0, aktionenCents: 0, uberRows: 0 };
    const preview = samplePreview({ segments: [sampleSegments(1)[0], { ...empty, start: '2026-01-12', end: '2026-01-18' }] });
    const withGap = buildIncomeExportDocument(preview, { start: '2026-01-05', end: '2026-01-18' }, CREATED);
    expect(withGap.rows).toHaveLength(2);
    expect(withGap.rows[1].cells).toEqual(['12.01.2026 bis 18.01.2026', ...Array(5).fill(`0,00${NBSP}€`)]);
  });

  it('names the file after the company and the printed period', () => {
    expect(model.pdfFileName).toBe('Umsatzuebersicht_Muster_Fahrdienst_GmbH_2026-01-05_2026-01-25.pdf');
    expect(model.excelFileName).toBe('Umsatzuebersicht_Muster_Fahrdienst_GmbH_2026-01-05_2026-01-25.xlsx');
    expect(exportPdfName('A/B: "C"', '2026-01-05', '2026-01-11')).toBe('Umsatzuebersicht_AB_C_2026-01-05_2026-01-11.pdf');
    expect(exportExcelName('A', '2026-01-05', '2026-01-11')).toBe('Umsatzuebersicht_A_2026-01-05_2026-01-11.xlsx');
  });

  it('omits an empty letterhead line, and the missing part is simply not printed', () => {
    expect(model.letterheadLines).toEqual([
      'Musterweg 1', '12345 Musterstadt', 'E-Mail: buero@example.com', 'USt-IdNr.: DE000000000',
    ]);
    const bare = samplePreview({
      letterhead: { name: 'Muster', streetLine: null, cityLine: '12345 Musterstadt', email: null, vatId: null, logoPath: null },
    });
    expect(buildIncomeExportDocument(bare, WEEKS, CREATED).letterheadLines).toEqual(['12345 Musterstadt']);
  });

  it('names the software nowhere', () => {
    expect(JSON.stringify(model)).not.toMatch(/professor/i);
  });

  it('has one note for a stretch several drivers hold', () => {
    const stretch = { start: '2026-01-02', end: '2026-01-06' };
    const doc = buildIncomeExportDocument(samplePreview({ cutRows: [stretch, { ...stretch }] }), { start: '2026-01-05', end: '2026-01-25' }, new Date('2026-02-01T10:00:00Z'));
    expect(doc.notes).toHaveLength(1);
  });

  it('has one note for each booking the period cuts through, and none otherwise', () => {
    expect(model.notes).toEqual([]);
    const cut = buildIncomeExportDocument(samplePreview({
      cutRows: [{ start: '2026-01-02', end: '2026-01-06' }, { start: '2026-01-24', end: '2026-01-27' }],
    }), WEEKS, CREATED);
    expect(cut.notes).toEqual([
      'Nicht enthalten: Buchungen vom 02.01.2026 bis 06.01.2026, sie reichen über den Zeitraum hinaus.',
      'Nicht enthalten: Buchungen vom 24.01.2026 bis 27.01.2026, sie reichen über den Zeitraum hinaus.',
    ]);
  });
});
