/**
 * The `stundennachweis` kind of `send-document`, without Deno: what a request
 * may name, which rows it may send, how big it may get, and what the covering
 * mail says. Invented company and driver names only.
 */
import { describe, it, expect } from 'vitest';
import {
  parseStundennachweisRequest,
  checkSheets,
  storagePathProblem,
  exceedsAttachmentLimit,
  monthLabelDe,
  attachmentFileNames,
  bytesToBase64,
  renderStundennachweisMail,
  pdfIsCurrent,
  mailedSinceSaved,
  PDF_FRESHNESS_TOLERANCE_MS,
  recentlyMailed,
  maskAddress,
  claimableFilter,
  restoreGroups,
  mayStartAnotherSend,
  sendVerdict,
  SEND_PHASE_BUDGET_MS,
  type DeliveryResult,
  RESEND_GUARD_MS,
  MAX_SHEETS_PER_REQUEST,
  MAX_TOTAL_PDF_BYTES,
  STUNDENNACHWEIS_BUCKET,
  type SavedSheetRow,
} from './send-document-core.ts';

const COMPANY = 'c0000000-0000-4000-8000-00000000000a';
const OTHER = 'c0000000-0000-4000-8000-00000000000b';
const id = (n: number) => `51000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const row = (n: number, over: Partial<SavedSheetRow> = {}): SavedSheetRow => ({
  id: id(n),
  company_id: COMPANY,
  driver_id: `d0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  driver_name: `Testfahrer ${n}`,
  month: 11,
  year: 2026,
  pdf_storage_path: `${COMPANY}/2026/11/d0000000-0000-4000-8000-${String(n).padStart(12, '0')}.pdf`,
  generation_source: 'monatsplanung',
  generated_at: '2026-12-01T09:00:00.000Z',
  updated_at: '2026-12-01T09:00:00.001Z',
  mailed_at: null,
  ...over,
});

describe('parseStundennachweisRequest', () => {
  it('defaults to a preview, so a body that forgets the mode mails nobody', () => {
    expect(parseStundennachweisRequest({ record_ids: [id(1)] }))
      .toEqual({ ok: true, value: { recordIds: [id(1)], mode: 'preview' } });
    expect(parseStundennachweisRequest({ record_ids: [id(1)], mode: 'send' }))
      .toEqual({ ok: true, value: { recordIds: [id(1)], mode: 'send' } });
  });

  it('folds case and drops duplicates', () => {
    const upper = id(1).toUpperCase();
    expect(parseStundennachweisRequest({ record_ids: [upper, id(1), ` ${id(2)} `] }))
      .toEqual({ ok: true, value: { recordIds: [id(1), id(2)], mode: 'preview' } });
  });

  it.each([
    ['no body', null],
    ['an array', [id(1)]],
    ['no ids', {}],
    ['an empty list', { record_ids: [] }],
    ['a non-uuid', { record_ids: ['../../etc/passwd'] }],
    ['a number', { record_ids: [42] }],
    ['an unknown mode', { record_ids: [id(1)], mode: 'blast' }],
  ])('refuses %s as invalid_request', (_label, body) => {
    expect(parseStundennachweisRequest(body)).toEqual({ ok: false, reason: 'invalid_request' });
  });

  it('takes no address: a recipient in the body is not read', () => {
    const parsed = parseStundennachweisRequest({ record_ids: [id(1)], to: 'someone@example.com', recipients: ['x@example.com'] });
    expect(parsed).toEqual({ ok: true, value: { recordIds: [id(1)], mode: 'preview' } });
  });

  it('caps the number of sheets', () => {
    const many = Array.from({ length: MAX_SHEETS_PER_REQUEST }, (_, i) => id(i + 1));
    expect(parseStundennachweisRequest({ record_ids: many }).ok).toBe(true);
    expect(parseStundennachweisRequest({ record_ids: [...many, id(9999)] }))
      .toEqual({ ok: false, reason: 'too_many_sheets' });
  });
});

