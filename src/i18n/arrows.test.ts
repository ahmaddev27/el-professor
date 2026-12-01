/**
 * Arrows in the dictionaries (owner, 01.12.2026: "fix ALL the arrows").
 *
 * A Unicode arrow is never mirrored: bidi treats it as a neutral, so "← تغيير"
 * on a right-to-left screen points away from where "back" is. Two rules follow:
 *
 * - A string that names a link carries no arrow at all. The arrow is a lucide
 *   icon beside the text with `rtl:-scale-x-100`, which does mirror. So no
 *   value, in any language, begins or ends with a horizontal arrow.
 * - A transition inside a sentence ("{from} → {to}", "Ende {end} → Start
 *   {start}") points in reading direction: `→` in German and English, `←` in
 *   Arabic. So no Arabic value holds a rightward arrow.
 *
 * Vertical arrows (`↑ 320 €`, `↓ Hinweis`) are outside both rules: up and down
 * do not depend on the reading direction. `↔` is symmetric and outside the
 * first rule's "rightward", but a link still may not begin or end with it.
 */
import { describe, expect, it } from 'vitest';
import { ar } from './ar';
import { de } from './de';
import { en } from './en';
import { transitionArrow, translate, type PartialDictionary } from './index';

/** Every horizontal arrow: one of these may not begin or end a value. */
const HORIZONTAL_ARROW = /[←→↔⇐⇒⇔⟵-⟷➔➜-➞]/;
/** The ones that point right, which an Arabic sentence never uses. */
const RIGHTWARD_ARROW = /[→⇒⟶➔➜-➞]/;

type Dictionary = Readonly<Record<string, string | undefined>>;

/** Keys of `dict` whose value begins or ends with a horizontal arrow. */
export function valuesAtArrowEdge(dict: Dictionary): string[] {
  return Object.entries(dict)
    .filter(([, value]) => {
      const text = (value ?? '').trim();
      return text.length > 0 && (HORIZONTAL_ARROW.test(text[0]) || HORIZONTAL_ARROW.test(text[text.length - 1]));
    })
    .map(([key]) => key);
}

/** Keys of an Arabic dictionary whose value holds a rightward arrow. */
export function rightwardArrowsInArabic(dict: Dictionary): string[] {
  return Object.entries(dict).filter(([, value]) => RIGHTWARD_ARROW.test(value ?? '')).map(([key]) => key);
}

const FSI = '⁨';
const PDI = '⁩';

describe('arrows in the dictionaries', () => {
  it('no value in any language begins or ends with an arrow', () => {
    expect(valuesAtArrowEdge(de), 'de').toEqual([]);
    expect(valuesAtArrowEdge(en as PartialDictionary), 'en').toEqual([]);
    expect(valuesAtArrowEdge(ar), 'ar').toEqual([]);
  });

  it('no Arabic value holds a rightward arrow', () => {
    expect(rightwardArrowsInArabic(ar)).toEqual([]);
  });

  it('a German transition keeps its rightward arrow where the Arabic one turns', () => {
    expect(de['common.transition']).toBe('{from} → {to}');
    expect(ar['common.transition']).toBe('{from} ← {to}');
    expect(ar['mp.quality.switchDetail']).toContain('←');
  });

  it('control: a rightward arrow put back into one Arabic value is caught', () => {
    const mutated = { ...ar, 'mp.quality.switchDetail': 'النهاية {end} → البداية {start} · فاصل {gap} د' };
    expect(rightwardArrowsInArabic(mutated)).toEqual(['mp.quality.switchDetail']);
  });

  it('control: "← " put back at the start of a German value is caught', () => {
    const mutated = { ...de, 'mplanType.switch': '← Planungsart wechseln' };
    expect(valuesAtArrowEdge(mutated)).toEqual(['mplanType.switch']);
  });

  it('control: an arrow at the end, and a vertical arrow at the start, are told apart', () => {
    expect(valuesAtArrowEdge({ a: 'Verwalten →', b: '↑ 320 € gegenüber gestern', c: 'x ↔ y' })).toEqual(['a']);
  });
});

describe('transition arrows at run time', () => {
  it('transitionArrow follows the reading direction', () => {
    expect(transitionArrow('de')).toBe('→');
    expect(transitionArrow('en')).toBe('→');
    expect(transitionArrow('ar')).toBe('←');
  });

  it('German and English are interpolated exactly as before', () => {
    expect(translate('de', 'common.transition', { from: 'Muster GmbH', to: 'Gesperrt' })).toBe('Muster GmbH → Gesperrt');
    expect(translate('en', 'sa.dash.toast.carLimitChanged', { name: 'Muster GmbH', limit: 5 })).toBe('Muster GmbH → 5 vehicles');
  });

  it('an Arabic sentence with an arrow isolates every value, so a Latin name cannot turn it', () => {
    expect(translate('ar', 'sa.dash.toast.carLimitChanged', { name: 'Muster GmbH', limit: 5 }))
      .toBe(`${FSI}Muster GmbH${PDI} ← ${FSI}5${PDI} مركبة`);
  });

  it('an Arabic value holding a range is isolated even in a sentence without an arrow', () => {
    // The engine's cross-midnight interval (planningQualityChecks.fmtRideRange).
    // Bare, it is drawn with its end on the right, the arrow pointing back at
    // its start; isolated, it is one left-to-right island.
    const range = '01.12.2026 23:50→02.12.2026 00:09';
    expect(translate('ar', 'engine.analysis.shiftWithoutActivity', { interval: range }))
      .toBe(`وقت عمل مسجّل ${FSI}${range}${PDI} بدون رحلة.`);
    expect(translate('ar', 'engine.analysis.shiftWithoutActivity', { interval: '01.12.2026 07:00–07:15' }))
      .toBe('وقت عمل مسجّل 01.12.2026 07:00–07:15 بدون رحلة.');
  });

  it('an Arabic sentence without an arrow is interpolated exactly as before', () => {
    expect(translate('ar', 'sa.dash.toast.approved', { name: 'Muster GmbH' })).toBe('تم اعتماد Muster GmbH');
  });
});
