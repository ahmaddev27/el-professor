import { useTranslation } from '../../contexts/LanguageContext';
import { INVOICE_ERROR_KEYS } from '../../lib/incomeInvoiceClient';
import type { RangeProblem } from '../../utils/periodExport/periods';
import type { TranslationKey } from '../../i18n';
import {
  Alert, Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Skeleton,
} from '../ui';
import InvoiceDownloadButton from './InvoiceDownloadButton';
import PeriodPicker from '../periodExport/PeriodPicker';
import SplitField from '../incomeExport/SplitField';
import PreviewNotes from './PreviewNotes';
import PreviewTable from './PreviewTable';
import { useInvoiceDraft, type Issued } from './useInvoiceDraft';

const PROBLEM_KEYS: Partial<Record<RangeProblem, TranslationKey>> = {
  incomplete: 'inc.invoice.block.incomplete',
  order: 'inc.invoice.block.order',
  too_long: 'inc.invoice.block.rangeTooLong',
};

interface IncomeInvoiceDialogProps {
  companyId: string;
  isAdmin: boolean;
  onClose: () => void;
  onIssued: () => void;
}

/** A Dialog, not ConfirmDialog: it stays open while it issues and shows why it was refused. */
export default function IncomeInvoiceDialog({ companyId, isAdmin, onClose, onIssued }: IncomeInvoiceDialogProps) {
  const { t } = useTranslation();
  const draft = useInvoiceDraft(companyId, onIssued);
  const { state, period, problem, busy, issued, refusal } = draft;
  const problemKey = problem ? PROBLEM_KEYS[problem] : undefined;

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-4xl" onInteractOutside={event => { if (busy) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t('inc.invoice.dialog.title')}</DialogTitle>
          <DialogDescription>{t('inc.invoice.dialog.description')}</DialogDescription>
        </DialogHeader>
        {issued ? <IssuedPanel issued={issued} /> : (
          <div className="grid grid-cols-1 gap-3">
            <PeriodPicker
              period={period} latest={draft.latest} disabled={busy} onChange={draft.change}
              extra={<SplitField value={period.split} disabled={busy} onChange={split => draft.change({ ...period, split })} />}
            />
            {problemKey ? <Alert tone="critical">{t(problemKey)}</Alert> : null}
            {state.step === 'loading' ? <Skeleton className="h-24 w-full" /> : null}
            {state.step === 'failed' ? (
              <Alert tone="critical" action={<Button variant="secondary" size="sm" onClick={() => void draft.reload()}>{t('belege.reload')}</Button>}>
                {t(INVOICE_ERROR_KEYS[state.reason])}
              </Alert>
            ) : null}
            {refusal ? <Alert tone="critical">{t(INVOICE_ERROR_KEYS[refusal])}</Alert> : null}
            {state.step === 'ready' ? (
              <>
                <PreviewTable segments={state.preview.segments} />
                <PreviewNotes
                  preview={state.preview} range={period.range} companyId={companyId}
                  isAdmin={isAdmin} onSeriesSaved={() => void draft.reload()}
                />
              </>
            ) : null}
          </div>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.close')}</Button>
          {issued ? null : (
            <Button onClick={() => void draft.issue()} disabled={!draft.canIssue}>
              {t(busy ? 'inc.invoice.issuing' : 'inc.invoice.issue')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function IssuedPanel({ issued }: { issued: Issued }) {
  const { t } = useTranslation();
  const vars = { first: Math.min(...issued.numbers), last: Math.max(...issued.numbers) };
  return (
    <Alert tone="positive" title={t('inc.invoice.issued', vars)}>
      {issued.invoice
        ? <InvoiceDownloadButton invoice={issued.invoice} />
        : <p>{t('inc.invoice.issuedReload')}</p>}
    </Alert>
  );
}
