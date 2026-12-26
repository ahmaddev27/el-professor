import { afterEach, describe, expect, it, vi } from 'vitest';
import { canvasPictureDrawer, clampLines, wrapLines } from './textPicture';
import { isWinAnsi, textDirection } from './winAnsi';

/** Ten pixels a letter: width is easy to reason about. */
const width = (s: string): number => s.length * 10;

describe('which text needs a picture', () => {
  it('draws German, euro and typographic quotes as text', () => {
    for (const text of ['Müller & Söhne', '10,00 €', '„Zitat“ – Ende', 'Straße 5', '']) {
      expect(isWinAnsi(text), text).toBe(true);
    }
  });

  it('sends Arabic, Turkish ş and Polish ł to the picture path', () => {
    for (const text of ['رحلة', 'Şükrü', 'Łukasz', 'Ağaç', 'mix ş mix']) expect(isWinAnsi(text), text).toBe(false);
  });

  it('reads the direction from the first strong letter', () => {
    expect(textDirection('رحلة 12')).toBe('rtl');
    expect(textDirection('12 رحلة')).toBe('rtl');
    expect(textDirection('Şükrü')).toBe('ltr');
    expect(textDirection('123')).toBe('ltr');
  });
});

describe('wrapping inside the picture', () => {
  it('breaks at spaces and breaks a word wider than a line by letter', () => {
    expect(wrapLines('aaa bbb ccc', 70, width)).toEqual(['aaa bbb', 'ccc']);
    expect(wrapLines('abcdefghij', 40, width)).toEqual(['abcd', 'efgh', 'ij']);
  });

  it('keeps at most the lines it may and ends the last in an ellipsis that fits', () => {
    const lines = ['aaaaaa', 'bbbbbb', 'cccccc'];
    expect(clampLines(lines, 3, 60, width)).toEqual(lines);
    const clamped = clampLines(lines, 2, 60, width);
    expect(clamped).toHaveLength(2);
    expect(clamped[1].endsWith('…')).toBe(true);
    expect(width(clamped[1])).toBeLessThanOrEqual(60);
  });
});

describe('the canvas drawer', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeCanvas() {
    const calls: { fill: string[]; text: { text: string; x: number }[]; direction: string[] } = { fill: [], text: [], direction: [] };
    const context = {
      font: '', textAlign: '', textBaseline: '', direction: '',
      set fillStyle(value: string) { calls.fill.push(value); },
      fillRect: () => undefined,
      fillText: (text: string, x: number) => { calls.text.push({ text, x }); calls.direction.push(context.direction); },
      measureText: (s: string) => ({ width: s.length * 10 }),
      canvas: null as unknown,
    };
    const canvas = { width: 0, height: 0, getContext: () => context, toDataURL: () => 'data:image/png;base64,AAAA' };
    context.canvas = canvas;
    vi.stubGlobal('document', { createElement: () => canvas });
    return { calls, context, canvas };
  }

  const request = { sizePt: 9.5, bold: false, maxWidthMm: 100, maxLines: 4, lineHeightMm: 4.2, align: 'left' as const };

  it('paints a white ground, four times the page size, direction from the text', () => {
    const { calls, context } = fakeCanvas();
    const picture = canvasPictureDrawer({ ...request, text: 'رحلة' });
    expect(calls.fill.length).toBe(2);
    expect(calls.fill[0]).toBe('rgb(255, 255, 255)');
    expect(context.font).toContain(`${9.5 * 4}px`);
    expect(calls.direction).toEqual(['rtl']);
    expect(picture.dataUrl).toBe('data:image/png;base64,AAAA');
    // 4 letters of 10 px at 4 px per point: 40 px = 40 / (288 / 25.4) mm
    expect(picture.widthMm).toBeCloseTo(40 / ((4 * 72) / 25.4), 5);
    expect(picture.lines).toBe(1);
  });

  it('lets a Latin text with ş run left to right', () => {
    const { calls } = fakeCanvas();
    canvasPictureDrawer({ ...request, text: 'Şükrü' });
    expect(calls.direction).toEqual(['ltr']);
  });

  it('wraps a long text to the lines it may and says how many it used', () => {
    const { calls } = fakeCanvas();
    const picture = canvasPictureDrawer({ ...request, maxWidthMm: 10, text: 'ş '.repeat(100) });
    expect(picture.lines).toBe(4);
    expect(calls.text).toHaveLength(4);
    expect(calls.text[3].text.endsWith('…')).toBe(true);
  });
});

describe('wrapping never splits a character', () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it('breaks a word of emoji between characters, not inside one', () => {
    const lines = wrapLines('😀😀😀😀😀😀', 50, width);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(lone.test(line), line).toBe(false);
    expect(lines.join('')).toBe('😀😀😀😀😀😀');
  });

  it('puts the ellipsis after whole characters', () => {
    const clamped = clampLines(['😀😀😀😀', '😀😀😀😀'], 1, 45, width);
    expect(lone.test(clamped[0]), clamped[0]).toBe(false);
    expect(clamped[0].endsWith('…')).toBe(true);
  });
});

describe('a canvas without a 2D context', () => {
  it('throws, so a name never prints as a question mark', () => {
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => null }) });
    expect(() => canvasPictureDrawer({
      text: 'Şükrü', sizePt: 9, bold: false, maxWidthMm: 30, maxLines: 1, lineHeightMm: 4, align: 'left',
    })).toThrow('picture_not_drawn');
    vi.unstubAllGlobals();
  });
});
