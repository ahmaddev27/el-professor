import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { SIMULATED_NOTICE, SIMULATED_SHEET_NAME, addSimulatedNotice, findSimulationMarker } from './marker';
import { buildMonthReport } from './monthWorkbook';
import { buildOperationalReport } from './operationalReport';
import { buildFixtureMonth } from '../../../scripts/lib/reportFixture';
import { FAHRTENBUCH_ORIGINAL_COLUMNS } from '../fahrtenbuchExport';

/**
 * A simulated file must never be imported as a real Fahrtenbuch. The guard is a
 * pure function over the workbook the modal has just read, and these tests are
 * the three signs it looks for, the control that a real file passes, and the
 * wiring that puts it before anything is kept.
 */
const book = (rows: unknown[][], name = 'Sheet1'): XLSX.WorkBook => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return wb;
};
const first = (wb: XLSX.WorkBook) => findSimulationMarker(wb, wb.SheetNames[0]);

describe('findSimulationMarker', () => {
  it('refuses a workbook with a sheet named SIMULIERT, whichever sheet is read', () => {
    const wb = book([['Fahrername'], ['Fahrer 1']]);
    addSimulatedNotice(wb, 'last');
    expect(first(wb)).toBe('sheet');
  });

  it('refuses a copied sheet that kept the label column', () => {
    const wb = book([['Kennzeichnung', 'Fahrername'], ['SIMULIERT', 'Fahrer 1'], ['SIMULIERT', 'Fahrer 2']]);
    expect(first(wb)).toBe('label_column');
  });

  it('refuses a read sheet holding the notice sentence in any cell', () => {
    const wb = book([['Fahrername'], ['Fahrer 1'], [], [SIMULATED_NOTICE]]);
    expect(first(wb)).toBe('notice_text');
  });

  it('refuses the Monatsabschluss\'s other two labels under the same header (round 8), and only there', () => {
    expect(first(book([['Kennzeichnung', 'Fahrt-ID'], ['IMPORTIERT', 'r-1']]))).toBe('label_column');
    expect(first(book([['Kennzeichnung', 'Datum'], ['abgeleitet', '2026-09-08']]))).toBe('label_column');
    // A real Uber export's plate column is `Kennzeichen`; a value that happens to read IMPORTIERT there is no label.
    expect(first(book([['Kennzeichen', 'Fahrername'], ['IMPORTIERT', 'Fahrer 1']]))).toBeNull();
    expect(first(book([['Kennzeichnung', 'Status'], ['', 'IMPORTIERT']]))).toBeNull();
  });

  it('does not take a header alone, or the word in another column, for the label', () => {
    expect(first(book([['Kennzeichnung', 'Fahrername'], ['', 'SIMULIERT']]))).toBeNull();
    expect(first(book([['Kennzeichnung'], ['normal']]))).toBeNull();
  });

  it('control: a real Uber-shaped sheet passes — its 18 headers do not include the label header', () => {
    const headers = [...FAHRTENBUCH_ORIGINAL_COLUMNS];
    expect(headers).toHaveLength(18);
    expect(headers).not.toContain('Kennzeichnung');
    expect(first(book([headers, headers.map(h => `${h} 1`)]))).toBeNull();
  });

  it('the report this module exports is refused as a whole and sheet by sheet', async () => {
    const report = buildMonthReport(await buildFixtureMonth({ year: 2026, month: 10, seed: 7 }));
    const operational = buildOperationalReport(await buildFixtureMonth({ year: 2026, month: 10, seed: 7 }));
    const rows = (name: string) => operational.payload.sheets.find(s => s.name === name)!.rows;
    // The moved sheet A, with its label in column A, is refused as a sheet on its own.
    expect(first(book(rows('A Fahrten') as unknown[][]))).toBe('label_column');
    // The Fahrtenbuch report's one sheet is `Sheet1` (07.12.2026), so sign 1 does not fire. It is refused by the
    // cell scan, which returns the notice the moment it meets it, while the label column is only judged after the
    // whole scan: with both present the answer is 'notice_text', not 'label_column'.
    expect(report.payload.sheets[0].name).toBe('Sheet1');
    expect(first(book(report.payload.sheets[0].rows as unknown[][], report.payload.sheets[0].name))).toBe('notice_text');
    // A copy of it renamed SIMULIERT is still refused, by its sheet name, before any cell is read.
    expect(findSimulationMarker(book(report.payload.sheets[0].rows as unknown[][], SIMULATED_SHEET_NAME), undefined)).toBe('sheet');
  });

  it('each sign inside the data is enough alone: Sheet1 with only the label column, or only the notice', async () => {
    const rows = buildMonthReport(await buildFixtureMonth({ year: 2026, month: 10, seed: 7 })).payload.sheets[0].rows as unknown[][];
    const withoutNotice = rows.slice(0, -2);
    const withoutLabel = rows.map(r => r.slice(0, 18)).filter(r => r.length > 0);
    expect(first(book(withoutNotice))).toBe('label_column');
    // Only the notice left: no column S at all, and the label cells gone from every row.
    expect(first(book(withoutLabel))).toBe('notice_text');
    // Neither: a plain Sheet1 in Uber's columns passes (the control that the two above bite on the sign, not the shape).
    expect(first(book(withoutLabel.slice(0, -1)))).toBeNull();
  });
});

describe('where the guard applies', () => {
  const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');

  it('the real import modal asks before it keeps the bytes or asks for a fingerprint', () => {
    const src = read('../../components/FahrtenbuchImportModal.tsx');
    const guard = src.indexOf('findSimulationMarker(wb, sheetName)');
    expect(guard).toBeGreaterThan(0);
    expect(src.indexOf('setRawXlsxBytes(data)')).toBeGreaterThan(guard);
    expect(src.indexOf('checkFileFingerprint(data)')).toBeGreaterThan(guard);
    // Unconditional: nothing may sit in front of the check (a `false &&` would disable it), and it must stop the read.
    expect(src).toMatch(/\n\s+if \(findSimulationMarker\(wb, sheetName\) !== null\) \{\s*setParseError\(t\('imp\.error\.simulatedFile'\)\);\s*return;\s*\}/);
  });
});
