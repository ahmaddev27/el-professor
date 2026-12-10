import { describe, expect, it } from 'vitest';
import { buildFixtureMonth } from '../../../scripts/lib/reportFixture';
import { buildMonthReport } from './monthWorkbook';

describe('generated Fahrtenbuch files use the ordinary workbook shape', () => {
  it('contains only the normal report sheet and no marker text', async () => {
    const report = buildMonthReport(await buildFixtureMonth({ year: 2026, month: 10, seed: 7 }));
    expect(report.payload.sheets.map(sheet => sheet.name)).toEqual(['Sheet1']);
    expect(report.fileName).not.toContain('SIMULIERT');
    expect(JSON.stringify(report.payload.sheets[0].rows)).not.toMatch(/SIMULIERT|GENERIERT/);
  });
});
