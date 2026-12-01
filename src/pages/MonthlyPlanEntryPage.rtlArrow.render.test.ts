import { createElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { Language } from '../i18n';

/**
 * The back links of /monatsplan in Arabic (owner, 01.12.2026). The link read
 * "← تغيير نوع التخطيط": a Unicode arrow is not mirrored, so on a right-to-left
 * screen it pointed away from "back". The text now carries no arrow; the arrow
 * is an icon in front of it that mirrors with `rtl:-scale-x-100`, so German and
 * English look as before and Arabic points the right way.
 */

const ui = vi.hoisted(() => ({ language: 'ar' as Language }));

vi.mock('../lib/supabase', () => ({ supabase: {} }));
vi.mock('./SimulatedRidesPage', () => ({ default: () => null }));
vi.mock('./MonthlyPlanPage', () => ({ default: () => null }));
vi.mock('./ShiftRecommendationPage', () => ({ default: () => null }));
vi.mock('../components/shiftRecommendation/PlanningTypeChooser', () => ({ PlanningTypeChooser: () => null }));
vi.mock('../components/ui', async importOriginal => {
  const original = await importOriginal<typeof import('../components/ui')>();
  // A Radix portal cannot be rendered by react-test-renderer, and the leave
  // dialog stays closed in every case here.
  return { ...original, ConfirmDialog: () => null };
});
vi.mock('../contexts/LanguageContext', async () => {
  const { translate } = await import('../i18n');
  return {
    useTranslation: () => ({
      language: ui.language,
      t: (key: never, vars?: never) => translate(ui.language, key, vars),
    }),
  };
});

const { default: MonthlyPlanEntryPage } = await import('./MonthlyPlanEntryPage');
const { translate } = await import('../i18n');

const HORIZONTAL_ARROW = /[←→↔⇐⇒⇔⟵-⟷➔➜-➞]/;

function backLink(url: string, language: Language): ReactTestInstance {
  ui.language = language;
  let tree!: ReturnType<typeof create>;
  act(() => {
    tree = create(createElement(MemoryRouter, { initialEntries: [url] },
      createElement(Routes, null,
        createElement(Route, { path: '/monatsplan', element: createElement(MonthlyPlanEntryPage) }))));
  });
  return tree.root.findAll(n => n.type === 'button')[0];
}

function textOf(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(textOf).join('');
}

function expectMirroredIconAndPlainText(button: ReactTestInstance, label: string) {
  const [first] = button.children;
  expect(typeof first, 'the icon comes before the text').toBe('object');
  const icon = (first as ReactTestInstance).find(n => n.type === 'svg');
  expect(String(icon.props.className)).toContain('lucide-arrow-left');
  expect(String(icon.props.className)).toContain('rtl:-scale-x-100');
  expect(icon.props['aria-hidden']).toBeTruthy();
  const text = textOf(button);
  expect(text).toBe(label);
  expect(text).not.toMatch(HORIZONTAL_ARROW);
}

describe('the back links of /monatsplan carry a mirrored icon, not an arrow character', () => {
  for (const language of ['ar', 'de', 'en'] as const) {
    it(`${language}: the generator opened from the Fahrtenbuch`, () => {
      const button = backLink('/monatsplan?art=simuliert&from=fahrtenbuch', language);
      expectMirroredIconAndPlainText(button, translate(language, 'simrides.back.fahrtenbuch'));
    });

    it(`${language}: the generator opened from the planning-type chooser`, () => {
      const button = backLink('/monatsplan?art=simuliert', language);
      expectMirroredIconAndPlainText(button, translate(language, 'mplanType.switch'));
    });

    it(`${language}: the shift recommendation's way back to the chooser`, () => {
      const button = backLink('/monatsplan?art=schichten', language);
      expectMirroredIconAndPlainText(button, translate(language, 'mplanType.switch'));
    });
  }

  it('the Arabic labels are the ones the owner saw, without their arrow', () => {
    expect(translate('ar', 'mplanType.switch')).toBe('تغيير نوع التخطيط');
    expect(translate('ar', 'simrides.back.fahrtenbuch')).toBe('رجوع إلى دفتر الرحلات (Fahrtenbuch)');
  });
});
