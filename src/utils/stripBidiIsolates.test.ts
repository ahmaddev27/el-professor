import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { translate, type Language } from '../i18n';
import { stripBidiIsolates } from './stripBidiIsolates';

/**
 * The Konflikte sheet's free-text column (`MonatsplanungAssignmentPreview`,
 * `issue.details`) is the sentence the screen shows, built from two `t(...)`
 * calls. In Arabic those wrap their values in isolates; the workbook must not
 * carry them and the screen must keep them.
 */
const ISOLATE = /[⁦-⁩]/;

/** The detail line exactly as the component builds it (vehicle switch too short). */
function detail(language: Language): string {
  const t = (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) => translate(language, key, vars);
  return `Muster Fahrer · ${t('common.transition', { from: 'AB-CD 123', to: 'EF-GH 456' })} · ${t('mp.quality.switchDetail', {
    end: '01.12.2026 23:50',
    start: '02.12.2026 00:09',
    gap: '19,0',
  })}`;
}

describe('stripBidiIsolates', () => {
  it('removes every isolate control from an Arabic conflict sentence and keeps the screen string', () => {
    const screen = detail('ar');
    expect(screen).toMatch(ISOLATE); // the screen keeps its isolates
    const cell = stripBidiIsolates(screen);
    expect(cell).not.toMatch(ISOLATE);
    expect(cell).toContain('AB-CD 123');
    expect(cell).toContain('01.12.2026 23:50');
    expect(cell).toContain('←');
  });

  it('control: without the strip the Arabic sentence reaches the cell with isolates in it', () => {
    expect(detail('ar')).toMatch(ISOLATE);
  });

  it('leaves German and English byte-identical', () => {
    for (const language of ['de', 'en'] as const) {
      const text = detail(language);
      expect(stripBidiIsolates(text)).toBe(text);
    }
  });

  it('removes LRI, RLI, FSI and PDI and nothing next to them', () => {
    expect(stripBidiIsolates('a⁦b⁧c⁨d⁩e')).toBe('abcde');
    expect(stripBidiIsolates('a‎b‪c')).toBe('a‎b‪c');
  });
});

describe('the Konflikte export', () => {
  it('control: strips the free-text detail where it builds the row, and nowhere in the dictionaries', () => {
    const source = readFileSync('src/components/MonatsplanungAssignmentPreview.tsx', 'utf8');
    expect(source).toContain('stripBidiIsolates(d)]);');
    for (const file of ['src/i18n/index.ts', 'src/i18n/ar.ts']) {
      expect(readFileSync(file, 'utf8')).not.toContain('stripBidiIsolates');
    }
  });
});
