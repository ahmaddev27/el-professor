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

const joined = (parts: readonly (string | undefined | null)[], by: string): string =>
  parts.map(part => part?.trim()).filter(Boolean).join(by);

/** Name, address, contact and USt-IdNr. Never the Steuernummer. No name, none. */
export function letterheadLines(settings: CompanySettings, vatId: (id: string) => string): LetterheadLine[] | null {
  const name = joined([settings.legal_company_name || settings.company_name], '');
  if (!name) return null;
  const vat = settings.vat_id?.trim();
  const rest = [
    joined([settings.street, settings.house_number], ' '),
    joined([settings.postal_code, settings.city], ' '),
    joined([settings.phone, settings.email, settings.website], ' · '),
    vat ? vatId(vat) : '',
  ].filter(Boolean);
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
  const settings = company && !company.loading && !company.error ? company.settings : null;
  return useMemo(() => {
    if (scope === 'platform' || !settings) return undefined;
    const lines = letterheadLines(settings, id => t('ui.export.letterhead.vatId', { id }));
    if (!lines) return undefined;
    return { lines, logoUrl: resolveLogoUrl(settings.logo_url) ?? undefined };
  }, [scope, settings, t]);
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
