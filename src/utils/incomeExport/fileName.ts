import { periodFileName, excelFileName } from '../periodExport/fileName';

/** `Umsatzuebersicht_<Firma>_<from>_<to>.pdf` and the same name as `.xlsx`. */
export const exportPdfName = (company: string, from: string, to: string): string =>
  periodFileName('Umsatzuebersicht', company, from, to);

export const exportExcelName = (company: string, from: string, to: string): string =>
  excelFileName(exportPdfName(company, from, to));