describe('storagePathProblem', () => {
  it('accepts the path the save writes', () => {
    expect(storagePathProblem(`${COMPANY}/2026/11/d0000000-0000-4000-8000-000000000001.pdf`, COMPANY)).toBeNull();
  });

  it.each([
    ['another company\'s folder', `${OTHER}/2026/11/x.pdf`, 'other_folder'],
    ['a prefix that only looks like the company', `${COMPANY}x/2026/11/x.pdf`, 'other_folder'],
    ['a walk upwards', `${COMPANY}/../${OTHER}/x.pdf`, 'segment'],
    ['an empty segment', `${COMPANY}//x.pdf`, 'segment'],
    ['a backslash', `${COMPANY}/2026\\x.pdf`, 'character'],
    ['a control character', `${COMPANY}/2026/x\u0000.pdf`, 'character'],
    ['not a pdf', `${COMPANY}/2026/11/x.png`, 'not_pdf'],
    ['blank', '', 'blank'],
    ['padded', ` ${COMPANY}/2026/11/x.pdf`, 'blank'],
  ])('refuses %s', (_label, path, problem) => {
    expect(storagePathProblem(path, COMPANY)).toBe(problem);
  });
});

describe('checkSheets', () => {
  it('returns the sheets sorted by driver, with the month and the count already mailed', () => {
    const rows = [row(2, { driver_name: 'Zora Beispiel', mailed_at: '2026-12-01T10:00:00Z' }), row(1, { driver_name: 'Anton Muster' })];
    const result = checkSheets(rows, [id(2), id(1)], COMPANY);
    expect(result).toEqual({
      ok: true,
      month: 11,
      year: 2026,
      alreadyMailed: 1,
      sheets: [
        { id: id(1), driverName: 'Anton Muster', storagePath: rows[1].pdf_storage_path },
        { id: id(2), driverName: 'Zora Beispiel', storagePath: rows[0].pdf_storage_path },
      ],
    });
  });

  it('treats a row of another company as not found, even when the query returned it', () => {
    const rows = [row(1), row(2, { company_id: OTHER, pdf_storage_path: `${OTHER}/2026/11/x.pdf` })];
    expect(checkSheets(rows, [id(1), id(2)], COMPANY)).toEqual({ ok: false, reason: 'sheet_not_found' });
  });

  it('refuses an id the query did not return', () => {
    expect(checkSheets([row(1)], [id(1), id(3)], COMPANY)).toEqual({ ok: false, reason: 'sheet_not_found' });
  });

  it('refuses two months in one request', () => {
    expect(checkSheets([row(1), row(2, { month: 10 })], [id(1), id(2)], COMPANY))
      .toEqual({ ok: false, reason: 'mixed_months' });
    expect(checkSheets([row(1), row(2, { year: 2025 })], [id(1), id(2)], COMPANY))
      .toEqual({ ok: false, reason: 'mixed_months' });
  });

  it('names the drivers whose sheet has no stored PDF', () => {
    const rows = [row(1, { pdf_storage_path: null, driver_name: 'Anton Muster' }), row(2), row(3, { pdf_storage_path: '' })];
    expect(checkSheets(rows, [id(1), id(2), id(3)], COMPANY))
      .toEqual({ ok: false, reason: 'sheet_without_pdf', driverNames: ['Anton Muster', 'Testfahrer 3'] });
  });

  it('sends only the Monatsplanung save\'s sheets', () => {
    const rows = [row(1), row(2, { generation_source: null, driver_name: 'Zora Beispiel' }), row(3, { generation_source: 'stundennachweis' })];
    expect(checkSheets(rows, [id(1), id(2), id(3)], COMPANY))
      .toEqual({ ok: false, reason: 'sheet_not_from_monatsplanung', driverNames: ['Zora Beispiel', 'Testfahrer 3'] });
  });

  it('refuses a sheet whose row was saved again after its PDF was made', () => {
    // The Stundennachweis page's save moves updated_at and rows_json, never generated_at or the PDF.
    const rows = [row(1), row(2, { updated_at: '2026-12-03T14:00:00.000Z' }), row(3, { generated_at: null })];
    expect(checkSheets(rows, [id(1), id(2), id(3)], COMPANY))
      .toEqual({ ok: false, reason: 'sheet_changed_after_pdf', driverNames: ['Testfahrer 2', 'Testfahrer 3'] });
  });

  it('refuses a stored path outside the company\'s folder', () => {
    const rows = [row(1, { pdf_storage_path: `${OTHER}/2026/11/x.pdf` })];
    expect(checkSheets(rows, [id(1)], COMPANY)).toEqual({ ok: false, reason: 'pdf_path_invalid' });
  });
});

