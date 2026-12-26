/** A company name or a date as one safe piece of a file name. */
export const fileNamePart = (text: string): string =>
  text.trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_');

/** `<Prefix>_<Firma>_<from>_<to>.pdf`; the Excel of the same document carries the same name. */
export const periodFileName = (prefix: string, company: string, from: string, to: string): string =>
  [prefix, fileNamePart(company), from, to].filter(Boolean).join('_') + '.pdf';

export const excelFileName = (pdfName: string): string => pdfName.replace(/\.pdf$/, '.xlsx');
