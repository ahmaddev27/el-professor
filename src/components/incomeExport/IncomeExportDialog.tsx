import { useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import { EXPORT_ERROR_KEYS } from '../../lib/incomeInvoiceClient';
import type { ExportRangeProblem } from '../../utils/incomeExport/period';
import { rangeText } from './rangeText';
import type { TranslationKey } from '../../i18n';
import { Alert, Button, Skeleton, ltrFigureText } from '../ui';
import ExportButtons from '../periodExport/ExportButtons';
import PeriodExportDialog from '../periodExport/PeriodExportDialog';
import PeriodPicker from '../periodExport/PeriodPicker';
import PreviewNotes from './PreviewNotes';
import PreviewTable from './PreviewTable';
import SplitField from './SplitField';
import { useExportDraft } from './useExportDraft';
import { downloadExcel, downloadPdf } from './downloads';

const PROBLEM_KEYS: Record<ExportRangeProblem, TranslationKey> = {
  incomplete: 'inc.invoice.block.incomplete',
  order: 'inc.invoice.block.order',
  too_long: 'inc.invoice.block.rangeTooLong',
  future: 'inc.export.block.future',
};

interface IncomeExportDialogProps {
  isAdmin: boolean;
  onClose: () => void;
}

/** Nothing here is issued or numbered: a preview, a PDF and an Excel of what the database sums. */
export default function IncomeExportDialog({ isAdmin, onClose }: IncomeExportDialogProps) {
  const { t } = useTranslation();
  const draft = useExportDraft();
  const { state, period, problem } = draft;
  const [fileBusy, setFileBusy] = useState(false);
  // Only a file being made locks the picker: a preview is read at every change, and the draft's request id drops an old answer.
  const busy = fileBusy;

  return (
    <PeriodExportDialog
      title={t('inc.export.dialog.title')}
      description={t('inc.export.dialog.description')}
      onClose={onClose}
      actions={state.step === 'ready' ? (
        <ExportButtons
          disabled={!draft.canDownload}
          makePdf={() => downloadPdf(state.preview, state.printed, draft.createdAt)}
          makeExcel={warn => downloadExcel(state.preview, state.printed, draft.createdAt, warn)}
          onBusyChange={setFileBusy}
        />
      ) : null}
    >
      <PeriodPicker
        period={period} latest={draft.latest} stepLimit={draft.stepLimit} disabled={busy} onChange={draft.change}
        extra={<SplitField value={period.split} disabled={busy} onChange={split => draft.change({ ...period, split })} />}
      />
      {draft.cut && !problem ? <Alert tone="neutral">{t('inc.export.hint.running', { range: ltrFigureText(rangeText(draft.printed)) })}</Alert> : null}
      {problem ? <Alert tone="critical">{t(PROBLEM_KEYS[problem])}</Alert> : null}
      {state.step === 'loading' ? <Skeleton className="h-24 w-full" /> : null}
      {state.step === 'failed' ? (
        <Alert tone="critical" action={<Button variant="secondary" size="sm" onClick={() => void draft.reload()}>{t('belege.reload')}</Button>}>
          {t(EXPORT_ERROR_KEYS[state.reason])}
        </Alert>
      ) : null}
      {state.step === 'ready' ? (
        <>
          <PreviewTable segments={state.preview.segments} />
          <PreviewNotes preview={state.preview} printed={state.printed} isAdmin={isAdmin} />
        </>
      ) : null}
    </PeriodExportDialog>
  );
}