describe('pdfIsCurrent and mailedSinceSaved', () => {
  const generated = '2026-12-01T09:00:00.000Z';
  const plus = (ms: number) => new Date(Date.parse(generated) + ms).toISOString();

  it('holds a row written within the tolerance of its PDF, and not one written later', () => {
    expect(pdfIsCurrent({ generated_at: generated, updated_at: plus(PDF_FRESHNESS_TOLERANCE_MS) })).toBe(true);
    expect(pdfIsCurrent({ generated_at: generated, updated_at: plus(PDF_FRESHNESS_TOLERANCE_MS + 1) })).toBe(false);
    expect(pdfIsCurrent({ generated_at: null, updated_at: generated })).toBe(false);
    expect(pdfIsCurrent({ generated_at: 'not a date', updated_at: generated })).toBe(false);
  });

  it('counts a mail only when it is newer than the save', () => {
    expect(mailedSinceSaved({ generated_at: generated, mailed_at: plus(1) })).toBe(true);
    expect(mailedSinceSaved({ generated_at: generated, mailed_at: plus(-1) })).toBe(false);
    expect(mailedSinceSaved({ generated_at: generated, mailed_at: null })).toBe(false);
  });
});

describe('the attachment limit', () => {
  it('is 3 MiB, inclusive (the arithmetic is in the constant\'s comment)', () => {
    expect(MAX_TOTAL_PDF_BYTES).toBe(3 * 1024 * 1024);
    expect(exceedsAttachmentLimit(MAX_TOTAL_PDF_BYTES)).toBe(false);
    expect(exceedsAttachmentLimit(MAX_TOTAL_PDF_BYTES + 1)).toBe(true);
  });

  it('reads from the bucket the save writes to', () => {
    expect(STUNDENNACHWEIS_BUCKET).toBe('stundennachweise-pdfs');
  });
});

describe('monthLabelDe', () => {
  it('names the month in German', () => {
    expect(monthLabelDe(3, 2026)).toBe('März 2026');
    expect(monthLabelDe(12, 2026)).toBe('Dezember 2026');
  });

  it('refuses a month out of range', () => {
    expect(() => monthLabelDe(0, 2026)).toThrow();
    expect(() => monthLabelDe(13, 2026)).toThrow();
  });
});

describe('attachmentFileNames', () => {
  it('spells German letters out and keeps one file per driver', () => {
    expect(attachmentFileNames(['Jörg Müßig', 'Ana-Maria Peña', 'Testfahrer 1', 'Testfahrer 1', ''], 11, 2026)).toEqual([
      'Stundennachweis_2026-11_Joerg_Muessig.pdf',
      'Stundennachweis_2026-11_Ana-Maria_Pena.pdf',
      'Stundennachweis_2026-11_Testfahrer_1.pdf',
      'Stundennachweis_2026-11_Testfahrer_1_2.pdf',
      'Stundennachweis_2026-11_Fahrer.pdf',
    ]);
  });

  it('cannot be steered into a path', () => {
    const [name] = attachmentFileNames(['../../x/"y"\r\nBcc: z'], 1, 2026);
    expect(name).toMatch(/^Stundennachweis_2026-01_[A-Za-z0-9_-]+\.pdf$/);
  });
});

describe('bytesToBase64', () => {
  it('matches the platform encoder past one chunk', () => {
    const bytes = new Uint8Array(0x8000 * 2 + 17).map((_, i) => (i * 31) & 0xff);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
  });
});

