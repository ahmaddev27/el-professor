/**
 * The "most popular" badge straddles the top edge of its card. It was drawn on
 * `bg-raised`, a translucent glass fill (62 % in light, 4 % in dark), so the
 * card's own border ran through the badge and its label. It needs an opaque
 * fill, and the grid needs room for the 9 px it sticks out.
 *
 * A source test on purpose, as `planSelectionSubmit.test.ts` explains: the
 * property is in the markup, and the component needs the whole provider stack.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = readFileSync(join(process.cwd(), 'src', 'components', 'signup', 'PlanSelection.tsx'), 'utf8');
const badge = source.match(/<Badge tone="brand" className="([^"]*)">/)?.[1] ?? '';
const grid = source.match(/<div className="(grid grid-cols-1[^"]*sm:grid-cols-3[^"]*)">/)?.[1] ?? '';

describe('PlanSelection popular badge', () => {
  it('has an opaque fill, never a glass one', () => {
    expect(badge).toContain('bg-solid');
    expect(badge).not.toMatch(/\bbg-(raised|overlay|sheet|brand-soft)\b/);
  });

  it('keeps its centring and a solid edge', () => {
    expect(badge).toContain('-translate-x-1/2');
    expect(badge).toMatch(/\bborder-brand\b(?!\/)/);
  });

  it('is given room above the grid and between stacked cards', () => {
    expect(grid).toMatch(/\bpt-3\b/);
    expect(grid).toMatch(/\bgap-y-5\b/);
  });
});
