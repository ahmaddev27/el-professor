import { createElement } from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buttonsLabelled, press, settle, textOf } from '../../test-utils/tree';
import { ExportServiceError } from '../../lib/exportService';
import { setExportFailureSink, type ExportFailureReport } from '../../lib/exportFeedback';
import { sampleInvoice } from '../../utils/incomeInvoice/sampleInvoice';
import InvoiceDownloadButton from './InvoiceDownloadButton';

const world = vi.hoisted(() => ({
  answer: null as unknown,
  posted: [] as unknown[],
  files: [] as string[],
  logoUrl: null as string | null,
  translation: { t: (key: string) => key },
}));

vi.mock('../../contexts/LanguageContext', () => ({ useTranslation: () => world.translation }));
vi.mock('../../contexts/CompanySettingsContext', () => ({ resolveLogoUrl: () => world.logoUrl }));
vi.mock('../../utils/exportLogo', () => ({ loadExportLogo: async () => null }));
vi.mock('../../utils/browserDownload', () => ({
  triggerDownload: (_: Blob, name: string) => { world.files.push(name); },
}));
vi.mock('../../lib/exportService', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/exportService')>()),
  fetchWorkbook: async (payload: unknown) => {
    world.posted.push(payload);
    if (world.answer) throw world.answer;
    return new Blob();
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function download() {
  let tree!: ReturnType<typeof create>;
  await act(async () => {
    tree = create(createElement(InvoiceDownloadButton, { invoice: sampleInvoice(2) }));
  });
  await press(buttonsLabelled(tree, 'inc.invoice.download.excel')[0]);
  await settle();
  return tree;
}

describe('the Excel download of an issued invoice', () => {
  beforeEach(() => {
    Object.assign(world, { answer: null, posted: [], files: [], logoUrl: null });
  });

  it('asks the export service and offers its file', async () => {
    await download();
    expect(world.posted).toHaveLength(1);
    expect(world.files).toEqual(['Rechnung_Muster_Fahrdienst_GmbH_2026-01-05_2026-01-18_Nr_100-101.xlsx']);
  });

  it('a failed call reports to the export toast and produces no file', async () => {
    const reports: ExportFailureReport[] = [];
    const remove = setExportFailureSink(report => reports.push(report));
    world.answer = new ExportServiceError('rejected', { code: 'too_many_cells' });
    await download();
    remove();
    expect(reports).toHaveLength(1);
    expect(world.files).toEqual([]);
  });

  it('says so when the logo could not be had', async () => {
    world.logoUrl = 'https://example.com/logo.png';
    expect(textOf(await download())).toContain('inc.invoice.warn.logoMissingExcel');
  });
});
