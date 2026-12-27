import { createElement } from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { translate, type Language } from '../../i18n';
import type { FullMonthResult } from '../../utils/simulatedRides/fullMonth';
import {
  NOTE_OBLIGATION_CAUSE_TEXT, noteObligationKeys, type NoteObligation, type NoteObligationCause,
} from '../../utils/simulatedRides/noteObligations';

/**
 * The panel of the notes that must be in the plan: nothing when there are none,
 * the ones with something to do first and open, the rest behind one control,
 * every cause with its sentence and next step in all three languages.
 */

const lang = vi.hoisted(() => ({ current: 'de' as 'de' | 'en' | 'ar', values: new Map<string, unknown>() }));
vi.mock('../../contexts/LanguageContext', async () => {
  const { translate: tr } = await import('../../i18n');
  const valueFor = (language: 'de' | 'en' | 'ar') => {
    if (!lang.values.has(language)) {
      lang.values.set(language, {
        language,
        t: (key: never, vars?: never) => tr(language, key, vars),
        tPlural: (keys: { one: never; other: never }, count: number, vars?: never) =>
          tr(language, count === 1 ? keys.one : keys.other, { ...(vars ?? {}), count } as never),
      });
    }
    return lang.values.get(language);
  };
  return { useTranslation: () => valueFor(lang.current) };
});

const { NoteObligationsPanel } = await import('./NoteObligationsPanel');
const { NoteTimeRange } = await import('../notes/NoteTimeRange');

function obligation(over: Partial<NoteObligation> = {}): NoteObligation {
  return {
    noteId: 'note-1', noteType: 'kontrolle', driverId: 'drv-1', driverName: 'Fahrer Eins', days: ['2026-11-28'], plate: null,
    time: null, timeContradictory: false, outcome: 'simulated', cause: null, duty: { plate: 'XX-AB 12', startMs: 0, endMs: 1 }, realRides: 0, realWindow: null,
    ...over,
  };
}

const resultOf = (list: NoteObligation[]) => ({ noteObligations: list }) as unknown as FullMonthResult;

const textOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(textOf).join('');

function draw(list: NoteObligation[], language: Language = 'de') {
  lang.current = language;
  let tree!: ReturnType<typeof create>;
  act(() => { tree = create(createElement(NoteObligationsPanel, { result: resultOf(list) })); });
  return tree;
}

const showAllButton = (tree: ReturnType<typeof create>) => tree.root.findAll(n => n.type === 'button')[0];

