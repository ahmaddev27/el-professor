import { createElement } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { translate } from '../../i18n';

/** Note and ride times draw left to right in every language; an end on the next day gets +1 and a spoken text. */

const lang = vi.hoisted(() => ({ current: 'de' as 'de' | 'en' | 'ar', values: new Map<string, unknown>() }));
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate: tr } = await import('../../i18n');
  return {
    useTranslation: () => {
      const language = lang.current;
      if (!lang.values.has(language)) lang.values.set(language, { language, t: (key: never, vars?: never) => tr(language, key, vars) });
      return lang.values.get(language);
    },
  };
});

const { NoteTimeRange } = await import('./NoteTimeRange');
const { NoteTimeHint } = await import('./NoteTimeHint');

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

function draw(element: ReturnType<typeof createElement>, language: 'de' | 'en' | 'ar' = 'de') {
  lang.current = language;
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(element); });
  return tree;
}

describe('NoteTimeRange', () => {
  it('draws HH:MM–HH:MM inside a left-to-right island, seconds cut', () => {
    const tree = draw(createElement(NoteTimeRange, { start: '05:11:00', end: '05:22:00' }), 'ar');
    const island = tree.root.findAll(n => n.type === 'bdi')[0];
    expect(island.props.dir).toBe('ltr');
    expect(textOf(island)).toBe('05:11–05:22');
    expect(tree.root.findAll(n => n.props.className === 'sr-only')).toHaveLength(0);
  });

  it('an end before the start gets +1 and the spoken "endet am Folgetag"', () => {
    const tree = draw(createElement(NoteTimeRange, { start: '22:00', end: '03:00' }));
    expect(textOf(tree.root.findAll(n => n.type === 'bdi')[0])).toBe('22:00–03:00 +1');
    expect(textOf(tree.root.findAll(n => n.props.className === 'sr-only')[0])).toBe(translate('de', 'notes.time.endsNextDay'));
  });

  it('equal times are one moment: no +1, nothing spoken', () => {
    const tree = draw(createElement(NoteTimeRange, { start: '13:40', end: '13:40' }));
    expect(textOf(tree.root.findAll(n => n.type === 'bdi')[0])).toBe('13:40–13:40');
    expect(tree.root.findAll(n => n.props.className === 'sr-only')).toHaveLength(0);
  });

  it('a missing side is a dash and never +1', () => {
    const tree = draw(createElement(NoteTimeRange, { start: '08:00', end: null }));
    expect(textOf(tree.root.findAll(n => n.type === 'bdi')[0])).toBe('08:00–—');
  });
});

describe('NoteTimeHint', () => {
  const fields = { start_date: '2026-11-28', end_date: '2026-11-28', note_date: '2026-11-28T08:00', is_full_day: false };

  it('says how an end before the start is read, without a caution tone', () => {
    const tree = draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '22:00', end_time: '03:00' } }));
    const text = textOf(tree.root);
    expect(text).toContain('Endet am Folgetag:');
    expect(text).toContain('28.11. 22:00');
    expect(text).toContain('29.11. 03:00');
    expect(text).toContain('5 Std.');
    expect(text).not.toContain('vertauscht');
    expect(tree.root.findAll(n => String(n.props.className ?? '').includes('text-caution'))).toHaveLength(0);
  });

  it('a contradictory pair is a caution that asks whether the two were swapped', () => {
    const tree = draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '06:00', end_time: '03:00' } }));
    expect(textOf(tree.root)).toContain('Endet am Folgetag: ');
    expect(textOf(tree.root)).toContain('(21 Std.)');
    expect(textOf(tree.root)).toContain('Bitte prüfen, ob Beginn und Ende vertauscht sind.');
    expect(tree.root.findAll(n => String(n.props.className ?? '').includes('text-caution')).length).toBeGreaterThan(0);
  });

  it('equal times and an ordinary window show nothing', () => {
    expect(draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '13:40', end_time: '13:40' } })).toJSON()).toBeNull();
    expect(draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '08:00', end_time: '09:00' } })).toJSON()).toBeNull();
  });

  it('keeps the dates and times left to right inside an Arabic sentence', () => {
    const tree = draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '22:00', end_time: '03:00' } }), 'ar');
    expect(textOf(tree.root)).toContain('⁦28.11. 22:00⁩');
  });

  it('under an hour says minutes, not "0 Std."', () => {
    const tree = draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: '23:50', end_time: '00:20' } }));
    expect(textOf(tree.root)).toContain('(30 Min.)');
    expect(textOf(tree.root)).not.toContain('Std.');
  });

  it('Arabic: 2 to 10 whole hours take the plural noun, 1, 11 and decimals the singular', () => {
    const hint = (a: string, b: string) => textOf(draw(createElement(NoteTimeHint, { fields: { ...fields, start_time: a, end_time: b } }), 'ar').root);
    expect(hint('22:00', '03:00')).toContain('5 ساعات');
    expect(hint('22:00', '09:00')).toContain('11 ساعة');
    expect(hint('23:00', '00:00')).toContain('1 ساعة');
    expect(hint('23:00', '03:30')).toContain('4,5 ساعة');
  });
});
