/**
 * Arrows written into the source (owner, 01.12.2026: "fix ALL the arrows").
 *
 * A Unicode arrow is never mirrored, so `{a} → {b}` built in code points from
 * the later value back to the earlier one on a right-to-left screen. This reads
 * every source file under `src/` with the TypeScript parser and looks only at
 * text that can reach a screen: string literals, template literals (each
 * part) and JSX text. Comments are not read. The dictionaries are left to
 * `i18n/arrows.test.ts`, and tests are not read.
 *
 * An arrow passes when the JSX element directly around it carries
 * `rtl:-scale-x-100` (a glyph drawn as an icon that mirrors), or when its file
 * is in ALLOWED with the exact number of such literals and the reason they
 * stay. Anything else follows the language: an icon with `rtl:-scale-x-100`,
 * `t('common.transition', { from, to })`, or `transitionArrow(language)` from
 * `src/i18n/index.ts` with each side isolated.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));

const HORIZONTAL_ARROW = /[←→↔⇐⇒⇔⟵-⟷➔➜-➞]/;
const MIRRORS = 'rtl:-scale-x-100';

export interface ArrowLiteral { line: number; text: string; mirrored: boolean }

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isJsxText(node)) return node.text;
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) return node.text;
  return null;
}

/** Whether the JSX element directly around `node` mirrors in a right-to-left page. */
function insideMirroredElement(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isJsxAttribute(at)) return false;
    if (ts.isJsxElement(at)) {
      const className = at.openingElement.attributes.properties
        .find(p => ts.isJsxAttribute(p) && p.name.getText() === 'className');
      return className?.getText().includes(MIRRORS) ?? false;
    }
  }
  return false;
}

/** Every literal of `source` that holds a horizontal arrow. */
export function arrowLiterals(fileName: string, source: string): ArrowLiteral[] {
  const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const found: ArrowLiteral[] = [];
  const visit = (node: ts.Node): void => {
    const text = literalText(node);
    if (text !== null && HORIZONTAL_ARROW.test(text)) {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
      found.push({ line, text: text.trim(), mirrored: insideMirroredElement(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

interface Allowed { file: string; count: number; reason: string }

const ALLOWED: Allowed[] = [
  {
    file: 'i18n/index.ts',
    count: 4,
    reason: 'transitionArrow() itself: its return type and its two answers',
  },
  {
    file: 'utils/monatsplanungPhase3.ts',
    count: 7,
    reason: 'engine German text (golden-mastered, audit and export data); a screen renders its messageKey, whose Arabic is ←, or does not show it',
  },
  {
    file: 'utils/historicalWorkingHoursCleanEngine.ts',
    count: 1,
    reason: 'engine German text of an export-readiness error (DURATION_CHANGED); the screen renders engine.hwh.export.durationChanged, whose Arabic is ←',
  },
  {
    file: 'utils/historicalWorkingHoursFahrtenbuchExport.ts',
    count: 2,
    reason: 'an export module: validation text of the Fahrtenbuch XLSX, German by rule',
  },
  {
    file: 'utils/planningQualityChecks.ts',
    count: 1,
    reason: 'fmtRideRange, a range of digits that reaches a screen only as an engine message value; translate() isolates a value holding an arrow in Arabic, so it is drawn as a left-to-right island',
  },
  {
    file: 'components/MonatsplanungAssignmentPreview.tsx',
    count: 5,
    reason: 'two date ranges inside a run led by the licence plate ("K-AB 123 · 01.12.→02.12."), which bidi draws as one left-to-right island (measured, 01.12.2026); one ↔, which is symmetric; the overlap text put on the clipboard; and the Konflikte sheet of the run export, German by rule',
  },
  {
    file: 'components/MonatsplanungStundennachweisPreview.tsx',
    count: 1,
    reason: 'the Prüf-Export XLSX row "Mindest-Schichtdauer angewendet", German by rule',
  },
  {
    file: 'components/HistoricalWorkingHoursWizard.tsx',
    count: 7,
    reason: '↔ between two overlapping rides: symmetric, it reads the same in either direction',
  },
];

const DICTIONARIES = new Set(['i18n/de.ts', 'i18n/en.ts', 'i18n/ar.ts']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

let scanned: Map<string, ArrowLiteral[]> | undefined;

/** The arrows of every source file that no mirroring element accepts, read once per run. */
function scanSources(): Map<string, ArrowLiteral[]> {
  if (scanned) return scanned;
  const byFile = new Map<string, ArrowLiteral[]>();
  for (const full of sourceFiles(SRC)) {
    const rel = path.relative(SRC, full).split(path.sep).join('/');
    if (DICTIONARIES.has(rel)) continue;
    const loose = arrowLiterals(rel, readFileSync(full, 'utf8')).filter(a => !a.mirrored);
    if (loose.length > 0) byFile.set(rel, loose);
  }
  scanned = byFile;
  return byFile;
}

describe('arrows written into the source', () => {
  it('control: an arrow in JSX text or a template literal is found, one in a comment is not', () => {
    const source = [
      '// a → b in a comment',
      '/* c ← d */',
      'const label = `${from} → ${to}`;',
      'export const Back = () => <span>← Zurück</span>;',
    ].join('\n');
    expect(arrowLiterals('sample.tsx', source).map(a => [a.line, a.mirrored])).toEqual([[3, false], [4, false]]);
  });

  it('control: an arrow is accepted only directly inside an element that mirrors', () => {
    const source = [
      'export const A = () => <span className="inline-block rtl:-scale-x-100">←</span>;',
      'export const B = () => <button className={cn("px-3", "rtl:-scale-x-100")}>→</button>;',
      'export const C = () => <span className="rtl:-scale-x-100"><b className="font-bold">→</b></span>;',
      'export const D = () => <span title="a → b" className="rtl:-scale-x-100" />;',
    ].join('\n');
    expect(arrowLiterals('sample.tsx', source).map(a => [a.line, a.mirrored])).toEqual([
      [1, true], [2, true], [3, false], [4, false],
    ]);
  });

  it('has no arrow outside a mirroring element and outside the allow-list', () => {
    const offenders: string[] = [];
    for (const [file, loose] of scanSources()) {
      if (ALLOWED.some(a => a.file === file)) continue;
      offenders.push(...loose.map(a => `${file}:${a.line} ${JSON.stringify(a.text)}`));
    }
    expect(offenders).toEqual([]);
  });

  it('holds each allow-listed file to its exact count', () => {
    const found = scanSources();
    for (const entry of ALLOWED) {
      const loose = found.get(entry.file) ?? [];
      expect(loose.length, `${entry.file}: ${entry.reason}\n${loose.map(a => `${a.line} ${a.text}`).join('\n')}`)
        .toBe(entry.count);
    }
  });
});
