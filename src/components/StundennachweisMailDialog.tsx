import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Mail, XCircle } from 'lucide-react';
import { useTranslation } from '../contexts/LanguageContext';
import {
  requestStundennachweisMail,
  type StundennachweisMailAnswer,
} from '../lib/sendDocumentClient';
import { stundennachweisMailOffersPerSheet, stundennachweisMailReasonKey } from '../lib/stundennachweisMail';
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui';

/** One saved sheet the dialog may send, as the archive names it. */
export interface MailSheet {
  id: string;
  driverName: string;
}

export interface StundennachweisMailDialogProps {
  /** The month, as the screen labels it ("November 2026"). */
  periodLabel: string;
  sheets: MailSheet[];
  /** Sheets of the month left out because they cannot be mailed (another source, no PDF). */
  skippedCount?: number;
  onClose: () => void;
  /** Called after any send that may have changed the sheets' record, so the caller reloads. */
  onSent?: () => void;
}

type Phase = 'checking' | 'ready' | 'refused' | 'sending' | 'done';

/** One sheet on its own, after the month as one mail was refused. */
type SingleState =
  | { step: 'checking' }
  | { step: 'ready'; answer: StundennachweisMailAnswer }
  | { step: 'sending'; answer: StundennachweisMailAnswer }
  | { step: 'done'; answer: StundennachweisMailAnswer }
  | { step: 'refused'; answer: StundennachweisMailAnswer };

/** The masked addresses a send did not reach. */
function missed(answer: StundennachweisMailAnswer): string[] {
  return answer.results.filter(result => result.outcome === 'failed').map(result => result.to);
}

/**
 * A send changed the sheets' record when it reached everyone, or when a record
 * it should have put back could not be; an unknown outcome may have done
 * either. Then the caller reloads its badges.
 */
function recordMayHaveChanged(answer: StundennachweisMailAnswer): boolean {
  return answer.ok || answer.restored === false || answer.reason === 'unknown_outcome';
}

/**
 * Mails a month's saved Stundennachweise to the company's administrators
 * (`send-document`, kind `stundennachweis`). It asks first and shows how many
 * administrators the mail reaches, sends only on a second click, and reports
 * each mail afterwards. The recipients are the database's; nothing here names
 * an address. A Dialog, not ConfirmDialog: it stays open while it sends and
 * shows the outcome.
 *
 * A send that did not reach every administrator is not recorded (the function
 * puts the record back), so the dialog names who did not get it and offers to
 * send again at once, saying that those already reached get it a second time.
 */
