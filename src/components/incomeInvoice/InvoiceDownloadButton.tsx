import { useState } from 'react';
import { Download } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import { resolveLogoUrl } from '../../contexts/CompanySettingsContext';
import { triggerDownload } from '../../utils/browserDownload';
import { buildIncomeInvoiceDocument, hasUnprintableLetterhead } from '../../utils/incomeInvoice/documentModel';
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
    <span className="inline-grid justify-items-start gap-1">
      <Button variant="secondary" size="sm" onClick={handleDownload} disabled={busy}>
        <Download aria-hidden />
        {t('inc.invoice.download.pdf')}
      </Button>
      {notes.map(key => (
        <span key={key} role="status" className="text-[12px] text-caution">{t(key)}</span>
      ))}
    </span>
  );
}
