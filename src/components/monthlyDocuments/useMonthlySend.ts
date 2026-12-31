/** Draws the month's two files and hands them to the function; one failure means nothing is sent. */
import { useState } from 'react';
import { resolveLogoUrl, useOptionalCompanySettings } from '../../contexts/CompanySettingsContext';
import { prepareMonthlyFiles } from '../../lib/monthlyDocuments';
import { previewInvoice } from '../../lib/incomeInvoiceClient';
import { requestMonthlyDocuments } from '../../lib/monthlyDocumentsClient';
import type { DateRange } from '../../utils/periodExport/types';
import { cashBookPdfFile, readCashBookDocument } from '../cashBookExport/files';
import { incomePdfFile } from '../incomeExport/downloads';

export type SendOutcome =
  | { ok: true; to: string; logoMissing: boolean }
  | { ok: false; reason: string };

export interface MonthlySendInput {
  month: string;
  recipient: string;
  confirmed: boolean;
  range: DateRange;
}

export function useMonthlySend(companyId: string, ledgerInScope: boolean, onAnswered: () => void) {
  const company = useOptionalCompanySettings();
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<SendOutcome | null>(null);
  // A letterhead that was not read would be drawn half empty.
  const companyFailed = !company || !!company.error;
  const companyReady = !companyFailed && !company.loading;

  async function attempt({ month, recipient, confirmed, range }: MonthlySendInput): Promise<SendOutcome> {
    const settings = company?.settings ?? null;
    const files = await prepareMonthlyFiles({
      ledgerInScope,
      readIncome: async () => {
        const answer = await previewInvoice(range.start, range.end, 'weekly');
        return answer.ok ? answer.value : null;
      },
      drawIncome: preview => incomePdfFile(preview, range, new Date()),
      readCashBook: () => readCashBookDocument({
        companyId, ledgerInScope, range, settings, companyName: company?.companyName ?? '',
      }),
      drawCashBook: doc => cashBookPdfFile(doc, resolveLogoUrl(settings?.logo_url)),
    });
    if (!files.ok) return files;
    const answer = await requestMonthlyDocuments({
      month, recipient, confirmed, income: files.income, cash: files.cash,
    });
    return answer.ok ? { ok: true, to: recipient, logoMissing: files.logoMissing } : answer;
  }

  async function send(input: MonthlySendInput): Promise<SendOutcome> {
    setSending(true);
    setOutcome(null);
    let result: SendOutcome;
    try {
      result = await attempt(input);
    } catch (error) {
      console.error('Could not request the monthly documents:', error);
      result = { ok: false, reason: 'file_failed' };
    }
    setOutcome(result);
    setSending(false);
    onAnswered();
    return result;
  }

  return { send, sending, outcome, clearOutcome: () => setOutcome(null), companyReady, companyFailed };
}
