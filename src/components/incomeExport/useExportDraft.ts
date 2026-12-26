/** The period a dialog is on and the read-only preview of what will be printed. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { previewInvoice, type FailureReason } from '../../lib/incomeInvoiceClient';
import { completedDay, exportRangeProblem, printedRange, runningDay, type ExportRangeProblem } from '../../utils/incomeExport/period';
import { previewBlocks } from '../../utils/incomeExport/previewState';
import type { DateRange, InvoicePreview, SplitMode } from '../../utils/incomeExport/types';
import { latestPreset } from '../../utils/periodExport/periods';
import type { PeriodChoice } from '../periodExport/PeriodPicker';

export interface Period extends PeriodChoice {
  split: SplitMode;
}

export type PreviewState =
  | { step: 'idle' }
  | { step: 'loading' }
  | { step: 'failed'; reason: FailureReason }
  | { step: 'ready'; preview: InvoicePreview; printed: DateRange };

export function useExportDraft() {
  const [now] = useState(() => new Date());
  const completed = completedDay(now);
  const [period, setPeriod] = useState<Period>(() => ({
    kind: 'week', range: latestPreset('week', completed), split: 'weekly',
  }));
  const [state, setState] = useState<PreviewState>({ step: 'idle' });
  const problem: ExportRangeProblem | null = exportRangeProblem(period.range, completed);
  const { range, cut } = printedRange(period.range, completed);
  const { start, end } = range;

  const requestId = useRef(0);

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    if (problem) { setState({ step: 'idle' }); return; }
    setState({ step: 'loading' });
    const result = await previewInvoice(start, end, period.split);
    if (id !== requestId.current) return;
    setState(result.ok
      ? { step: 'ready', preview: result.value, printed: { start, end } }
      : { step: 'failed', reason: result.reason });
  }, [start, end, period.split, problem]);

  useEffect(() => {
    void reload();
    return () => { requestId.current += 1; };
  }, [reload]);

  const canDownload = state.step === 'ready' && previewBlocks(state.preview).length === 0;
  return {
    period, change: setPeriod, problem, state, reload, canDownload, cut, printed: range,
    latest: completed, stepLimit: runningDay(now), createdAt: now,
  };
}
