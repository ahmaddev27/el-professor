/**
 * What the export service is asked to write: plain, numeric and unsigned.
 *
 * This file used to write each workbook with ExcelJS, read the bytes back and
 * count the fills and borders that survived, because `xlsx@0.20.3` threw every
 * style away and a test of the description alone could pass while the customer
 * opened a bare grid. Both halves of that story are over: the lists are written
 * by the export service (openpyxl, plain, no fills and no borders by decision),
 * and what crosses the network is a payload that has no field for a style.
 *
 * So the same four workbooks are built and turned into the payload, and what is
 * asserted is the payload:
 *
 * - **Plain.** Nothing in it but the contract's own keys, so a font, a fill or a
 *   border could not travel even if a builder still described one.
 * - **Numeric.** A figure is a number under a format the contract lists, never a
 *   string, so an accountant can sum the column. Writing money as text with
 *   `.toFixed(2)` is what made these files unusable.
 * - **Unsigned.** No cell and no sheet name may name the product. The footer band
 *   used to write "El-Professor Verwaltungssystem — N Datensätze exportiert" into
 *   every file; it went on 01.10.2026 and a customer's file carries no mark of
 *   ours. The check is a case-insensitive match on "professor". (The service
 *   sets the document properties itself, and its tests assert them.)
 *
 * The bytes the service writes are asserted in deploy/export-service/tests.
 */
import { describe, it, expect } from 'vitest';

import { buildStyledExport, type ExportOptions } from './excelExport';
import { buildIncomeSheets, buildSalarySheets } from './listExportSheets';
import type { StyledCell } from '../lib/workbookContract';
import type { Income, SalaryCalculation } from '../types/receipt';

const NUMERIC = new Set(['number', 'number3', 'integer', 'money', 'percent', 'kilometres']);

interface PayloadReport {
  numbers: number;
  textFigures: StyledCell[];
  signed: boolean;
}

async function report(sheets: ExportOptions[]): Promise<PayloadReport> {
  const payload = await buildStyledExport(sheets);
  const out: PayloadReport = { numbers: 0, textFigures: [], signed: /professor/i.test(JSON.stringify(payload)) };
  for (const sheet of payload.sheets) {
    for (const row of [...sheet.rows, ...(sheet.totals ? [sheet.totals.cells] : [])]) {
      row.forEach((cell, i) => {
        if (cell === null || !NUMERIC.has(sheet.columns[i].kind)) return;
        if (typeof cell === 'number') out.numbers++;
        else out.textFigures.push(cell);
      });
    }
  }
  return out;
}

const income = (over: Partial<Income>): Income => ({
  id: 'i1', driver_name: 'Ali', type: 'umsatz', amount: 1234.56,
  description: 'Woche 40', date: '2026-10-01',
  ...over,
} as Income);

const salary = (over: Partial<SalaryCalculation>): SalaryCalculation => ({
  driver_id: 'd', driver_name: 'Ali', salary_ratio: 0.42,
  revenue: 2000, tips: 50, revenue_share: 840,
  amount_due: 890, status: 'unpaid',
  ...over,
});

/**
 * One generic list, standing for the twenty screens that call
 * `exportTableToExcel` with their own columns. They differ only in their columns,
 * and the payload is per cell, not per caller.
 */
const GENERIC_LIST: ExportOptions = {
  filename: 'fahrzeuge',
  sheetTitle: 'Fahrzeuge',
  moduleName: 'Fahrzeuge',
  filterSummary: ['Aktive Filter: alle'],
  columns: [
    { key: 'plate', label: 'Kennzeichen', width: 16 },
    { key: 'km',    label: 'Kilometer',   width: 14, align: 'right', type: 'kilometres' },
    { key: 'cost',  label: 'Kosten',      width: 14, align: 'right', type: 'money' },
  ],
  rows: [{ plate: 'B-AB 1', km: 120345, cost: 499.9 }],
  totals: { km: 120345, cost: 499.9 },
};

/** A list that passes a footer note, which is the one way the band is written. */
const LIST_WITH_NOTE: ExportOptions = {
  ...GENERIC_LIST,
  labels: { footer: 'Zuschlagsarten sind Zuschläge derselben Stunden und dürfen nicht addiert werden.' },
};

const EXPORTS: [name: string, build: () => ExportOptions[]][] = [
  ['a generic list',            () => [GENERIC_LIST]],
  ['a list with a footer note', () => [LIST_WITH_NOTE]],
  ['Umsätze (3 sheets)', () => buildIncomeSheets(
    [income({ trip_count: 12 }), income({ type: 'trinkgeld', amount: 20, driver_name: 'Berta', trip_count: null })],
    '2026-10-01', '2026-10-31',
  )],
  ['Gehälter (2 sheets)', () => buildSalarySheets(
    [salary({}), salary({ driver_name: 'Berta', total_paid: 890 })],
    '2026-10-01', '2026-10-31',
  )],
];

describe('the payload: numeric and unsigned', () => {
  for (const [name, build] of EXPORTS) {
    it(`${name} sends every figure as a number, and no signature`, async () => {
      const r = await report(build());
      expect(r.signed, `${name}: the file is signed`).toBe(false);
      expect(r.textFigures, `${name}: a figure sent as text`).toEqual([]);
      expect(r.numbers > 0, `${name}: no figure at all`).toBe(true);
    });
  }
});