export default function StundennachweisMailDialog({
  periodLabel,
  sheets,
  skippedCount = 0,
  onClose,
  onSent,
}: StundennachweisMailDialogProps) {
  const { t, tPlural } = useTranslation();
  const [phase, setPhase] = useState<Phase>('checking');
  const [preview, setPreview] = useState<StundennachweisMailAnswer | null>(null);
  const [result, setResult] = useState<StundennachweisMailAnswer | null>(null);
  const [singles, setSingles] = useState<Record<string, SingleState>>({});
  const ids = sheets.map(sheet => sheet.id);
  const idsKey = ids.join(',');
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    setPhase('checking');
    setPreview(null);
    setResult(null);
    setSingles({});
    void requestStundennachweisMail(idsKey.split(','), 'preview').then(answer => {
      if (!current) return;
      setPreview(answer);
      setPhase(answer.ok ? 'ready' : 'refused');
    });
    return () => { current = false; };
  }, [idsKey]);

  const busy = phase === 'sending'
    || Object.values(singles).some(single => single.step === 'sending' || single.step === 'checking');

  const handleSend = async () => {
    setPhase('sending');
    const answer = await requestStundennachweisMail(ids, 'send');
    if (!mounted.current) return;
    setResult(answer);
    setPhase(answer.delivered != null || answer.ok ? 'done' : 'refused');
    if (recordMayHaveChanged(answer)) onSent?.();
  };

  const setSingle = (id: string, state: SingleState) => {
    if (mounted.current) setSingles(prev => ({ ...prev, [id]: state }));
  };

  const handleSingle = async (id: string) => {
    const state = singles[id];
    if (state?.step === 'ready' || (state?.step === 'done' && !state.answer.ok)) {
      setSingle(id, { step: 'sending', answer: state.answer });
      const answer = await requestStundennachweisMail([id], 'send');
      setSingle(id, { step: answer.delivered != null || answer.ok ? 'done' : 'refused', answer });
      if (recordMayHaveChanged(answer)) onSent?.();
      return;
    }
    setSingle(id, { step: 'checking' });
    const answer = await requestStundennachweisMail([id], 'preview');
    setSingle(id, { step: answer.ok ? 'ready' : 'refused', answer });
  };

  const refusal = phase === 'refused' ? (result ?? preview) : null;
  const mayRetry = phase === 'done' && result !== null && !result.ok;
  const offersSingles = refusal !== null && stundennachweisMailOffersPerSheet(refusal.reason, sheets.length);

  // ── Presentation ─────────────────────────────────────────────────────────
  const reasonText = (answer: StundennachweisMailAnswer) =>
    t(stundennachweisMailReasonKey(answer.reason), { names: answer.refusedDriverNames.join(', ') });

  const deliveries = (answer: StundennachweisMailAnswer) => (
    <ul className="grid grid-cols-1 gap-1 text-[13px]">
      {answer.results.map((delivery, index) => (
        <li key={`${delivery.to}-${index}`} className="flex items-center gap-2">
          {delivery.outcome === 'delivered'
            ? <CheckCircle2 aria-hidden className="size-4 shrink-0 text-positive" />
            : <XCircle aria-hidden className="size-4 shrink-0 text-critical" />}
          <bdi dir="ltr" className="font-mono text-fg">{delivery.to}</bdi>
          <span className={delivery.outcome === 'delivered' ? 'text-fg-muted' : 'text-critical'}>
            {delivery.outcome === 'delivered' ? t('stn.mail.result.delivered') : t('stn.mail.result.failed')}
          </span>
        </li>
      ))}
    </ul>
  );

  const outcome = (answer: StundennachweisMailAnswer) => (
    <div className="grid grid-cols-1 gap-2">
      <Alert tone={answer.ok ? 'positive' : 'caution'} title={t('stn.mail.result.summary', {
        delivered: answer.delivered ?? 0,
        total: answer.recipientCount,
      })}>
        {deliveries(answer)}
      </Alert>
      {!answer.ok && missed(answer).length > 0 && (
        <Alert tone="caution" title={t('stn.mail.result.notReached')}>
          <ul className="grid grid-cols-1 gap-1">
            {missed(answer).map((to, index) => (
              <li key={`${to}-${index}`}><bdi dir="ltr" className="font-mono">{to}</bdi></li>
            ))}
          </ul>
          <p className="mt-2">
            {answer.restored === false ? t('stn.mail.result.notRestored') : t('stn.mail.result.retryHint')}
          </p>
        </Alert>
      )}
    </div>
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-lg font-ui" onInteractOutside={event => { if (busy) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t('stn.mail.title')}</DialogTitle>
          <DialogDescription className="text-fg-muted">
            {t('stn.mail.description', { label: periodLabel })}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-3 text-[13.5px]">
          <p className="text-fg">
            {tPlural({ one: 'stn.mail.sheets.one', other: 'stn.mail.sheets.other' }, sheets.length)}
            {': '}
            <span className="text-fg-muted">{sheets.map(sheet => sheet.driverName).join(', ')}</span>
          </p>
          {skippedCount > 0 && (
            <p className="text-fg-muted">
              {tPlural({ one: 'stn.mail.skipped.one', other: 'stn.mail.skipped.other' }, skippedCount)}
            </p>
          )}

          {phase === 'checking' && <p className="text-fg-muted">{t('stn.mail.checking')}</p>}

          {preview?.ok && preview.recipientCount === 0 && (
            <Alert tone="critical">{t('stn.mail.reason.noRecipients')}</Alert>
          )}
          {preview?.ok && preview.recipientCount > 0 && phase !== 'done' && (
            <Alert tone="brand" icon={Mail} title={tPlural(
              { one: 'stn.mail.recipients.one', other: 'stn.mail.recipients.other' },
              preview.recipientCount,
            )}>
              {preview.alreadyMailed > 0 && tPlural(
                { one: 'stn.mail.alreadyMailed.one', other: 'stn.mail.alreadyMailed.other' },
                preview.alreadyMailed,
              )}
            </Alert>
          )}

          {refusal && (
            <Alert tone="critical">{reasonText(refusal)}</Alert>
          )}
          {refusal && refusal.results.length > 0 && deliveries(refusal)}

          {phase === 'done' && result && outcome(result)}

          {offersSingles && (
            <div className="grid grid-cols-1 gap-2">
              <p className="font-medium text-fg">{t('stn.mail.single.heading')}</p>
              <p className="text-fg-muted">{t('stn.mail.single.hint')}</p>
              <ul className="grid grid-cols-1 gap-2">
                {sheets.map(sheet => {
                  const single = singles[sheet.id];
                  return (
                    <li key={sheet.id} className="grid grid-cols-1 gap-1.5 rounded-control border border-line px-3 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-fg">{sheet.driverName}</span>
                        {(single?.step !== 'done' || !single.answer.ok) && (
                          <Button
                            size="sm"
                            variant={single?.step === 'ready' || single?.step === 'done' ? 'primary' : 'secondary'}
                            loading={single?.step === 'checking' || single?.step === 'sending'}
                            disabled={single?.step === 'refused'}
                            onClick={() => void handleSingle(sheet.id)}
                          >
                            {single?.step === 'done'
                              ? t('stn.mail.retry')
                              : single?.step === 'ready' || single?.step === 'sending'
                                ? t('stn.mail.send')
                                : t('stn.mail.single.check')}
                            <span className="sr-only"> – {sheet.driverName}</span>
                          </Button>
                        )}
                      </div>
                      {single?.step === 'ready' && (
                        <p className="text-fg-muted">
                          {tPlural(
                            { one: 'stn.mail.recipients.one', other: 'stn.mail.recipients.other' },
                            single.answer.recipientCount,
                          )}
                        </p>
                      )}
                      {single?.step === 'refused' && (
                        <p className="text-critical">{reasonText(single.answer)}</p>
                      )}
                      {single?.step === 'done' && outcome(single.answer)}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </Button>
          {(phase === 'ready' || phase === 'sending') && preview?.ok && preview.recipientCount > 0 && (
            <Button loading={phase === 'sending'} onClick={() => void handleSend()}>
              <Mail aria-hidden />
              {phase === 'sending' ? t('stn.mail.sending') : t('stn.mail.send')}
            </Button>
          )}
          {mayRetry && (
            <Button onClick={() => void handleSend()}>
              <Mail aria-hidden />
              {t('stn.mail.retry')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
