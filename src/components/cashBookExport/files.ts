/**
 * The Kassenübersicht's one way from the ledger to a PDF, used by the download and by the mailed
 * monthly documents, so the two cannot differ. A failed read throws: no document from a partial ledger.
 */
import { letterheadLines } from '../../hooks/useExportLetterhead';
import { supabase } from '../../lib/supabase';
import type { CompanySettings } from '../../types/settings';
import { loadCashLedger } from '../../utils/cashBookExport/loadCashLedger';
import { buildCashBookDocument, type CashBookDocument } from '../../utils/cashBookExport/documentModel';
import { CASH_BOOK_LABELS } from '../../utils/cashBookExport/documentText';
import { cashBookFileName, cashBookPdfModel } from '../../utils/cashBookExport/exportModels';
import { loadLogo } from '../../utils/periodExport/logoImage';
import { vatLine } from '../../utils/periodExport/text';
import type { DateRange, PdfFile } from '../../utils/periodExport/types';

export interface CashBookReadInput {
  companyId: string;
  ledgerInScope: boolean;
  range: DateRange;
  settings: CompanySettings | null;
  companyName: string;
}

export async function readCashBookDocument(
  { companyId, ledgerInScope, range, settings, companyName }: CashBookReadInput,
): Promise<CashBookDocument> {
  const head = letterheadLines(settings, companyName, vatLine) ?? [{ text: companyName, role: 'name' as const }];
  const entries = await loadCashLedger({
    client: supabase, companyId, from: range.start, to: range.end, ledgerInScope,
    labels: CASH_BOOK_LABELS, loadLabels: { income: 'Bargeld', belege: 'Belege', movements: 'Kassenbewegungen' },
  });
  return buildCashBookDocument({
    entries, from: range.start, to: range.end,
    companyName: head[0].text, letterheadLines: head.slice(1).map(line => line.text),
  });
}

export async function cashBookPdfFile(doc: CashBookDocument, logoUrl: string | null): Promise<PdfFile> {
  const logo = logoUrl ? await loadLogo(logoUrl) : null;
  const { renderTablePdf } = await import('../../utils/periodExport/pdfFrame');
  return {
    blob: renderTablePdf(cashBookPdfModel(doc, new Date()), logo),
    fileName: cashBookFileName(doc),
    logoMissing: !!logoUrl && !logo,
  };
}
