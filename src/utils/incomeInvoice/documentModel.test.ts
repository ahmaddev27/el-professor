import { describe, expect, it } from 'vitest';
import { buildIncomeInvoiceDocument, hasUnprintableLetterhead } from './documentModel';
import { invoiceFileName } from './fileName';
import { sampleInvoice } from './sampleInvoice';

const NBSP = '\u00a0';

describe('the Umsatzrechnung model', () => {
  const model = buildIncomeInvoiceDocument(sampleInvoice(3));

  it('carries the six headers verbatim, the invoice number is not one', () => {
    expect(model.headers).toEqual([
      'Datum (von ... bis ...)', 'Vom Rechnungsbetrag Bar erhalten', 'Vom Rechnungsbetrag überwiesen',
      'Überwiesene Trinkgelder (Unversteuert)', 'Überweisungssumme',
      'Gesamtbetrag ohne Trinkgeld (Versteuert)',
    ]);
  });

  it('carries neither the number nor the issue date in any cell or field', () => {
    expect(model.rows.every(row => row.cells.length === 6)).toBe(true);
    expect(Object.keys(model).sort()).toEqual([
      'companyName', 'fileName', 'headers', 'issuedAt', 'letterheadLines', 'periodLine', 'rows', 'title',
      'totals', 'totalsCents',
    ]);
    expect(JSON.stringify(model.rows.map(row => row.cells))).not.toMatch(/\b10[0-2]\b/);
  });

  it('writes German money and dates', () => {
    expect(model.periodLine).toBe('Zeitraum: 05.01.2026 bis 25.01.2026');
    expect(model.rows[0].cells).toEqual([
      '05.01.2026 bis 11.01.2026', `226,26${NBSP}€`, `437,93${NBSP}€`, `28,00${NBSP}€`,
      `465,93${NBSP}€`, `664,19${NBSP}€`,
    ]);
  });

  it('says storniert behind the period of a cancelled row and leaves it out of the totals', () => {
    const invoice = sampleInvoice(3);
    invoice.rows[1].status = 'cancelled';
    const cancelled = buildIncomeInvoiceDocument(invoice);
    expect(cancelled.rows[1].cells[0]).toBe('12.01.2026 bis 18.01.2026 (storniert)');
    expect(cancelled.rows[0].cells[0]).not.toContain('storniert');
    expect(cancelled.totals[0]).toBe(`452,52${NBSP}€`);
  });

  it('names the file after the company and its numbers', () => {
    expect(model.fileName).toBe('Rechnung_Muster_Fahrdienst_GmbH_2026-01-05_2026-01-25_Nr_100-102.pdf');
    expect(invoiceFileName('A/B: "C"', '2026-01-05', '2026-01-11', [7])).toBe('Rechnung_AB_C_2026-01-05_2026-01-11_Nr_7.pdf');
  });

  it('omits an empty letterhead line and uses one VAT spelling', () => {
    expect(model.letterheadLines).toEqual([
      'Musterweg 1', '12345 Musterstadt', 'E-Mail: buero@example.com', 'USt-IdNr.: DE000000000',
    ]);
    const invoice = sampleInvoice(1);
    invoice.letterhead.vatId = null;
    invoice.letterhead.email = null;
    expect(buildIncomeInvoiceDocument(invoice).letterheadLines).toHaveLength(2);
  });

  it('names the software nowhere', () => {
    expect(JSON.stringify(model)).not.toMatch(/professor/i);
  });

  it('notices a letterhead helvetica cannot draw', () => {
    const head = sampleInvoice(1).letterhead;
    expect(hasUnprintableLetterhead(head)).toBe(false);
    expect(hasUnprintableLetterhead({ ...head, name: 'شركة' })).toBe(true);
  });
});
