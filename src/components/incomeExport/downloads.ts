/** The two downloads of the income export. Neither calls anything but what it was handed. */
import { resolveLogoUrl } from '../../contexts/CompanySettingsContext';
import { triggerDownload } from '../../utils/browserDownload';
import { loadExportLogo } from '../../utils/exportLogo';
import { deliverStyledWorkbook } from '../../utils/serviceWorkbookDownload';
import { buildIncomeExportDocument } from '../../utils/incomeExport/documentModel';
import { incomeExportWorkbook } from '../../utils/incomeExport/excel';
import { loadLogo } from '../../utils/periodExport/logoImage';
import type { DateRange, InvoicePreview } from '../../utils/incomeExport/types';
import type { TranslationKey } from '../../i18n';

/** Draws the PDF; a logo that fails to load is left out and said so. */
export async function downloadPdf(
  preview: InvoicePreview, printed: DateRange, createdAt: Date,
): Promise<TranslationKey[]> {
  const logoUrl = resolveLogoUrl(preview.letterhead.logoPath);
  const logo = logoUrl ? await loadLogo(logoUrl) : null;
  const model = buildIncomeExportDocument(preview, printed, createdAt);
  const { renderIncomeExportPdf } = await import('../../utils/incomeExport/pdf');
  triggerDownload(renderIncomeExportPdf(model, logo), model.pdfFileName);
  return logoUrl && !logo ? ['inc.invoice.warn.logoMissing'] : [];
}

/** The service is the only writer: a failure is the export toast and no file. */
export function downloadExcel(
  preview: InvoicePreview, printed: DateRange, createdAt: Date, warn: (notes: TranslationKey[]) => void,
): Promise<void> {
  const model = buildIncomeExportDocument(preview, printed, createdAt);
  return deliverStyledWorkbook(async () => {
    const logoUrl = resolveLogoUrl(preview.letterhead.logoPath);
    const png = logoUrl ? await loadExportLogo(logoUrl) : null;
    warn(logoUrl && !png ? ['inc.invoice.warn.logoMissingExcel'] : []);
    return incomeExportWorkbook(model, png);
  }, model.excelFileName);
}
