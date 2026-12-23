import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from '../../contexts/LanguageContext';
import {
  INVOICE_ERROR_KEYS, loadSeries, setStartNumber, type FailureReason, type SeriesState,
} from '../../lib/incomeInvoiceClient';
import { Alert, Button, Field, Input, LtrFigure } from '../ui';

interface SeriesControlProps {
  companyId: string;
  onSaved?: () => void;
}

const parseStart = (text: string): number | null => {
  const value = Number(text.trim());
  return /^\d{1,9}$/.test(text.trim()) && value >= 1 ? value : null;
};

/** The administrator's one-time choice of the first invoice number. */
export default function SeriesControl({ companyId, onSaved }: SeriesControlProps) {
  const { t } = useTranslation();
  const [series, setSeries] = useState<SeriesState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<FailureReason | null>(null);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      setSeries(await loadSeries(companyId));
    } catch (error) {
      console.error('Could not read the invoice number series:', error);
      setLoadFailed(true);
    }
  }, [companyId]);

  useEffect(() => { void load(); }, [load]);

  const start = parseStart(text);

  const handleSave = async () => {
    if (start === null) return;
    setBusy(true);
    setFailure(null);
    const result = await setStartNumber(start);
    setBusy(false);
    if (!result.ok) { setFailure(result.reason); return; }
    setText('');
    await load();
    onSaved?.();
  };

  return (
    <div className="grid grid-cols-1 gap-2">
      {series ? (
        <p className="text-[13px] text-fg-muted">
          {t('inc.invoice.series.next')} <LtrFigure className="font-[550] text-fg">{series.nextNumber}</LtrFigure>
        </p>
      ) : null}
      {loadFailed ? <Alert tone="critical">{t('inc.invoice.series.loadFailed')}</Alert> : null}
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t('inc.invoice.series.start')} className="w-40">
          <Input inputMode="numeric" value={text} onChange={event => setText(event.target.value)} />
        </Field>
        <Button variant="secondary" onClick={handleSave} disabled={busy || start === null}>
          {t('inc.invoice.series.save')}
        </Button>
      </div>
      {failure ? <Alert tone="critical">{t(INVOICE_ERROR_KEYS[failure])}</Alert> : null}
    </div>
  );
}
