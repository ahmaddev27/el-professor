import { useMemo, useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import { resolveLogoUrl, useOptionalCompanySettings } from '../../contexts/CompanySettingsContext';
import { letterheadLines } from '../../hooks/useExportLetterhead';
import { supabase } from '../../lib/supabase';
import { triggerDownload } from '../../utils/browserDownload';
import { loadExportLogo } from '../../utils/exportLogo';
import { deliverStyledWorkbook } from '../../utils/serviceWorkbookDownload';
import { loadCashLedger } from '../../utils/cashBookExport/loadCashLedger';
import { buildCashBookDocument, type CashBookDocument } from '../../utils/cashBookExport/documentModel';
import { CASH_BOOK_LABELS } from '../../utils/cashBookExport/documentText';
import { cashBookFileName, cashBookPdfModel, cashBookWorkbook } from '../../utils/cashBookExport/exportModels';
import { vatLine } from '../../utils/periodExport/text';
import { excelFileName } from '../../utils/periodExport/fileName';
import { loadLogo } from '../../utils/periodExport/logoImage';
import { latestPreset, rangeProblem, type PeriodKind, type RangeProblem } from '../../utils/periodExport/periods';
import type { DateRange } from '../../utils/periodExport/types';
import type { TranslationKey } from '../../i18n';
import { Alert } from '../ui';
import ExportButtons from '../periodExport/ExportButtons';
import PeriodExportDialog from '../periodExport/PeriodExportDialog';
import PeriodPicker from '../periodExport/PeriodPicker';

interface Period {
  kind: PeriodKind;
  range: DateRange;
}

const PROBLEM_KEYS: Partial<Record<RangeProblem, TranslationKey>> = {
  incomplete: 'inc.invoice.block.incomplete',
  order: 'inc.invoice.block.order',
  too_long: 'inc.invoice.block.rangeTooLong',
};

/** Today in the product's own zone, `YYYY-MM-DD`: the Kassenbuch has no correction window, so today is allowed. */
const berlinToday = (): string => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Berlin' });

interface Props {
  companyId: string;
  onClose: () => void;
}

/**
 * The Kassenbuch for a period, for the tax adviser. A Dialog, not ConfirmDialog: it stays open while it reads and
 * shows why a read failed. One failed read means no document.
 */
export default function CashBookExportDialog({ companyId, onClose }: Props) {
  const { t } = useTranslation();
  const company = useOptionalCompanySettings();
  const latest = useMemo(berlinToday, []);
  const [period, setPeriod] = useState<Period>(() => ({ kind: 'week', range: latestPreset('week', latest) }));
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const problem = rangeProblem(period.range, latest);
  const problemKey = problem ? PROBLEM_KEYS[problem] : undefined;

  const settings = company && !company.loading && !company.error ? company.settings : null;
  const companyName = company?.companyName ?? '';
  const logoUrl = resolveLogoUrl(settings?.logo_url);

  /** Reads the period and builds the document; null (and the page's error sentence) when a read failed. */
  async function build(): Promise<CashBookDocument | null> {
    setFailed(false);
    try {
      const head = letterheadLines(settings, companyName, vatLine) ?? [{ text: companyName, role: 'name' as const }];
      const entries = await loadCashLedger({
        client: supabase, companyId, from: period.range.start, to: period.range.end, ledgerInScope: true,
        labels: CASH_BOOK_LABELS, loadLabels: { income: 'Bargeld', belege: 'Belege', movements: 'Kassenbewegungen' },
      });
      return buildCashBookDocument({
        entries, from: period.range.start, to: period.range.end,
        companyName: head[0].text, letterheadLines: head.slice(1).map(line => line.text),
      });
    } catch (error) {
      console.error('Could not read the Kassenbuch:', error);
      setFailed(true);
      return null;
    }
  }

  async function makePdf(): Promise<TranslationKey[]> {
    const doc = await build();
    if (!doc) return [];
    const logo = logoUrl ? await loadLogo(logoUrl) : null;
    const { renderTablePdf } = await import('../../utils/periodExport/pdfFrame');
    triggerDownload(renderTablePdf(cashBookPdfModel(doc, new Date()), logo), cashBookFileName(doc));
    return logoUrl && !logo ? ['inc.invoice.warn.logoMissing'] : [];
  }

  async function makeExcel(warn: (notes: TranslationKey[]) => void): Promise<void> {
    await build().then(doc => {
      if (!doc) return;
      return deliverStyledWorkbook(async () => {
        const png = logoUrl ? await loadExportLogo(logoUrl) : null;
        warn(logoUrl && !png ? ['inc.invoice.warn.logoMissingExcel'] : []);
        return cashBookWorkbook(doc, png);
      }, excelFileName(cashBookFileName(doc)));
    });
  }

  return (
    <PeriodExportDialog
      title={t('cashBook.export.title')}
      description={t('cashBook.export.description')}
      busy={busy}
      onClose={onClose}
    >
      <PeriodPicker period={period} latest={latest} disabled={false} onChange={setPeriod} />
      {problemKey ? <Alert tone="critical">{t(problemKey)}</Alert> : null}
      {failed ? <Alert tone="critical">{t('bargeld.loadFailed')}</Alert> : null}
      <ExportButtons disabled={!!problem} makePdf={makePdf} makeExcel={makeExcel} onBusyChange={setBusy} />
    </PeriodExportDialog>
  );
}
