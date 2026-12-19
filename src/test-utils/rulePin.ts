import { createHash } from 'node:crypto';

/**
 * Text of one declaration, found by its marker: a `const` up to the `;` that
 * ends it outside every bracket (so an arrow function with a block body is
 * taken whole), or a function from its marker to the brace that closes its
 * body. A marker must occur once. Comments are dropped and whitespace
 * collapsed, so an edit that changes no code does not move a pin.
 */
export function declarationText(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`rule pin: "${marker}" not found`);
  if (source.indexOf(marker, start + 1) >= 0) throw new Error(`rule pin: "${marker}" occurs more than once`);
  if (marker.startsWith('const ') || marker.startsWith('export const ')) {
    let depth = 0;
    for (let i = start; i < source.length; i += 1) {
      const char = source[i];
      if (char === '(' || char === '[' || char === '{') depth += 1;
      if (char === ')' || char === ']' || char === '}') depth -= 1;
      if (char === ';' && depth === 0) return normalise(source.slice(start, i + 1));
    }
    throw new Error(`rule pin: "${marker}" is not closed`);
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