describe('renderStundennachweisMail', () => {
  const mail = renderStundennachweisMail({
    companyName: 'Muster Taxi GmbH',
    month: 11,
    year: 2026,
    driverNames: ['Anton Muster', 'Zora Beispiel'],
    appUrl: 'https://app.elprofessor.eu',
  });

  it('names the month and the company in the subject', () => {
    expect(mail.subject).toBe('Stundennachweise November 2026 – Muster Taxi GmbH');
  });

  it('lists the drivers and the number of sheets', () => {
    expect(mail.text).toContain('2 Stundennachweise für November 2026 von Muster Taxi GmbH');
    expect(mail.text).toContain('- Anton Muster');
    expect(mail.text).toContain('- Zora Beispiel');
    expect(mail.html).toContain('<li>Anton Muster</li>');
  });

  it('says one sheet in the singular', () => {
    const one = renderStundennachweisMail({
      companyName: 'Muster Taxi GmbH', month: 11, year: 2026, driverNames: ['Anton Muster'], appUrl: 'https://app.elprofessor.eu',
    });
    expect(one.text).toContain('1 Stundennachweis für November 2026');
  });

  it('carries no figure: no amount, no hours, no time', () => {
    for (const part of [mail.subject, mail.text]) {
      expect(part).not.toMatch(/€|EUR|Std|Stunden\b|\d+,\d{2}|\d{1,2}:\d{2}/);
    }
    // Apart from the year and the sheet count, no digit at all in the text body.
    expect(mail.text.replace(/2026/g, '').replace(/\b2 Stundennachweise/, '')).not.toMatch(/\d/);
  });

  it('escapes a stored name and keeps it on one line', () => {
    const hostile = renderStundennachweisMail({
      companyName: 'Muster\r\nBcc: x@example.com',
      month: 11,
      year: 2026,
      driverNames: ['<script>alert(1)</script>', 'Zeile\nzwei'],
      appUrl: 'https://app.elprofessor.eu',
    });
    expect(hostile.subject).toBe('Stundennachweise November 2026 – Muster Bcc: x@example.com');
    expect(hostile.subject).not.toMatch(/[\r\n]/);
    expect(hostile.html).not.toContain('<script>');
    expect(hostile.html).toContain('&lt;script&gt;');
    expect(hostile.text).toContain('- Zeile zwei');
  });

  it('refuses an application address that is not an origin', () => {
    expect(() => renderStundennachweisMail({
      companyName: 'Muster Taxi GmbH', month: 11, year: 2026, driverNames: ['A'], appUrl: 'javascript:alert(1)',
    })).toThrow();
  });
});

describe('recentlyMailed', () => {
  const now = Date.parse('2026-12-06T10:00:00.000Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it('holds back a sheet mailed inside the guard, and lets one outside it go', () => {
    expect(recentlyMailed([{ mailed_at: ago(RESEND_GUARD_MS - 1) }], now)).toBe(true);
    expect(recentlyMailed([{ mailed_at: ago(RESEND_GUARD_MS) }], now)).toBe(false);
    expect(recentlyMailed([{ mailed_at: null }, { mailed_at: undefined }], now)).toBe(false);
    expect(recentlyMailed([{ mailed_at: null }, { mailed_at: ago(1_000) }], now)).toBe(true);
  });

  it('ignores a time in the future and an unreadable one', () => {
    expect(recentlyMailed([{ mailed_at: new Date(now + 60_000).toISOString() }], now)).toBe(false);
    expect(recentlyMailed([{ mailed_at: 'gestern' }], now)).toBe(false);
  });
});

describe('maskAddress', () => {
  it('keeps the first character and the domain only', () => {
    expect(maskAddress('verwaltung@example.com')).toBe('v***@example.com');
    expect(maskAddress('a@example.com')).toBe('a***@example.com');
  });

  it('never echoes something that is not an address', () => {
    expect(maskAddress('@example.com')).toBe('***');
    expect(maskAddress('kein-at')).toBe('***');
  });
});

