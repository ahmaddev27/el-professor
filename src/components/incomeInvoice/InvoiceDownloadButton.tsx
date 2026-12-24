import { useState } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import { resolveLogoUrl } from '../../contexts/CompanySettingsContext';
import { triggerDownload } from '../../utils/browserDownload';
import { loadExportLogo } from '../../utils/exportLogo';
import { deliverStyledWorkbook } from '../../utils/serviceWorkbookDownload';
import { buildIncomeInvoiceDocument, hasUnprintableLetterhead } from '../../utils/incomeInvoice/documentModel';
import { incomeInvoiceWorkbook } from '../../utils/incomeInvoice/excelPayload';
import { excelFileName } from '../../utils/incomeInvoice/fileName';
import { loadLogo } from '../../utils/incomeInvoice/logoImage';
import type { IssuedInvoice } from '../../utils/incomeInvoice/types';
import type { TranslationKey } from '../../i18n';
import { Button } from '../ui';

/** Draws the PDF from the stored document alone; a logo that fails to load is left out. */
async function downloadPdf(invoice: IssuedInvoice): Promise<TranslationKey[]> {
  const logoUrl = resolveLogoUrl(invoice.letterhead.logoPath);
  const logo = logoUrl ? await loadLogo(logoUrl) : null;
  const model = buildIncomeInvoiceDocument(invoice);
  const { renderIncomeInvoicePdf } = await import('../../utils/incomeInvoice/incomeInvoicePdf');
  triggerDownload(renderIncomeInvoicePdf(model, logo), model.fileName);
  const warnings: (TranslationKey | false)[] = [
    !!logoUrl && !logo && 'inc.invoice.warn.logoMissing',
    hasUnprintableLetterhead(invoice.letterhead) && 'inc.invoice.warn.letterheadGlyphs',
  ];
  return warnings.filter((key): key is TranslationKey => !!key);
}

/**
 * The same document as an Excel file, written by the export service. There is
 * no other writer: a failure is the export toast and no file.
 */
function downloadExcel(invoice: IssuedInvoice, warn: (notes: TranslationKey[]) => void): void {
  const model = buildIncomeInvoiceDocument(invoice);
  deliverStyledWorkbook(async () => {
    const logoUrl = resolveLogoUrl(invoice.letterhead.logoPath);
    const png = logoUrl ? await loadExportLogo(logoUrl) : null;
    warn(logoUrl && !png ? ['inc.invoice.warn.logoMissingExcel'] : []);
    return incomeInvoiceWorkbook(model, png);
  }, excelFileName(model.fileName));
}

export default function InvoiceDownloadButton({ invoice }: { invoice: IssuedInvoice }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<TranslationKey[]>([]);

  const handleDownload = async () => {
    setBusy(true);
    setNotes([]);
    try {
      setNotes(await downloadPdf(invoice));
    } catch (error) {
      console.error('Could not draw the invoice PDF:', error);
      setNotes(['inc.invoice.download.failed']);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" onClick={handleDownload} disabled={busy}>
        <Download aria-hidden />
        {t('inc.invoice.download.pdf')}
      </Button>
      <Button variant="secondary" size="sm" onClick={() => downloadExcel(invoice, setNotes)}>
        <FileSpreadsheet aria-hidden />
        {t('inc.invoice.download.excel')}
      </Button>
      {notes.map(key => (
        <span key={key} role="status" className="text-[12px] text-caution">{t(key)}</span>
      ))}
    </span>
  );
}
