import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import type { FahrtenbuchTrip } from '../../hooks/useFahrtenbuch';
import { exportFahrtenbuch, exportFahrtenbuchAudit } from '../fahrtenbuchExport';

const written: { wb: XLSX.WorkBook; name: string }[] = [];

vi.mock('xlsx', async importOriginal => {
  const real = await importOriginal<typeof import('xlsx')>();
  const writeFile = (wb: XLSX.WorkBook, name: string) => { written.push({ wb, name }); };
  return { ...real, default: { ...real, writeFile }, writeFile };
});

function trip(over: Partial<FahrtenbuchTrip> = {}): FahrtenbuchTrip {
  return {
    id: 't1', company_id: 'c', import_id: 'i', trip_date: '2026-09-01', start_time: '08:00', end_time: '08:30',
    duration_minutes: 30, original_driver_id: null, original_driver_name: 'A', assigned_driver_id: null,
    assigned_driver_name: 'A', car_id: null, car_identifier: 'SG-YA15', route_start: 'x', route_end: 'y',
    description: null, price_amount: 10, cash_amount: 0, online_amount: 10, tip_amount: 0, action_amount: 0,
    raw_data_json: { 'Datum der Fahrt': '2026-09-01', Fahrername: 'A' }, plausibility_status: 'pending',
    is_canceled: false, source_status: 'abgeschlossen', assignment_reason: null, assignment_note: null,
    confirmed_by: null, confirmed_at: null, source_row_index: 1, created_at: '2026-09-02T00:00:00Z',
    updated_at: '2026-09-02T00:00:00Z', start_at: null, end_at: null, time_zone: null, time_source: null,
    trip_status: null, needs_review: false, review_reasons: [], currency: 'EUR', currency_source: 'assumed',
    source_row_key: null, source_row_key_basis: null,
    ...over,
  } as unknown as FahrtenbuchTrip;
}

beforeEach(() => { written.length = 0; });

describe('Fahrtenbuch exports do not add simulation markers', () => {
  it('keeps the source file name and sheet name for simulated rides', () => {
    exportFahrtenbuch({ trips: [trip({ is_simulated: true })], month: 9, year: 2026, importFileName: 'Fahrtenbuch.xlsx', sourceSheetName: 'Sheet1' });
    const { wb, name } = written[0];
    expect(name).toBe('Fahrtenbuch.xlsx');
    expect(wb.SheetNames).toEqual(['Sheet1']);
    expect(JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets.Sheet1, { header: 1 }))).not.toMatch(/SIMULIERT|GENERIERT/);
  });

  it('keeps the audit export unprefixed', () => {
    exportFahrtenbuchAudit({ trips: [trip({ is_simulated: true })], month: 9, year: 2026 });
    expect(written[0].name.startsWith('Audit_')).toBe(true);
    expect(written[0].name).not.toContain('SIMULIERT');
  });
});