describe('NoteObligationsPanel', () => {
  it('draws nothing when no note must be in the plan', () => {
    expect(draw([]).toJSON()).toBeNull();
  });

  it('counts the notes that stand in the book: "Im Fahrtenbuch: {ok} von {total}"', () => {
    const tree = draw([
      obligation({ noteId: 'a', outcome: 'simulated' }),
      obligation({ noteId: 'b', outcome: 'real_rides', realRides: 2, duty: null }),
      obligation({ noteId: 'c', outcome: 'missing', cause: 'absent', duty: null }),
    ]);
    expect(textOf(tree.root)).toContain('Im Fahrtenbuch: 2 von 3');
  });

  it('shows the notes with something to do first and open, the others only behind the one control', () => {
    const tree = draw([
      obligation({ noteId: 'a', driverName: 'Anna Ok', outcome: 'simulated', days: ['2026-11-26'] }),
      obligation({ noteId: 'b', driverName: 'Berta Fehlt', outcome: 'missing', cause: 'absent', duty: null, days: ['2026-11-27'] }),
      obligation({ noteId: 'c', driverName: 'Clara Teils', outcome: 'partly', cause: 'time_not_met', days: ['2026-11-28'] }),
    ]);
    let text = textOf(tree.root);
    expect(text).toContain('Berta Fehlt');
    expect(text).toContain('Clara Teils');
    expect(text.indexOf('Berta Fehlt')).toBeLessThan(text.indexOf('Clara Teils'));
    expect(text).not.toContain('Anna Ok');
    act(() => { showAllButton(tree).props.onClick(); });
    text = textOf(tree.root);
    expect(text).toContain('Anna Ok');
    expect(text.indexOf('Clara Teils')).toBeLessThan(text.indexOf('Anna Ok'));
  });

  it('has no show-all control when every note has something to do', () => {
    const tree = draw([obligation({ outcome: 'missing', cause: 'absent', duty: null })]);
    expect(tree.root.findAll(n => n.type === 'button')).toHaveLength(0);
  });

  it('writes the date German with Latin digits, the driver and the note type', () => {
    const tree = draw([obligation({ outcome: 'missing', cause: 'absent', duty: null, days: ['2026-11-28'] })], 'ar');
    const text = textOf(tree.root);
    expect(text).toContain('28.11.2026');
    expect(text).toContain('Fahrer Eins');
    expect(tree.root.findAll(n => n.type === 'bdi' && textOf(n) === '28.11.2026')).toHaveLength(1);
  });

  it('real rides: the sentence with the count and the export next step, always shown', () => {
    const tree = draw([obligation({ outcome: 'real_rides', realRides: 3, duty: null })]);
    act(() => { showAllButton(tree).props.onClick(); });
    const text = textOf(tree.root);
    expect(text).toContain('3 echte Fahrten dieses Tages stehen unverändert im Fahrtenbuch. An diesem Tag wird nichts simuliert.');
    expect(text).toContain('Fehlen Fahrten dieses Tages? In Reidey nach Fahrer und Tag filtern, alle auswählen und exportieren.');
  });

  it('the cause typed_rides_not_placed is not a line of the panel: the rides list says it', () => {
    const tree = draw([obligation({ outcome: 'partly', cause: 'typed_rides_not_placed', duty: null })]);
    const text = textOf(tree.root);
    expect(text).toContain('Teilweise');
    expect(text).not.toContain(NOTE_OBLIGATION_CAUSE_TEXT.typed_rides_not_placed.text);
    expect(text).not.toContain(NOTE_OBLIGATION_CAUSE_TEXT.typed_rides_not_placed.nextStep);
  });

  it('a note over several days speaks of the period and claims nothing only on the days with real rides', () => {
    const tree = draw([obligation({ outcome: 'real_rides', realRides: 4, duty: null, days: ['2026-11-26', '2026-11-27'] })]);
    act(() => { showAllButton(tree).props.onClick(); });
    const text = textOf(tree.root);
    expect(text).toContain('4 echte Fahrten dieses Zeitraums stehen unverändert im Fahrtenbuch. An den Tagen mit echten Fahrten wird nichts simuliert.');
    expect(text).not.toContain('An diesem Tag wird nichts simuliert');
  });

  it('one real ride has its own sentence, in Arabic too, without the count', () => {
    for (const language of ['de', 'ar'] as const) {
      const one = translate(language, 'simrides.cal.obligation.real.one' as never);
      expect(one, language).not.toContain('{count}');
      expect(one, language).not.toBe(translate(language, 'simrides.cal.obligation.real.other' as never, { count: 1 } as never));
      const tree = draw([obligation({ outcome: 'real_rides', realRides: 1, duty: null })], language);
      act(() => { showAllButton(tree).props.onClick(); });
      expect(textOf(tree.root), language).toContain(one);
    }
  });

  // Mutation control: `vars` left out in the panel, then "{from}" stands in the text.
  it('a time covered in part names the covered hours in German, English and Arabic', () => {
    const covered = { startMs: Date.parse('2026-11-28T15:00:00+01:00'), endMs: Date.parse('2026-11-28T16:30:00+01:00') };
    for (const language of ['de', 'en', 'ar'] as const) {
      const text = textOf(draw([obligation({ outcome: 'partly', cause: 'time_partly_met', covered })], language).root);
      expect(text, language).toContain('15:00');
      expect(text, language).toContain('16:30');
      expect(text, language).not.toMatch(/\{(from|to)\}/);
    }
  });

  it('a contradictory time gets its sentence and moves the note to the open ones', () => {
    const tree = draw([obligation({ outcome: 'simulated', timeContradictory: true })]);
    expect(tree.root.findAll(n => n.type === 'button')).toHaveLength(0);
    expect(textOf(tree.root)).toContain('Die Uhrzeit der Notiz ist widersprüchlich (Ende vor Beginn) und wurde nicht verwendet. Bitte in der Notiz korrigieren.');
  });

  it('the German dictionary says exactly the contract text of every cause (test 17)', () => {
    for (const cause of Object.keys(NOTE_OBLIGATION_CAUSE_TEXT) as NoteObligationCause[]) {
      const keys = noteObligationKeys(cause);
      expect(translate('de', keys.messageKey as never), cause).toBe(NOTE_OBLIGATION_CAUSE_TEXT[cause].text);
      expect(translate('de', keys.nextStepKey as never), cause).toBe(NOTE_OBLIGATION_CAUSE_TEXT[cause].nextStep);
    }
  });

  it('every cause renders its sentence and its next step in German, English and Arabic (test 17)', () => {
    for (const language of ['de', 'en', 'ar'] as const) {
      for (const cause of Object.keys(NOTE_OBLIGATION_CAUSE_TEXT) as NoteObligationCause[]) {
        const keys = noteObligationKeys(cause);
        const sentence = translate(language, keys.messageKey as never);
        const next = translate(language, keys.nextStepKey as never);
        const text = textOf(draw([obligation({ outcome: 'missing', cause, duty: null })], language).root);
        expect(sentence, `${language} ${cause}`).not.toBe(keys.messageKey);
        expect(next, `${language} ${cause}`).not.toBe(keys.nextStepKey);
        // Said by the list of rides not taken over, never twice (review point 7).
        if (cause === 'typed_rides_not_placed') continue;
        expect(text, `${language} ${cause} sentence`).toContain(sentence);
        expect(text, `${language} ${cause} next`).toContain(next);
        if (language === 'ar') expect(sentence).toMatch(/[؀-ۿ]/);
        if (language === 'en') expect(sentence).not.toBe(NOTE_OBLIGATION_CAUSE_TEXT[cause].text);
      }
    }
  });

  it('Arabic shows a note time as 06:00–03:00 +1, in this order, as one left-to-right island (test 17)', () => {
    lang.current = 'ar';
    let tree!: ReturnType<typeof create>;
    act(() => { tree = create(createElement(NoteTimeRange, { start: '06:00:00', end: '03:00:00' })); });
    const island = tree.root.findAll(n => n.type === 'bdi')[0];
    expect(island.props.dir).toBe('ltr');
    expect(textOf(island)).toBe('06:00–03:00 +1');
    expect(textOf(tree.root)).toContain(translate('ar', 'notes.time.endsNextDay'));
  });
});

