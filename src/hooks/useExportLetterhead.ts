/**
 * What a company's export carries around the table: its own letterhead, and the
 * words of the house style in the UI language.
 */
import { useCallback, useMemo } from 'react';
import { resolveLogoUrl, useOptionalCompanySettings } from '../contexts/CompanySettingsContext';
import { useExportScope } from '../contexts/ExportScopeContext';
import { useTranslation } from '../contexts/LanguageContext';
import { STYLED_LIMITS, type LetterheadLine } from '../lib/workbookContract';
import type { CompanySettings } from '../types/settings';
import type { ExportLetterhead, ExportOptions } from '../utils/excelExport';

/** `company_settings.company_name`'s column default: another customer's name. */
export const COLUMN_DEFAULT_NAME = 'Y&A Mobility';

const joined = (parts: readonly (string | undefined | null)[], by: string): string =>
  parts.map(part => part?.trim()).filter(Boolean).join(by);

/**
 * The column default counts only for the company that really carries that name:
 * a row created by saving a logo or an address holds it for anybody.
 */
function letterheadName(settings: CompanySettings | null, companyName: string): string {
  const legal = settings?.legal_company_name?.trim();
  if (legal) return legal;
  const stored = settings?.company_name?.trim();
  const own = companyName.trim();
  if (stored && (stored !== COLUMN_DEFAULT_NAME || stored === own)) return stored;
  return own;
}

function detailLines(settings: CompanySettings, vatId: (id: string) => string): string[] {
  const vat = settings.vat_id?.trim();
  return [
    joined([settings.street, settings.house_number], ' '),
    joined([settings.postal_code, settings.city], ' '),
    joined([settings.phone, settings.email, settings.website], ' · '),
    vat ? vatId(vat) : '',
  ].filter(Boolean);
}

/** Name, address, contact and USt-IdNr. Never the Steuernummer. No name, none. */
export function letterheadLines(
  settings: CompanySettings | null,
  companyName: string,
  vatId: (id: string) => string,
): LetterheadLine[] | null {
  const name = letterheadName(settings, companyName);
  if (!name) return null;
  const rest = settings ? detailLines(settings, vatId) : [];
  return [name, ...rest].map((text, i) => ({
    text: text.slice(0, STYLED_LIMITS.maxLetterheadLineLength),
    role: i === 0 ? 'name' : 'line',
  }));
}

export function useExportLetterhead(): ExportLetterhead | undefined {
  const company = useOptionalCompanySettings();
  const scope = useExportScope();
  const { t } = useTranslation();
  // A load in flight or failed may still hold the previous company's settings.
  const loaded = company && !company.loading && !company.error ? company : null;
  const settings = loaded?.settings ?? null;
  const companyName = loaded?.companyName ?? '';
  return useMemo(() => {
    if (scope === 'platform') return undefined;
    const lines = letterheadLines(settings, companyName, id => t('ui.export.letterhead.vatId', { id }));
    if (!lines) return undefined;
    return { lines, logoUrl: resolveLogoUrl(settings?.logo_url) ?? undefined };
  }, [scope, settings, companyName, t]);
}

/** Adds the letterhead and the translated words; a screen's own labels win. */
export function useExportDressing(): (options: ExportOptions) => ExportOptions {
  const letterhead = useExportLetterhead();
  const { t } = useTranslation();
  return useCallback(
    (options: ExportOptions): ExportOptions => ({
      ...options,
      ...(letterhead ? { letterhead } : {}),
      labels: {
        emptyState: t('ui.export.chrome.empty'),
        activeFilters: t('ui.export.chrome.filters'),
        totalsRow: t('ui.export.chrome.totals'),
        createdOn: t('ui.export.meta.createdOn', { date: '{date}' }),
        pageLabel: t('ui.export.pageLabel', { page: '{page}', pages: '{pages}' }),
        ...options.labels,
      },
    }),
    [letterhead, t],
  );
}
