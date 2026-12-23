import { describe, expect, it } from 'vitest';
import { buildIncomeInvoiceDocument } from './documentModel';
import { renderIncomeInvoicePdf } from './incomeInvoicePdf';
import { loadLogo } from './logoImage';
import { sampleInvoice } from './sampleInvoice';
import type { IssuedInvoice } from './types';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const pdfText = async (blob: Blob): Promise<string> => Buffer.from(await blob.arrayBuffer()).toString('latin1');
const pagesOf = (text: string): number => (text.match(/\/Type \/Page\n/g) ?? []).length;
const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

const render = (invoice: IssuedInvoice) =>
  pdfText(renderIncomeInvoicePdf(buildIncomeInvoiceDocument(invoice), null));

describe('the Umsatzrechnung PDF', () => {
  it('is one A4 landscape page for a few rows', async () => {
    const text = await render(sampleInvoice(4));
    expect(pagesOf(text)).toBe(1);
    expect(text).toMatch(/MediaBox \[0 0 841\.8899\d* 595/);
    expect(text).toContain('Seite 1 / 1');
    expect(text).toContain('Summe');
  });

  it('repeats the table header on every page', async () => {
    const text = await render(sampleInvoice(53));
    const pages = pagesOf(text);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(count(text, 'Rechnungsnummer')).toBe(pages);
    expect(text).toContain(`Seite ${pages} / ${pages}`);
    expect(text).toContain('152');
  });

  it('names the software nowhere, metadata and file name included', async () => {
    const invoice = sampleInvoice(2);
    const model = buildIncomeInvoiceDocument(invoice);
    const text = await render(invoice);
    expect(text).not.toMatch(/professor/i);
    expect(text).not.toMatch(/\/(Author|Creator|Keywords|Subject) /);
    expect(model.fileName).not.toMatch(/professor/i);
  });

  it('would catch the word: a company named so is seen', async () => {
    const invoice = sampleInvoice(1);
    invoice.letterhead.name = 'Professor Test GmbH';
    expect(await render(invoice)).toMatch(/professor/i);
  });

  it('draws with a logo', async () => {
    const model = buildIncomeInvoiceDocument(sampleInvoice(1));
    const blob = renderIncomeInvoicePdf(model, { dataUrl: PIXEL, width: 1, height: 1 });
    expect(await pdfText(blob)).toContain('/Subtype /Image');
  });
});

describe('the logo', () => {
  const answer = (ok: boolean) => (async () => ({ ok, blob: async () => new Blob() })) as unknown as typeof fetch;
  const drawn = { dataUrl: PIXEL, width: 1, height: 1 };

  it('is drawn when it can be fetched', async () => {
    expect(await loadLogo('https://example.com/logo.png', async () => drawn, answer(true))).toEqual(drawn);
  });

  it('is nothing, never an exception, when it cannot', async () => {
    const failing = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect(await loadLogo(null, async () => drawn, answer(true))).toBeNull();
    expect(await loadLogo('x', async () => drawn, answer(false))).toBeNull();
    expect(await loadLogo('x', async () => drawn, failing)).toBeNull();
    expect(await loadLogo('x', async () => { throw new Error('not an image'); }, answer(true))).toBeNull();
  });
});
