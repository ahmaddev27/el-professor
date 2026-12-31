import { useCallback, useEffect, useState } from 'react';
import { Mail } from 'lucide-react';
import { isSingleMailAddress, requestableMonths } from '../../../supabase/functions/_shared/monthly-documents-core';
import { useTranslation } from '../../contexts/LanguageContext';
import { EXPORT_ERROR_KEYS } from '../../lib/incomeInvoiceClient';
import { monthlyDocumentsHintKey, monthlyDocumentsReasonKey } from '../../lib/monthlyDocuments';
import { loadMonthlyDocumentRequests, type MonthlyDocumentRequestRow } from '../../lib/monthlyDocumentsClient';
import { previewBlocks } from '../../utils/incomeExport/previewState';
import { MONTH_NAME_KEYS } from '../../utils/shiftRecommendationScreens';
import {
  Alert, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  Field, Input, NativeSelect, Skeleton, ltrFigureText,
} from '../ui';
import PreviewNotes from '../incomeExport/PreviewNotes';
import RequestHistory from './RequestHistory';
import { useMonthlyIncome, type MonthlyIncomeState } from './useMonthlyIncome';
import { useMonthlySend, type SendOutcome } from './useMonthlySend';

interface MonthlyDocumentsDialogProps {
  companyId: string;
  /** Without the salary payouts the Kassenübersicht would be wrong, so nothing is sent. */
  ledgerInScope: boolean;
  /** Only an administrator may open the settings the letterhead comes from. */
  isAdmin: boolean;
  onClose: () => void;
}

/** The last requests; `version` reads them again after a send. */
function useRequestHistory(companyId: string) {
  const [rows, setRows] = useState<MonthlyDocumentRequestRow[] | null>();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    void loadMonthlyDocumentRequests(companyId).then(next => { if (current) setRows(next); });
    return () => { current = false; };
  }, [companyId, version]);
  return { rows, reload: useCallback(() => setVersion(value => value + 1), []) };
}

interface IncomeNotesProps {
  state: MonthlyIncomeState;
  isAdmin: boolean;
  onReload: () => void;
}

/** The export's own warnings: these files reach the accountant without anyone opening them first. */
function IncomeNotes({ state, isAdmin, onReload }: IncomeNotesProps) {
  const { t } = useTranslation();
  if (state.step === 'loading') return <Skeleton className="h-10 w-full" />;
  if (state.step === 'failed') {
    return (
      <Alert tone="critical" action={<Button variant="secondary" size="sm" onClick={onReload}>{t('belege.reload')}</Button>}>
        {t(EXPORT_ERROR_KEYS[state.reason])}
      </Alert>
    );
  }
  return <PreviewNotes preview={state.preview} printed={state.range} isAdmin={isAdmin} />;
}

function Outcome({ outcome }: { outcome: SendOutcome | null }) {
  const { t } = useTranslation();
  if (!outcome) return null;
  if (!outcome.ok) {
    const hint = monthlyDocumentsHintKey(outcome.reason);
    return (
      <Alert tone="critical">
        {t(monthlyDocumentsReasonKey(outcome.reason))}{hint ? ` ${t(hint)}` : null}
      </Alert>
    );
  }
  return (
    <>
      <Alert tone="positive">{t('mdoc.sent', { email: ltrFigureText(outcome.to) })}</Alert>
      {outcome.logoMissing ? <Alert tone="caution">{t('inc.invoice.warn.logoMissing')}</Alert> : null}
    </>
  );
}

/**
 * Mails a completed month's Umsatzübersicht and Kassenübersicht to the address the customer names.
 * Nothing is sent without the declaration that the month's notes are complete; it starts unticked
 * and counts for one month and one send only.
 */
export default function MonthlyDocumentsDialog({ companyId, ledgerInScope, isAdmin, onClose }: MonthlyDocumentsDialogProps) {
  const { t } = useTranslation();
  const [months] = useState(() => requestableMonths(new Date()));
  const [month, setMonth] = useState(months[0]);
  const [email, setEmail] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const income = useMonthlyIncome(month);
  const history = useRequestHistory(companyId);
  const { send, sending, outcome, clearOutcome, companyReady, companyFailed } =
    useMonthlySend(companyId, ledgerInScope, history.reload);

  const monthLabel = (value: string) => `${t(MONTH_NAME_KEYS[Number(value.slice(5, 7)) - 1])} ${value.slice(0, 4)}`;
  const recipient = email.trim();
  const validRecipient = isSingleMailAddress(recipient);
  const ready = income.state.step === 'ready' && previewBlocks(income.state.preview).length === 0 ? income.state : null;
  const maySend = confirmed && validRecipient && ready !== null && companyReady && ledgerInScope && !sending;

  const changeMonth = (next: string) => {
    setMonth(next);
    setConfirmed(false);
    clearOutcome();
  };

  const handleSend = async () => {
    if (!maySend || !ready) return;
    await send({ month, recipient, confirmed, range: ready.range });
    setConfirmed(false);
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !sending) onClose(); }}>
      <DialogContent className="max-w-lg font-ui" onInteractOutside={event => { if (sending) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t('mdoc.title')}</DialogTitle>
          <DialogDescription className="text-fg-muted">{t('mdoc.description')}</DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-3 text-[13.5px]">
          <Field label={t('mdoc.month')}>
            <NativeSelect value={month} disabled={sending} onChange={event => changeMonth(event.target.value)}>
              {months.map(value => <option key={value} value={value}>{monthLabel(value)}</option>)}
            </NativeSelect>
          </Field>
          <IncomeNotes state={income.state} isAdmin={isAdmin} onReload={() => void income.reload()} />
          {!ledgerInScope ? <Alert tone="critical">{t('bargeld.ledgerUnavailable')}</Alert> : null}
          {companyFailed ? <Alert tone="critical">{t('mdoc.reason.companyUnavailable')}</Alert> : null}
          <Field
            label={t('mdoc.email')}
            required
            error={recipient !== '' && !validRecipient ? t('mdoc.reason.invalidRecipient') : undefined}
          >
            <Input type="email" autoComplete="email" value={email} disabled={sending} onChange={event => setEmail(event.target.value)} />
          </Field>
          <Checkbox
            label={t('mdoc.confirm', { month: monthLabel(month) })}
            checked={confirmed}
            disabled={sending}
            required
            onChange={event => setConfirmed(event.target.checked)}
          />
          <Outcome outcome={outcome} />
          <RequestHistory rows={history.rows} monthLabel={monthLabel} />
        </div>

        <DialogFooter>
          <Button variant="secondary" disabled={sending} onClick={onClose}>{t('common.close')}</Button>
          <Button loading={sending} disabled={!maySend} onClick={() => void handleSend()}>
            <Mail aria-hidden />
            {sending ? t('mdoc.sending') : t('mdoc.send')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
