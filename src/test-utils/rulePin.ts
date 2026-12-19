import { createHash } from 'node:crypto';

/**
 * Text of one declaration, found by its marker: a `const ...;` line, or a
 * function from its marker to the brace that closes its body. Comments are
 * dropped and whitespace collapsed, so an edit that changes no code does not
 * move a pin.
 */
export function declarationText(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`rule pin: "${marker}" not found`);
  if (marker.startsWith('const ') || marker.startsWith('export const ')) {
    const end = source.indexOf(';\n', start);
    return normalise(source.slice(start, end + 1));
  }
  const open = source.indexOf('{', source.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') depth -= 1;
    if (depth === 0) return normalise(source.slice(start, i + 1));
  }
  throw new Error(`rule pin: "${marker}" is not closed`);
}

function normalise(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '').replace(/\s+/gu, ' ').trim();
}

export function rulePinHash(source: string, markers: readonly string[]): string {
  const text = markers.map((marker) => declarationText(source, marker)).join('\n');
  return createHash('sha256').update(text).digest('hex');
}
