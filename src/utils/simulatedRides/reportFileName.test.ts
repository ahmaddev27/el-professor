import JSZip from 'jszip';
import { describe, expect, it, vi } from 'vitest';
import { buildFixtureMonth } from '../../../scripts/lib/reportFixture';
import { SIMULATED_LABEL_VALUE, SIMULATED_NOTICE } from './marker';
import type { FullMonthResult } from './fullMonth';
import type { MonthVerification } from './monthVerification';
import {
  buildMonthReport, fahrtenbuchReportFileName, reportNameBasis, uberStyleFileName,
} from './monthWorkbook';

/**
 * The simulator's Fahrtenbuch report takes Uber's file name only when the
 * company's Uber organisation uuid is known and the month is VALIDATED_FOR_EXPORT
 * (09.12.2026). Invented data and an invented uuid throughout.
 */

const UUID = '5b0a0000-0000-4000-8000-00000000cc01';
const verdictOf = (verdict: MonthVerification['verdict']): MonthVerification =>
  ({ generated: true, verdict, routing: 'measured', checks: [] });
const VALID = verdictOf('VALIDATED_FOR_EXPORT');
const month = (year: number, m: number): Promise<FullMonthResult> => buildFixtureMonth({ year, month: m, seed: 4711 });

describe('uberStyleFileName', () => {
  it('names November 2026 from its first to its last day', () => {
    expect(uberStyleFileName(2026, 11, UUID)).toBe(`2026-11-01_2026-11-30_Fahrtenbuch_${UUID}.xlsx`);
  });

  it('knows the leap day: February 2028 ends on the 29th', () => {
    expect(uberStyleFileName(2028, 2, UUID)).toBe(`2028-02-01_2028-02-29_Fahrtenbuch_${UUID}.xlsx`);
  });

  it('knows a 31-day month and a February without the leap day', () => {
    expect(uberStyleFileName(2026, 12, UUID)).toBe(`2026-12-01_2026-12-31_Fahrtenbuch_${UUID}.xlsx`);
    expect(uberStyleFileName(2026, 2, UUID)).toBe(`2026-02-01_2026-02-28_Fahrtenbuch_${UUID}.xlsx`);
  });
});

describe('reportNameBasis', () => {
  it('is uber with a lower-case uuid and a validated month', () => {
    expect(reportNameBasis(VALID, { uberOrgUuid: UUID })).toBe('uber');
  });

  it('names the missing id first, whatever the verdict', () => {
    expect(reportNameBasis(VALID, { uberOrgUuid: null })).toBe('org_uuid_missing');
    expect(reportNameBasis(VALID, undefined)).toBe('org_uuid_missing');
    expect(reportNameBasis(verdictOf('NOT_VALIDATED'), { uberOrgUuid: null })).toBe('org_uuid_missing');
  });

  it('is not_validated for a known uuid and any other verdict', () => {
    expect(reportNameBasis(verdictOf('VERIFICATION_INCOMPLETE'), { uberOrgUuid: UUID })).toBe('not_validated');
    expect(reportNameBasis(verdictOf('NOT_VALIDATED'), { uberOrgUuid: UUID })).toBe('not_validated');
  });

  it('treats an upper-case or malformed uuid as missing', () => {
    expect(reportNameBasis(VALID, { uberOrgUuid: UUID.toUpperCase() })).toBe('org_uuid_missing');
    expect(reportNameBasis(VALID, { uberOrgUuid: '5B0a0000-0000-4000-8000-00000000cc01' })).toBe('org_uuid_missing');
    expect(reportNameBasis(VALID, { uberOrgUuid: 'not-a-uuid' })).toBe('org_uuid_missing');
    expect(reportNameBasis(VALID, { uberOrgUuid: `${UUID} ` })).toBe('org_uuid_missing');
  });
});

