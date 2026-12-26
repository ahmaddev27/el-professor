/**
 * The root `CLAUDE.md` is read into every Claude Code session, and read again after every compaction. By
 * 26.12.2026 it had grown to 285 KB, so a session spent its context on the instructions and compacted every few
 * replies. The root now holds what every change needs, and the detail of each area is in
 * `.claude/rules/<topic>.md`, which loads only when a session opens a file its `paths:` name.
 *
 * Nobody sees it when that stops working, which is why it is tested:
 *
 *  - the root grows back, one paragraph per change;
 *  - a topic file whose frontmatter Claude Code cannot parse has no `paths:` as far as it knows, and loads into
 *    every session;
 *  - a pattern that matches no file never loads its rules, and one that is too wide loads them everywhere;
 *  - a topic file the root's table does not name is not found by a session that edits in a sibling worktree,
 *    where the `paths:` do not apply and the table is the only pointer.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOPICS = '.claude/rules';

/** The length Claude Code's documentation asks for in a file that loads into every session. */
const ROOT_MAX_LINES = 200;
/** Lines here are long, so the lines alone would allow the old file back. */
const ROOT_MAX_CHARS = 20_000;
/** Where Claude Code starts to warn about a single file. */
const TOPIC_MAX_CHARS = 40_000;
/** All the topic files that opening one source file may load together. */
const LOAD_MAX_CHARS = 80_000;

/** Directories that hold nothing of ours, by name or by path. */
const SKIPPED = new Set(['node_modules', '.git', 'dist', '.worktrees', '.claude/worktrees']);

const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8').replace(/\r/g, '');

function filesUnder(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const file = dir ? `${dir}/${entry.name}` : entry.name;
    if (!entry.isDirectory()) return [file];
    return SKIPPED.has(entry.name) || SKIPPED.has(file) ? [] : filesUnder(file);
  });
}

/**
 * The patterns of a topic file, or null when its frontmatter is not exactly a `paths:` list of double-quoted
 * strings. Stricter than YAML on purpose: an unquoted pattern may start with `*` or `{`, which YAML reads as an
 * alias or a mapping.
 */
function patternsOf(text: string): string[] | null {
  const frontmatter = /^---\npaths:\n((?: {2}- "[^"\\\n]+"\n)+)---\n/.exec(text);
  return frontmatter && Array.from(frontmatter[1].matchAll(/"([^"]+)"/g), match => match[1]);
}

const GLOB_TOKENS: Record<string, string> = {
  '**/': '(?:.*/)?',
  '**': '.*',
  '*': '[^/]*',
  '?': '[^/]',
  '{': '(?:',
  '}': ')',
  ',': '|',
};

/** A pattern as Claude Code reads it: from the repository root, or at any depth when it names no directory. */
function globToRegExp(glob: string): RegExp {
  const fromRoot = glob.includes('/') ? glob : `**/${glob}`;
  const escaped = fromRoot.replace(/[.+^$()|[\]\\]/g, char => `\\${char}`);
  return new RegExp(`^${escaped.replace(/\*\*\/|\*\*|[*?{},]/g, token => GLOB_TOKENS[token])}$`);
}

const topicFiles = readdirSync(path.join(ROOT, TOPICS)).sort();
const topics = topicFiles.map(name => {
  const text = read(`${TOPICS}/${name}`);
  return { name, text, patterns: patternsOf(text) };
});

describe('the root CLAUDE.md', () => {
  const root = read('CLAUDE.md');

  it('stays short enough to load into every session', () => {
    expect(root.split('\n').length, 'lines: move the detail into its topic file').toBeLessThanOrEqual(ROOT_MAX_LINES);
    expect(root.length, 'characters: move the detail into its topic file').toBeLessThanOrEqual(ROOT_MAX_CHARS);
  });

  it('names every topic file once, and no other', () => {
    const named = Array.from(root.matchAll(/^\| .+ \| `([\w-]+\.md)` \|$/gm), match => match[1]);
    expect(named.sort()).toEqual(topicFiles);
  });
});

describe('the topic files', () => {
  it('each open with a paths list Claude Code can parse', () => {
    expect(topics.filter(topic => topic.patterns === null).map(topic => topic.name)).toEqual([]);
  });

  it('each stay under the size Claude Code warns about', () => {
    expect(topics.filter(topic => topic.text.length > TOPIC_MAX_CHARS).map(topic => topic.name)).toEqual([]);
  });

  it('name only patterns that match a file, and never load too much for one file', () => {
    const files = filesUnder('');
    const loadedFor = new Map<string, number>();
    const matchNothing: string[] = [];

    for (const { name, text, patterns } of topics) {
      const matched = new Set<string>();
      for (const pattern of patterns ?? []) {
        const expression = globToRegExp(pattern);
        const hits = files.filter(file => expression.test(file));
        if (hits.length === 0) matchNothing.push(`${name}: ${pattern}`);
        hits.forEach(file => matched.add(file));
      }
      matched.forEach(file => loadedFor.set(file, (loadedFor.get(file) ?? 0) + text.length));
    }

    expect(matchNothing).toEqual([]);
    expect([...loadedFor].filter(([, chars]) => chars > LOAD_MAX_CHARS)).toEqual([]);
  });
});

describe('the readers above', () => {
  it('refuse frontmatter Claude Code would ignore', () => {
    expect(patternsOf('---\npaths:\n  - "src/a.ts"\n  - "src/{b,c}/**"\n---\n\n# A\n')).toEqual(['src/a.ts', 'src/{b,c}/**']);
    expect(patternsOf('# No frontmatter\n')).toBeNull();
    expect(patternsOf('---\npaths:\n---\n\n# An empty list\n')).toBeNull();
    expect(patternsOf('---\npaths:\n  - **/*.ts\n---\n\n# An unquoted pattern\n')).toBeNull();
    expect(patternsOf('---\npaths:\n  - "src/a.ts"\n\n# Never closed\n')).toBeNull();
    expect(patternsOf('\n---\npaths:\n  - "src/a.ts"\n---\n\n# Not on the first line\n')).toBeNull();
  });

  it('match a pattern the way Claude Code does', () => {
    const matches = (glob: string, file: string) => globToRegExp(glob).test(file);
    expect(matches('src/**/*.test.ts', 'src/a.test.ts')).toBe(true);
    expect(matches('src/**/*.test.ts', 'src/utils/a.test.ts')).toBe(true);
    expect(matches('src/*.ts', 'src/utils/a.ts')).toBe(false);
    expect(matches('src/{lib,hooks}/a*.ts', 'src/hooks/abc.ts')).toBe(true);
    expect(matches('src/{lib,hooks}/a*.ts', 'src/utils/abc.ts')).toBe(false);
    expect(matches('src/a.ts', 'src/abts')).toBe(false);
    expect(matches('README.md', 'e2e/README.md')).toBe(true);
  });
});
