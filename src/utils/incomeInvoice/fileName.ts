/** `Rechnung_<Firma>_<from>_<to>_Nr_<first>-<last>.pdf`. */
const fileNamePart = (text: string): string =>
  text.trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_');

export function invoiceFileName(
  company: string, from: string, to: string, numbers: readonly number[],
): string {
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  const range = first === last ? `${first}` : `${first}-${last}`;
  return ['Rechnung', fileNamePart(company), from, to, 'Nr', range].filter(Boolean).join('_') + '.pdf';
}

/** The Excel of the same document carries the same name. */
export const excelFileName = (pdfName: string): string => pdfName.replace(/\.pdf$/, '.xlsx');
