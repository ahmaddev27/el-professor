import { describe, expect, it } from 'vitest';
import { ar } from '../i18n/ar';
import { de } from '../i18n/de';
import { en } from '../i18n/en';
import { translate } from '../i18n';
import { exportFailureMessage } from './exportFailureMessage';
import { ExportServiceError, fetchWorkbook, type ExportFailureDetail, type ExportFailureKind } from './exportService';
import type { StyledWorkbookPayload, WorkbookPayload } from './workbookContract';

const german = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('de', key, vars);
const english = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('en', key, vars);
const arabic = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate('ar', key, vars);

const KINDS: ExportFailureKind[] = ['unreachable', 'timeout', 'busy', 'rate_limited', 'unauthorized', 'too_large', 'rejected', 'server'];

/** The reason key a rejection speaks, read through a `t` that answers keys. */
function reasonOf(detail: ExportFailureDetail): string {
  return exportFailureMessage(
    new ExportServiceError('rejected', detail),
    (key, vars) => (vars?.reason ? String(vars.reason) : key),
  );
}

const PLAIN: WorkbookPayload = { version: 1, sheets: [{ name: 'A', rows: [['x']] }] };
const STYLED: StyledWorkbookPayload = {
  version: 2,
  pageLabel: 'Seite {page} von {pages}',
  sheets: [{ name: 'A', layout: 'table', title: 'Liste', columns: [{ header: 'Spalte', kind: 'text' }], rows: [['x']] }],
};

/**
 * Sends the payload to what the version 1 service on `main` answers after a
 * rollback: it checks its keys before its version, so it refuses a version 2
 * payload 422 `invalid_payload`, with a request id and no sheet, row or column.
 */
async function refusedByVersion1Service(payload: WorkbookPayload | StyledWorkbookPayload): Promise<ExportServiceError> {
  const version1Service = (async () => new Response(
    JSON.stringify({ error: { code: 'invalid_payload', request_id: '0f3a9c' } }),
    { status: 422, headers: { 'Content-Type': 'application/json', 'X-Request-Id': '0f3a9c', 'Cache-Control': 'no-store' } },
  )) as unknown as typeof fetch;
  try {
    await fetchWorkbook(payload, {
      fetchImpl: version1Service,
      baseUrl: 'https://api.example.test',
      getAccessToken: async () => 'tok',
      refreshSession: async () => false,
    });
  } catch (error) {
    expect(error).toBeInstanceOf(ExportServiceError);
    return error as ExportServiceError;
  }
  throw new Error('expected the export to be refused');
}