/**
 * Review 3, point 1: the blocks the time record counts against the note's window. November is winter time (UTC + 1);
 * every span is a left-to-right island, a block that begins on another calendar day than the note's window leads with
 * its date. Invented data.
 */
describe('NoteObligationsPanel: the blocks against the note\'s window', () => {
  const at = (clock: string, day = '2026-11-28') => Date.parse(`${day}T${clock}+01:00`);
  const ltr = (clock: string) => `\u2066${clock}\u2069`;
  const block = (from: string, to: string, day = '2026-11-28') => ({ startMs: at(from, day), endMs: at(to, day) });
  const windowOf = (count: number, blocks: { startMs: number; endMs: number }[], over: Record<string, unknown> = {}) => ({
    count, blocks, stop: false, noteStartMs: at('10:00:00'), noteEndMs: at('12:00:00'), ...over,
  });
  const apart = () => [block('06:00:00', '07:00:00'), block('13:00:00', '14:00:00')];
  const uncovered = (count = 2, blocks = apart()) => obligation({ noteId: 'r', outcome: 'real_rides', realRides: count, duty: null, realWindow: windowOf(count, blocks) });

  it('stands among the open lines, says "Zeit prüfen", names the spans and then the export step', () => {
    const tree = draw([obligation({ noteId: 'a', outcome: 'simulated' }), uncovered()]);
    const text = textOf(tree.root);
    expect(text).toContain('Zeit prüfen');
    expect(text).toContain(`An diesem Tag zählen 2 echte Fahrten als Arbeitszeit (${ltr('06:00–07:00')}, ${ltr('13:00–14:00')}). Die Notiz nennt ${ltr('10:00')} bis ${ltr('12:00')}. Für diesen Fahrer wird an diesem Tag nichts simuliert.`);
    expect(text).toContain('Fehlen Fahrten dieses Tages? In Reidey nach Fahrer und Tag filtern, alle auswählen und exportieren.');
    expect(text).not.toContain('stehen unverändert im Fahrtenbuch');
    expect(tree.root.findAll(n => n.type === 'li')).toHaveLength(1);
    act(() => { showAllButton(tree).props.onClick(); });
    expect(tree.root.findAll(n => n.type === 'li')).toHaveLength(2);
  });

  it('a block that begins on another calendar day than the note\'s window carries its date', () => {
    const night = [{ startMs: at('22:10:00', '2026-11-27'), endMs: at('02:40:00') }];
    const o = obligation({ noteId: 'r', outcome: 'real_rides', realRides: 1, duty: null, realWindow: windowOf(1, night) });
    expect(textOf(draw([o]).root)).toContain(`(${ltr('27.11. 22:10–02:40')})`);
  });

  it('a window covered by a block keeps today\'s line, behind the control', () => {
    const covered = obligation({ noteId: 'r', outcome: 'real_rides', realRides: 2, duty: null, realWindow: windowOf(2, [block('09:50:00', '12:05:00')]) });
    const tree = draw([obligation({ noteId: 'a', outcome: 'simulated' }), covered]);
    expect(textOf(tree.root)).not.toContain('echte Fahrten');
    act(() => { showAllButton(tree).props.onClick(); });
    const text = textOf(tree.root);
    expect(text).toContain('2 echte Fahrten dieses Tages stehen unverändert im Fahrtenbuch.');
    expect(text).not.toContain('Die Notiz nennt');
  });

  it('no block at all has its own sentence, in all three languages', () => {
    const none = obligation({ noteId: 'r', outcome: 'real_rides', realRides: 1, duty: null, realWindow: windowOf(0, []) });
    expect(textOf(draw([none]).root)).toContain(`Keine echte Fahrt dieses Tages zählt als Arbeitszeit (storniert oder ohne Zeiten). Die Notiz nennt ${ltr('10:00')} bis ${ltr('12:00')}. Für diesen Fahrer wird an diesem Tag nichts simuliert.`);
    expect(textOf(draw([none], 'en').root)).toContain(`No real ride of this day counts as working time (cancelled or without times). The note names ${ltr('10:00')} to ${ltr('12:00')}.`);
    expect(textOf(draw([none], 'ar').root)).toContain(`لا تُحتسب أي رحلة حقيقية من هذا اليوم وقت عمل (ملغاة أو بلا أوقات). والملاحظة تذكر ${ltr('10:00')} إلى ${ltr('12:00')}.`);
  });

  it('one ride has its own sentence, and the count reads in all three languages', () => {
    const one = [block('10:30:20', '11:15:40')];
    expect(textOf(draw([uncovered(1, one)]).root)).toContain(`An diesem Tag zählt eine echte Fahrt als Arbeitszeit (${ltr('10:30–11:15')}).`);
    expect(textOf(draw([uncovered(1, one)], 'en').root)).toContain(`One real ride counts as working time on this day (${ltr('10:30–11:15')}).`);
    expect(textOf(draw([uncovered(3, one)], 'en').root)).toContain(`3 real rides count as working time on this day (${ltr('10:30–11:15')}).`);
    expect(textOf(draw([uncovered(1, one)], 'ar').root)).toContain(`في هذا اليوم رحلة حقيقية واحدة تُحتسب وقت عمل (${ltr('10:30–11:15')})`);
    for (const count of [2, 3, 11]) {
      expect(textOf(draw([uncovered(count, one)], 'ar').root), String(count)).toContain(`في هذا اليوم رحلات حقيقية عددها ${count} تُحتسب وقت عمل (${ltr('10:30–11:15')})`);
    }
  });
});
