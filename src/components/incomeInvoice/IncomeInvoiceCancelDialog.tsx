import { useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import { cancelInvoices, INVOICE_ERROR_KEYS, type FailureReason } from '../../lib/incomeInvoiceClient';
import type { IssuedInvoice } from '../../utils/incomeInvoice/types';
import {
  Alert, Button, Checkbox, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, Field, Input,
} from '../ui';
import { rangeText } from './rangeText';

const REASON_LIMIT = 500;

interface CancelDialogProps {
  invoice: IssuedInvoice;
  onClose: () => void;
  onCancelled: () => void;
}

/** Cancels all live lines of a document or chosen ones; a cancelled number is never reused. */
export default function IncomeInvoiceCancelDialog({ invoice, onClose, onCancelled }: CancelDialogProps) {
  const { t } = useTranslation();
  const live = invoice.rows.filter(row => row.status === 'issued');
  const [chosen, setChosen] = useState<string[]>(() => live.map(row => row.id));
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<FailureReason | null>(null);

  const toggle = (id: string) =>
    setChosen(current => (current.includes(id) ? current.filter(x => x !== id) : [...current, id]));

  const ready = !busy && chosen.length > 0 && reason.trim().length > 0;

  const handleCancel = async () => {
    setBusy(true);
    setFailure(null);
    const result = await cancelInvoices(chosen, reason.trim());
    setBusy(false);
    if (!result.ok) { setFailure(result.reason); return; }
    onCancelled();
    onClose();
  };

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent className="max-w-lg" onInteractOutside={event => { if (busy) event.preventDefault(); }}>
        <DialogHeader>
          <DialogTitle>{t('inc.invoice.cancel.title')}</DialogTitle>
          <DialogDescription>{t('inc.invoice.cancel.description')}</DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-3">
          {live.map(row => (
            <Checkbox
              key={row.id}
              checked={chosen.includes(row.id)}
              onChange={() => toggle(row.id)}
              label={<bdi dir="ltr">{`${row.number} · ${rangeText(row)}`}</bdi>}
            />
          ))}
          <Field label={t('inc.invoice.cancel.reason')} required>
            <Input value={reason} maxLength={REASON_LIMIT} onChange={event => setReason(event.target.value)} />
          </Field>
          {failure ? <Alert tone="critical">{t(INVOICE_ERROR_KEYS[failure])}</Alert> : null}
        </div>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>{t('common.close')}</Button>
          <Button variant="danger" onClick={() => void handleCancel()} disabled={!ready}>
            {t('inc.invoice.cancel.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