describe('exportFailureMessage', () => {
  it('every kind of failure has a sentence, and every sentence says that no file was created', () => {
    for (const kind of KINDS) {
      const error = new ExportServiceError(kind, { code: 'illegal_character', sheet: 'S', row: 2, column: 3, requestId: 'r', retryAfterSeconds: 9 });
      for (const t of [german, english]) {
        const message = exportFailureMessage(error, t);
        expect(message, kind).not.toMatch(/^export\./);
        expect(message, kind).toMatch(/keine Datei|No file/);
      }
    }
  });

  it('names the sheet, row and column of a rejected cell', () => {
    const error = new ExportServiceError('rejected', { code: 'illegal_character', sheet: 'Belege', row: 12, column: 4 });
    const message = exportFailureMessage(error, german);
    expect(message).toContain('Belege');
    expect(message).toContain('Zeile 12');
    expect(message).toContain('Spalte 4');
    expect(message).toContain('Steuerzeichen');
  });

  it('tells a tab that is ahead of the service to reload', () => {
    const message = exportFailureMessage(
      new ExportServiceError('rejected', { code: 'unsupported_version' }),
      key => key,
    );
    expect(message).toContain('export.error.rejected');
    expect(reasonOf({ code: 'unsupported_version' })).toBe('export.reason.unreadableRequest');
    expect(reasonOf({ code: 'unsupported_version', requestBeyondVersion1: true })).toBe('export.reason.unreadableRequest');
  });

  it('reads invalid_payload as a stale page only when the request carried what a version 1 service cannot read', () => {
    expect(reasonOf({ code: 'invalid_payload', requestBeyondVersion1: true })).toBe('export.reason.unreadableRequest');
    expect(reasonOf({ code: 'invalid_payload' })).toBe('export.reason.other');
    // The mark changes no other code: a cell the service refused is still named as that cell.
    expect(reasonOf({ code: 'illegal_character', requestBeyondVersion1: true })).toBe('export.reason.illegal_character');
  });

  describe('after a rollback to the version 1 service', () => {
    it('a tab still on the new bundle is told the request could not be read and to reload, in every language', async () => {
      const error = await refusedByVersion1Service(STYLED);
      expect(exportFailureMessage(error, german)).toBe(
        'Die Daten können nicht in eine Excel-Datei geschrieben werden: der Export-Dienst kann die Anfrage dieser Seite nicht lesen, '
        + 'womöglich ist die Seite veraltet; bitte laden Sie die Seite neu und versuchen Sie es erneut. Es wurde keine Datei erstellt.',
      );
      expect(exportFailureMessage(error, german)).not.toContain('ungültiger Inhalt');
      expect(exportFailureMessage(error, english)).toContain('please reload the page and try again');
      expect(exportFailureMessage(error, english)).not.toContain('invalid content');
      expect(exportFailureMessage(error, arabic)).toContain('يُرجى إعادة تحميل الصفحة');
      expect(exportFailureMessage(error, arabic)).not.toContain('محتوى غير صالح');
    });

    it('a version 1 payload refused the same way keeps the general reason', async () => {
      const error = await refusedByVersion1Service(PLAIN);
      expect(exportFailureMessage(error, german)).toBe(
        'Die Daten können nicht in eine Excel-Datei geschrieben werden: ungültiger Inhalt. Es wurde keine Datei erstellt.',
      );
      expect(exportFailureMessage(error, english)).toBe('The data cannot be written to an Excel file: invalid content. No file was created.');
    });
  });

  it('falls back to a general reason for a code it does not know', () => {
    const error = new ExportServiceError('rejected', { code: 'something_new' });
    expect(exportFailureMessage(error, german)).toContain('ungültiger Inhalt');
  });

  it('puts the request id in a server error so support can find it', () => {
    expect(exportFailureMessage(new ExportServiceError('server', { requestId: 'deadbeef' }), german)).toContain('deadbeef');
    expect(exportFailureMessage(new ExportServiceError('server'), german)).not.toContain('{');
  });

  it('tells a rate-limited user how long to wait when it knows', () => {
    expect(exportFailureMessage(new ExportServiceError('rate_limited', { retryAfterSeconds: 14 }), german)).toContain('14 Sekunden');
    expect(exportFailureMessage(new ExportServiceError('rate_limited'), german)).not.toContain('{');
  });

  it('a failure that is not the service (a payload bug) still says no file was created', () => {
    expect(exportFailureMessage(new Error('boom'), german)).toContain('keine Datei');
  });

  it('every dynamic rejection reason exists in all three dictionaries', () => {
    for (const code of ['illegal_character', 'cell_too_long', 'invalid_sheet_name', 'too_many_cells', 'too_many_rows', 'too_many_columns', 'unreadableRequest', 'other']) {
      expect(de, code).toHaveProperty(`export.reason.${code}`);
      expect(en, code).toHaveProperty(`export.reason.${code}`);
      expect(ar, code).toHaveProperty(`export.reason.${code}`);
    }
  });

  it('carries the placeholders of the German sentence into the English one', () => {
    for (const key of ['export.error.rateLimited', 'export.error.rejectedAt', 'export.error.server', 'export.error.rejected'] as const) {
      const vars = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
      expect(vars(en[key] ?? ''), key).toEqual(vars(de[key]));
    }
  });
});
