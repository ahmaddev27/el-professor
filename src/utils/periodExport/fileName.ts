/** A company name or a date as one safe piece of a file name. */
const MAX_PART_CHARS = 80;

/** At most 80 characters, cut between characters (a surrogate pair stays whole), so a long legal name stays a legal file name. */
export const fileNamePart = (text: string): string =>
  Array.from(text.trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_')).slice(0, MAX_PART_CHARS).join('');

/** `<Prefix>_<Firma>_<from>_<to>.pdf`; the Excel of the same document carries the same name. */
export const periodFileName = (prefix: string, company: string, from: string, to: string): string =>
  [prefix, fileNamePart(company), from, to].filter(Boolean).join('_') + '.pdf';

export const excelFileName = (pdfName: string): string => pdfName.replace(/\.pdf$/, '.xlsx');