describe('the claim before the send', () => {
  const now = Date.parse('2026-12-06T10:00:00.000Z');

  it('takes a sheet never mailed or mailed at least the guard ago, with the time quoted', () => {
    expect(claimableFilter(now)).toBe('mailed_at.is.null,mailed_at.lt."2026-12-06T09:58:00.000Z"');
    expect(Date.parse('2026-12-06T09:58:00.000Z')).toBe(now - RESEND_GUARD_MS);
  });

  it('agrees with the cheap pre-check at the edge of the guard', () => {
    // mailed exactly RESEND_GUARD_MS ago: the pre-check lets it go, and the
    // claim's `lt` on the same instant does not take it. The claim is the one
    // that holds; it errs towards not mailing twice.
    const edge = new Date(now - RESEND_GUARD_MS).toISOString();
    expect(recentlyMailed([{ mailed_at: edge }], now)).toBe(false);
    expect(claimableFilter(now)).toContain(`lt."${edge}"`);
  });
});

describe('restoreGroups', () => {
  const rows: Pick<SavedSheetRow, 'id' | 'mailed_at' | 'mailed_recipient_count'>[] = [
    { id: 'a', mailed_at: null, mailed_recipient_count: null },
    { id: 'b', mailed_at: '2026-11-02T08:00:00+00:00', mailed_recipient_count: 2 },
    { id: 'c', mailed_at: null, mailed_recipient_count: null },
    { id: 'd', mailed_at: '2026-11-02T08:00:00+00:00', mailed_recipient_count: 2 },
    { id: 'e', mailed_at: '2026-11-02T08:00:00+00:00', mailed_recipient_count: 1 },
    { id: 'f' },
  ];

  it('puts each claimed sheet back to the pair it held, one group per pair', () => {
    expect(restoreGroups(rows, ['a', 'b', 'c', 'd', 'e', 'f'])).toEqual([
      { mailedAt: null, recipientCount: null, ids: ['a', 'c', 'f'] },
      { mailedAt: '2026-11-02T08:00:00+00:00', recipientCount: 2, ids: ['b', 'd'] },
      { mailedAt: '2026-11-02T08:00:00+00:00', recipientCount: 1, ids: ['e'] },
    ]);
  });

  it('touches only the sheets this request claimed', () => {
    expect(restoreGroups(rows, ['b'])).toEqual([
      { mailedAt: '2026-11-02T08:00:00+00:00', recipientCount: 2, ids: ['b'] },
    ]);
    expect(restoreGroups(rows, [])).toEqual([]);
  });

  it('leaves out a claimed id it never read, so that claim stays rather than being cleared', () => {
    expect(restoreGroups(rows, ['zz'])).toEqual([]);
  });
});

describe('sendVerdict', () => {
  const d = (to: string): DeliveryResult => ({ to, outcome: 'delivered' });
  const f = (to: string): DeliveryResult => ({ to, outcome: 'failed' });

  it('is a success only when every administrator got the mail', () => {
    expect(sendVerdict([d('a'), d('b')])).toEqual({ ok: true, status: 200 });
  });

  it('calls some delivered a partial delivery, and none a failed send', () => {
    expect(sendVerdict([d('a'), f('b')])).toEqual({ ok: false, status: 200, reason: 'partial_delivery' });
    expect(sendVerdict([f('a'), d('b')])).toEqual({ ok: false, status: 200, reason: 'partial_delivery' });
    expect(sendVerdict([f('a'), f('b')])).toEqual({ ok: false, status: 502, reason: 'send_failed' });
  });

  it('never calls an empty list a success', () => {
    expect(sendVerdict([])).toEqual({ ok: false, status: 502, reason: 'send_failed' });
  });
});

describe('mayStartAnotherSend', () => {
  it('starts no mail once the budget since the request began is spent', () => {
    const start = Date.parse('2026-12-06T10:00:00.000Z');
    expect(mayStartAnotherSend(start, start)).toBe(true);
    expect(mayStartAnotherSend(start, start + SEND_PHASE_BUDGET_MS - 1)).toBe(true);
    expect(mayStartAnotherSend(start, start + SEND_PHASE_BUDGET_MS)).toBe(false);
  });

  it('leaves room inside the worker\'s 60 s for one last 10 s mail and the put-back', () => {
    expect(SEND_PHASE_BUDGET_MS + 10_000).toBeLessThanOrEqual(60_000 - 5_000);
  });
});
