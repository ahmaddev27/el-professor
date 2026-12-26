import { fileNamePart } from '../periodExport/fileName';

/** `Rechnung_<Firma>_<from>_<to>_Nr_<first>-<last>.pdf`. */
export function invoiceFileName(
  company: string, from: string, to: string, numbers: readonly number[],
): string {
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  const range = first === last ? `${first}` : `${first}-${last}`;
  return ['Rechnung', fileNamePart(company), from, to, 'Nr', range].filter(Boolean).join('_') + '.pdf';
}

export { excelFileName } from '../periodExport/fileName';
