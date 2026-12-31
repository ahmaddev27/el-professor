import { describe, expect, it } from 'vitest';
import {
  CONFIRMATION_VERSION,
  MAX_PDF_BYTES,
  exceedsMonthlyTotal,
  mailCompanyName,
  isSingleMailAddress,
  monthlyFileNames,
  parseMonthlyDocumentsRequest,
  renderMonthlyDocumentsMail,
  renderMonthlyRequestNotification,
  requestableMonths,
  shownStatus,
} from './monthly-documents-core';
import { completedDay } from '../../../src/utils/incomeExport/period';
import { latestPreset, stepPreset } from '../../../src/utils/periodExport/periods';

const NOW = new Date('2026-12-15T10:00:00Z');
const PDF = btoa('%PDF-1.4 test');
const body = (over: Record<string, unknown> = {}) => ({
  month: '2026-11', confirmed: true, confirmation_version: CONFIRMATION_VERSION,
  recipient_email: 'buero@example.com', income_pdf: PDF, cash_pdf: PDF, ...over,
});
const reasonOf = (over: Record<string, unknown>) => {
  const parsed = parseMonthlyDocumentsRequest(body(over), NOW);
  return parsed.ok ? 'ok' : parsed.reason;
};

describe('the months a customer may request', () => {
  it.each(['2026-12-15T10:00:00Z', '2027-01-01T02:00:00Z', '2027-01-01T12:00:00Z', '2026-03-01T03:30:00Z'])(
    'agrees with the month presets of the export dialogs at %s', iso => {
      const now = new Date(iso);
      let range = latestPreset('month', completedDay(now));
      const expected: string[] = [];
      for (let i = 0; i < 12; i++) {
        expected.push(range.start.slice(0, 7));
        range = stepPreset('month', range, -1);
      }
      expect(requestableMonths(now)).toEqual(expected);
    });

  it('never offers the running month', () => {
    expect(requestableMonths(NOW)[0]).toBe('2026-11');
  });
});

describe('a request', () => {
  it('passes with a completed month, the declaration, one address and two PDFs', () => {
    expect(reasonOf({})).toBe('ok');
  });

  it.each([
    ['the running month', { month: '2026-12' }, 'invalid_month'],
    ['a month too old', { month: '2025-11' }, 'invalid_month'],
    ['no declaration', { confirmed: 'true' }, 'not_confirmed'],
    ['another declaration text', { confirmation_version: 'v0' }, 'not_confirmed'],
    ['two addresses', { recipient_email: 'a@example.com,b@example.com' }, 'invalid_recipient'],
    ['a header injection', { recipient_email: 'a@example.com\r\nBcc: b@example.com' }, 'invalid_recipient'],
    ['a display name', { recipient_email: 'Buero <a@example.com>' }, 'invalid_recipient'],
    ['a missing file', { cash_pdf: undefined }, 'invalid_file'],
    ['a file that is no PDF', { income_pdf: btoa('hello world') }, 'invalid_file'],
    ['not base64', { income_pdf: '%PDF-1.4' }, 'invalid_file'],
    ['an oversized file', { income_pdf: 'A'.repeat(Math.ceil(MAX_PDF_BYTES / 3) * 4 + 4) }, 'too_large'],
  ])('refuses %s', (_, over, reason) => {
    expect(reasonOf(over)).toBe(reason);
  });

  it('limits the two files together, not each on its own', () => {
    expect(exceedsMonthlyTotal(MAX_PDF_BYTES - 1, 1)).toBe(false);
    expect(exceedsMonthlyTotal(MAX_PDF_BYTES - 1, 2)).toBe(true);
    // 2 MiB each: either would pass alone.
    const half = btoa('%PDF-'.padEnd(2 * 1024 * 1024, 'x'));
    expect(reasonOf({ income_pdf: half })).toBe('ok');
    expect(reasonOf({ income_pdf: half, cash_pdf: half })).toBe('too_large');
  });

  it('control: the address rule admits an ordinary address only', () => {
    expect(isSingleMailAddress('a.b+c@example.com')).toBe(true);
    expect(isSingleMailAddress(' a@example.com')).toBe(false);
    expect(isSingleMailAddress('a@example.com\n')).toBe(false);
  });
});

describe('what goes out', () => {
  it('names the two files on the server, in ASCII', () => {
    expect(monthlyFileNames('Müller Fahrdienst GmbH', '2026-11')).toEqual({
      income: 'Umsatzuebersicht_Mueller_Fahrdienst_GmbH_2026-11.pdf',
      cash: 'Kassenuebersicht_Mueller_Fahrdienst_GmbH_2026-11.pdf',
    });
  });

  it('puts the customer-chosen name on one line and cuts it', () => {
    expect(mailCompanyName(' Test\r\nBcc: x\t\u202eGmbH ')).toBe('Test Bcc: x GmbH');
    expect(mailCompanyName('x'.repeat(200))).toBe('x'.repeat(80));
    const mail = renderMonthlyDocumentsMail({ companyName: 'y'.repeat(200), month: '2026-11', appUrl: 'https://app.example.com' });
    expect(mail.subject).not.toContain('y'.repeat(81));
    expect(mail.text).not.toContain('y'.repeat(81));
    expect(mail.html).not.toContain('y'.repeat(81));
  });

  it('names company and month in the covering mail', () => {
    const mail = renderMonthlyDocumentsMail({ companyName: 'Test GmbH', month: '2026-11', appUrl: 'https://app.example.com' });
    expect(mail.subject).toBe('Monatsdokumente November 2026 – Test GmbH');
    expect(mail.text).toContain('Umsatzübersicht und die Kassenübersicht');
  });

  it('tells the owner who asked and what became of it', () => {
    const mail = renderMonthlyRequestNotification({
      companyName: 'Test GmbH', month: '2026-11', appUrl: 'https://app.example.com',
      requestedBy: 'chef@example.com', recipient: 'buero@example.com', sent: false,
    });
    expect(mail.subject).toBe('Dokumentanfrage fehlgeschlagen: Test GmbH, November 2026');
    expect(mail.text).toContain('Angefordert von: chef@example.com');
  });
});

describe('the status a screen shows', () => {
  const at = Date.parse('2026-12-15T10:00:00Z');
  it('reads an old sending row as unknown, never as sent', () => {
    expect(shownStatus('sending', '2026-12-15T09:59:00Z', at)).toBe('sending');
    expect(shownStatus('sending', '2026-12-15T09:50:00Z', at)).toBe('unknown');
    expect(shownStatus('sent', '2026-12-15T09:50:00Z', at)).toBe('sent');
    expect(shownStatus('odd', '2026-12-15T09:59:00Z', at)).toBe('unknown');
  });
});
