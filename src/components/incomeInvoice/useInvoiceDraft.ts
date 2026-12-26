/** The period a dialog is on, the preview of it, and the one issue that follows. */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  forgetRequestId, hasRequestId, issueInvoice, loadInvoicePage, previewInvoice, requestIdFor,
  type FailureReason,
} from '../../lib/incomeInvoiceClient';
import { latestIssuableDay, latestPreset, rangeProblem } from '../../utils/periodExport/periods';
import { previewBlocks } from '../../utils/incomeInvoice/previewState';
import type { InvoicePreview, IssuedInvoice } from '../../utils/incomeInvoice/types';
import type { PeriodChoice } from '../periodExport/PeriodPicker';
import type { SplitMode } from '../../utils/incomeInvoice/types';

export interface Period extends PeriodChoice {
  split: SplitMode;
}

export type PreviewState =
  | { step: 'idle' }
  | { step: 'loading' }
  | { step: 'failed'; reason: FailureReason }
  | { step: 'ready'; preview: InvoicePreview };

export interface Issued {
  numbers: number[];
  invoice: IssuedInvoice | null;
}

const initialPeriod = (latest: string): Period => ({
  kind: 'week', range: latestPreset('week', latest), split: 'weekly',
});

/** The stored document, so the PDF is drawn from what the database kept. */
async function storedInvoice(companyId: string, documentId: string): Promise<IssuedInvoice | null> {
  try {
    const page = await loadInvoicePage(companyId, 0);
    return page.documents.find(doc => doc.id === documentId) ?? null;
  } catch (error) {
    console.error('Could not read the issued invoice back:', error);
    return null;
  }
}

export function useInvoiceDraft(companyId: string, onIssued: () => void) {
  const [latest] = useState(() => latestIssuableDay(new Date()));
  const [period, setPeriod] = useState<Period>(() => initialPeriod(latest));
  const [state, setState] = useState<PreviewState>({ step: 'idle' });
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<FailureReason | null>(null);
  const [issued, setIssued] = useState<Issued | null>(null);
  const newest = useRef(0);
  const registerChanged = useRef(onIssued);
  useEffect(() => { registerChanged.current = onIssued; });
  const { start, end } = period.range;
  const problem = rangeProblem(period.range, latest);
  const previewable = problem === null || problem === 'not_final';
  const attempt = `${companyId}|${start}|${end}|${period.split}`;

  const reload = useCallback(async () => {
    const ticket = ++newest.current;
    if (!previewable) { setState({ step: 'idle' }); return; }
    setState({ step: 'loading' });
    const result = await previewInvoice(start, end, period.split);
    if (ticket !== newest.current) return;
    setState(result.ok ? { step: 'ready', preview: result.value } : { step: 'failed', reason: result.reason });
    // A lost answer whose issue had committed: the invoice exists, the id is spent.
    if (result.ok && result.value.overlapping.length > 0 && hasRequestId(attempt)) {
      forgetRequestId(attempt);
      registerChanged.current();
    }
  }, [start, end, period.split, previewable, attempt]);

  useEffect(() => { void reload(); }, [reload]);

  const change = (next: Period) => {
    setRefusal(null);
    setPeriod(next);
  };

  const canIssue = state.step === 'ready' && !busy && previewBlocks(state.preview, period.range).length === 0;

  const issue = async () => {
    if (state.step !== 'ready' || !canIssue) return;
    setBusy(true);
    setRefusal(null);
    const { segments } = state.preview;
    const send = () => issueInvoice({
      requestId: requestIdFor(attempt), from: start, to: end, split: period.split, segments,
    });
    let result = await send();
    // The kept id names a document since cancelled: ask again under a new one.
    if (!result.ok && result.reason === 'request_cancelled') {
      forgetRequestId(attempt);
      result = await send();
    }
    // An id is kept only while the database has not answered.
    if (result.ok || (result.reason !== 'no_response' && result.reason !== 'unexpected')) forgetRequestId(attempt);
    if (!result.ok) {
      setRefusal(result.reason);
      setBusy(false);
      await reload();
      return;
    }
    onIssued();
    setIssued({ numbers: result.value.numbers, invoice: await storedInvoice(companyId, result.value.documentId) });
    setBusy(false);
  };

  return { latest, period, change, problem, state, reload, canIssue, issue, busy, refusal, issued };
}
