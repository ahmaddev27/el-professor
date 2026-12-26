/**
 * Text the PDF's own font cannot draw (Arabic, Turkish ş, Polish ł …) is drawn by
 * the browser on a small canvas and placed in the PDF as a picture. The drawing
 * function is a parameter, so a test runs without a canvas.
 */
import { textDirection } from './winAnsi';

export interface PictureRequest {
  text: string;
  sizePt: number;
  bold: boolean;
  maxWidthMm: number;
  /** More lines than this end in an ellipsis. */
  maxLines: number;
  lineHeightMm: number;
  /** How the lines sit in the picture; the frame places the picture at the matching edge. */
  align: 'left' | 'right' | 'center';
  /** The grey of a muted row; the picture takes the colour its text would have had. */
  grey?: boolean;
}

export interface TextPicture {
  dataUrl: string;
  widthMm: number;
  heightMm: number;
  lines: number;
  /** The first line's baseline, measured from the picture's top. */
  baselineMm: number;
}

export type TextPictureDrawer = (request: PictureRequest) => TextPicture;

/** The picture is drawn at four times the size of the 72-dpi page. */
const SCALE = 4;
const PX_PER_MM = (SCALE * 72) / 25.4;
const PT_TO_MM = 25.4 / 72;
/** The page's own sans-serif stack: Geist and Tajawal first, as the screen. */
const FONT_STACK = '"Geist", "Tajawal", system-ui, sans-serif';

type Context = CanvasRenderingContext2D;

/**
 * The pixels of a picture placed on a white PDF page, not a colour of the interface
 * (so no token applies): white ground, the page text's own near-black.
 */
const channels = (value: number): string => `rgb(${value}, ${value}, ${value})`;
const GROUND = channels(255);
const INK = channels(17);
const GREY_INK = channels(120);

/** A line cut by letter must cut between characters (an emoji is two UTF-16 units), so it works on code points. */
const head = (chars: string[], count: number): string => chars.slice(0, count).join('');

/** Breaks `text` into lines no wider than `maxPx`; a word wider than a line breaks by letter. */
export function wrapLines(text: string, maxPx: number, width: (s: string) => number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const trial = line ? `${line} ${word}` : word;
    if (width(trial) <= maxPx) { line = trial; continue; }
    if (line) lines.push(line);
    line = word;
    let chars = Array.from(line);
    while (width(line) > maxPx && chars.length > 1) {
      let cut = chars.length - 1;
      while (cut > 1 && width(head(chars, cut)) > maxPx) cut -= 1;
      lines.push(head(chars, cut));
      chars = chars.slice(cut);
      line = chars.join('');
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** At most `maxLines`; the last one loses letters until it holds an ellipsis. */
export function clampLines(lines: string[], maxLines: number, maxPx: number, width: (s: string) => number): string[] {
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  let last = Array.from(kept[maxLines - 1]);
  while (last.length > 0 && width(`${last.join('')}…`) > maxPx) last = last.slice(0, -1);
  kept[maxLines - 1] = `${last.join('').trimEnd()}…`;
  return kept;
}

function paint(context: Context, lines: string[], r: PictureRequest, widthPx: number, direction: 'ltr' | 'rtl'): void {
  const lineHeightPx = r.lineHeightMm * PX_PER_MM;
  context.fillStyle = GROUND;
  context.fillRect(0, 0, context.canvas.width, context.canvas.height);
  context.fillStyle = r.grey ? GREY_INK : INK;
  context.direction = direction;
  context.textBaseline = 'alphabetic';
  const x = r.align === 'right' ? widthPx : r.align === 'center' ? widthPx / 2 : 0;
  context.textAlign = r.align;
  lines.forEach((line, i) => context.fillText(line, x, baselineOf(r) * PX_PER_MM + i * lineHeightPx));
}

/** Where the first baseline sits: the line's middle plus a third of the letter size. */
const baselineOf = (r: PictureRequest): number => r.lineHeightMm / 2 + (r.sizePt * PT_TO_MM) * 0.35;

/** The browser's drawing: a white canvas, the page's sans-serif stack, direction from the text. */
export const canvasPictureDrawer: TextPictureDrawer = request => {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('picture_not_drawn');
  const direction = textDirection(request.text);
  const fontPx = request.sizePt * SCALE;
  context.font = `${request.bold ? '700 ' : ''}${fontPx}px ${FONT_STACK}`;
  context.direction = direction;
  const width = (s: string) => context.measureText(s).width;
  const maxPx = request.maxWidthMm * PX_PER_MM;
  const lines = clampLines(wrapLines(request.text, maxPx, width), request.maxLines, maxPx, width);
  const widthPx = Math.max(1, Math.ceil(Math.max(...lines.map(width))));
  canvas.width = widthPx;
  canvas.height = Math.ceil(lines.length * request.lineHeightMm * PX_PER_MM);
  // Resizing a canvas resets its state.
  context.font = `${request.bold ? '700 ' : ''}${fontPx}px ${FONT_STACK}`;
  paint(context, lines, request, widthPx, direction);
  return {
    dataUrl: canvas.toDataURL('image/png'),
    widthMm: widthPx / PX_PER_MM,
    heightMm: canvas.height / PX_PER_MM,
    lines: lines.length,
    baselineMm: baselineOf(request),
  };
};
