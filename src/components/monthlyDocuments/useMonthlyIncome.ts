/** The income preview of the chosen month, read on every change so a block shows before anything is sent. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { previewInvoice, type FailureReason } from '../../lib/incomeInvoiceClient';
import { monthRange } from '../../utils/periodExport/periods';
import type { DateRange } from '../../utils/periodExport/types';
import type { InvoicePreview } from '../../utils/incomeExport/types';

export type MonthlyIncomeState =
  | { step: 'loading' }
  | { step: 'failed'; reason: FailureReason }
  | { step: 'ready'; preview: InvoicePreview; range: DateRange };

/** `month` is `YYYY-MM`. */
export function useMonthlyIncome(month: string) {
  const [state, setState] = useState<MonthlyIncomeState>({ step: 'loading' });
  const requestId = useRef(0);

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    setState({ step: 'loading' });
    const range = monthRange(`${month}-01`);
    const result = await previewInvoice(range.start, range.end, 'weekly');
    if (id !== requestId.current) return;
    setState(result.ok
      ? { step: 'ready', preview: result.value, range }
      : { step: 'failed', reason: result.reason });
  }, [month]);

  useEffect(() => {
    void reload();
    return () => { requestId.current += 1; };
  }, [reload]);

  return { state, reload };
}
