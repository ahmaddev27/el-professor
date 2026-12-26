import { useRef, useState } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { useTranslation } from '../../contexts/LanguageContext';
import type { TranslationKey } from '../../i18n';
import { Button } from '../ui';

interface ExportButtonsProps {
  /** Both buttons are off: nothing to export, or a range that cannot be. */
  disabled: boolean;
  /** Draws and downloads the PDF; answers the hints to show (a logo that did not load). */
  makePdf: () => Promise<TranslationKey[]>;
  /**
   * Hands the workbook to the export service. It owns its failure toast; `warn`
   * receives the hints known only while it builds (a logo left out).
   */
  makeExcel: (warn: (notes: TranslationKey[]) => void) => void | Promise<void>;
  /** Told whenever a file is being made, so the dialog around the buttons can stay open. */
  onBusyChange?: (busy: boolean) => void;
}

/** The two download buttons of a period export. The Excel has no fallback writer. */
export default function ExportButtons({ disabled, makePdf, makeExcel, onBusyChange }: ExportButtonsProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<TranslationKey[]>([]);
  // A ref as well as state: two clicks in one tick both see the state of that tick.
  const running = useRef(false);

  /** One file at a time, whichever button asked: a second click while one is made does nothing. */
  const run = async (work: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setNotes([]);
    try {
      await work();
    } finally {
      running.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  const handlePdf = () => run(async () => {
    try {
      setNotes(await makePdf());
    } catch (error) {
      console.error('Could not draw the PDF:', error);
      setNotes(['inc.invoice.download.failed']);
    }
  });

  const handleExcel = () => run(async () => { await makeExcel(setNotes); });

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" onClick={() => void handlePdf()} disabled={disabled || busy}>
        <Download aria-hidden />
        {t('inc.invoice.download.pdf')}
      </Button>
      <Button variant="secondary" size="sm" onClick={() => void handleExcel()} disabled={disabled || busy}>
        <FileSpreadsheet aria-hidden />
        {t('inc.invoice.download.excel')}
      </Button>
      {notes.map(key => (
        <span key={key} role="status" className="text-[12px] text-caution">{t(key)}</span>
      ))}
    </span>
  );
}
