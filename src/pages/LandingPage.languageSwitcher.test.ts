/**
 * The landing page offers the language picker, at every width (owner, 30.11.2026,
 * relaying a customer: "the landing page does not have the ability to select
 * language"). Every other screen had it — both shells, the sign-in screens, the
 * legal pages — and the front page, the one a new visitor sees first, did not.
 *
 * A source test, like `landingFeatureCards.test.ts`, because the page cannot be
 * rendered here (`environment: 'node'`, no jsdom). It checks the two ways the
 * picker can be lost: taken out of the header, or put into the group the header
 * hides below `md`, which on a phone is the same as not having it.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('./LandingPage.tsx', import.meta.url), 'utf8');
const header = source.slice(source.indexOf('<header'), source.indexOf('</header>'));

describe('the landing page header', () => {
  it('renders the language picker', () => {
    expect(header).toContain('<LanguageSwitcher variant="ui" />');
  });

  it('does not put it inside a group hidden on a phone', () => {
    const at = header.indexOf('<LanguageSwitcher');
    const opened = [...header.slice(0, at).matchAll(/<div className="([^"]*)"/g)];
    const wrapper = opened[opened.length - 1]?.[1] ?? '';
    expect(wrapper.split(/\s+/)).not.toContain('hidden');
  });
});
