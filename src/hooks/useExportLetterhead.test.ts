import { describe, expect, it, vi } from 'vitest';
import type { CompanySettings } from '../types/settings';
import { COLUMN_DEFAULT_NAME, letterheadLines } from './useExportLetterhead';

vi.mock('../lib/supabase', () => ({ supabase: {} }));

const settings = (over: Partial<CompanySettings>): CompanySettings => over as CompanySettings;
const name = (row: CompanySettings | null, company: string) =>
  letterheadLines(row, company, id => id)?.[0]?.text ?? null;

describe('the letterhead name', () => {
  it('prefers the legal name', () => {
    expect(name(settings({ legal_company_name: 'Muster GmbH', company_name: COLUMN_DEFAULT_NAME }), 'Muster')).toBe('Muster GmbH');
  });

  it('takes a name the company stored itself', () => {
    expect(name(settings({ company_name: 'Muster Fahrdienst' }), 'Muster')).toBe('Muster Fahrdienst');
  });

  it('never prints the column default for another company', () => {
    expect(name(settings({ company_name: COLUMN_DEFAULT_NAME }), 'Muster Fahrdienst')).toBe('Muster Fahrdienst');
  });

  it('keeps the default for the company that carries that name', () => {
    expect(name(settings({ company_name: COLUMN_DEFAULT_NAME }), COLUMN_DEFAULT_NAME)).toBe(COLUMN_DEFAULT_NAME);
  });

  it('gives no letterhead to the default with an unknown company', () => {
    expect(name(settings({ company_name: COLUMN_DEFAULT_NAME }), '')).toBeNull();
  });

  it('uses the company name where there is no settings row', () => {
    expect(name(null, 'Muster Fahrdienst')).toBe('Muster Fahrdienst');
  });

  it('gives no letterhead for blank names', () => {
    expect(letterheadLines(settings({ legal_company_name: '  ', company_name: ' ' }), '  ', id => id)).toBeNull();
  });
});