describe('the report built with a naming', () => {
  it('carries Uber\'s name for a validated November 2026 and still says SIMULIERT inside', async () => {
    const r = await month(2026, 11);
    const built = buildMonthReport(r, VALID, { uberOrgUuid: UUID });
    expect(built.fileName).toBe(`2026-11-01_2026-11-30_Fahrtenbuch_${UUID}.xlsx`);
    const rows = built.payload.sheets[0].rows;
    expect(rows[1][18]).toBe(SIMULATED_LABEL_VALUE);
    expect(rows[rows.length - 1]).toEqual([SIMULATED_NOTICE]);
  });

  it('carries Uber\'s name for February 2028', async () => {
    const r = await month(2028, 2);
    expect(buildMonthReport(r, VALID, { uberOrgUuid: UUID }).fileName)
      .toBe(`2028-02-01_2028-02-29_Fahrtenbuch_${UUID}.xlsx`);
  });

  it('keeps today\'s name byte for byte without a uuid, and the payload unchanged', async () => {
    const r = await month(2026, 11);
    const plain = buildMonthReport(r, VALID);
    expect(plain.fileName).toBe('SIMULIERT_Monatsbericht_2026-11_4711_VALIDATED_FOR_EXPORT.xlsx');
    expect(buildMonthReport(r, VALID, { uberOrgUuid: null }).fileName).toBe(plain.fileName);
    expect(buildMonthReport(r, VALID, { uberOrgUuid: UUID }).payload).toEqual(plain.payload);
  });

  it('keeps the old name for an incomplete verification even with a uuid', async () => {
    const r = await month(2026, 11);
    const v = { ...verdictOf('VERIFICATION_INCOMPLETE'), routing: 'estimate' as const };
    expect(buildMonthReport(r, v, { uberOrgUuid: UUID }).fileName)
      .toBe('SIMULIERT_Monatsbericht_2026-11_4711_VERIFICATION_INCOMPLETE_ESTIMATE_ONLY.xlsx');
  });

  it('keeps the old name for an upper-case and for a malformed uuid', async () => {
    const r = await month(2026, 11);
    const old = fahrtenbuchReportFileName(r, VALID);
    expect(fahrtenbuchReportFileName(r, VALID, { uberOrgUuid: UUID.toUpperCase() })).toBe(old);
    expect(fahrtenbuchReportFileName(r, VALID, { uberOrgUuid: 'x' })).toBe(old);
  });
});

describe('the ZIP carries exactly the direct download\'s name', () => {
  it('names the inner workbook like buildMonthReport with the same naming', async () => {
    vi.resetModules();
    vi.doMock('./monthVerification', async importActual => ({
      ...(await importActual<typeof import('./monthVerification')>()),
      verifyMonth: () => VALID,
    }));
    const { buildFahrtenbuchZip } = await import('./stundennachweisZip');
    const { buildMonthReport: build } = await import('./monthWorkbook');
    const r = await month(2026, 11);
    const naming = { uberOrgUuid: UUID };
    const built = await buildFahrtenbuchZip(r, new Date('2026-12-01T10:00:00Z'), {
      fetchWorkbook: async () => new Blob([new Uint8Array([1, 2, 3])]),
      renderPdf: () => new Blob(['pdf']),
      renderSummaryPdf: () => new Blob(['summary']),
    }, undefined, naming);
    const names = Object.keys((await JSZip.loadAsync(await built.blob.arrayBuffer())).files).filter(n => n.endsWith('.xlsx'));
    expect(names).toEqual([`2026-11-01_2026-11-30_Fahrtenbuch_${UUID}.xlsx`]);
    expect(names).toEqual([build(r, undefined, naming).fileName]);
    // The zip's own name is untouched.
    expect(built.fileName).toBe('SIMULIERT_Fahrtenbuch_und_Stundennachweise_2026-11_4711.zip');
    vi.doUnmock('./monthVerification');
    // 60 s: it generates a whole month, and with zero address repeat (14.12.2026) the draw is dearer than the old 5 s allowed.
  }, 60_000);
});
