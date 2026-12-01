import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * WCAG 2.1 contrast for the design-system tokens in src/index.css.
 *
 * Text pairs need 4.5:1 (AA, normal-size text). Non-text pairs need 3:1 (SC
 * 1.4.11): input borders, the focus outline, chart marks. The pairs are the
 * ones the components actually render, not every combination.
 *
 * Since the design remake (27.11.2026) most surfaces are TRANSLUCENT glass, so
 * a token's own value is not what a reader sees. `rendered()` builds what is
 * actually under a pair — the canvas, the canvas under each ambient glow at its
 * peak, the content sheet over those, a card over all of them, a dialog over
 * the scrim over all of those — and a pair must pass on EVERY one of them: the
 * ratio is the worst case, not an average. A translucent foreground (a line, a
 * border) is composited onto each before it is measured.
 *
 * Run with PRINT_CONTRAST=1 to print the full table.
 */

type Rgb = [number, number, number];
/** A token may be translucent; the fourth channel is its alpha. */
type Rgba = [number, number, number, number];
type Theme = 'light' | 'dark';

const css = readFileSync(new URL('../../index.css', import.meta.url), 'utf8');

function blockAfter(marker: string): string {
  const start = css.indexOf(marker);
  if (start < 0) throw new Error(`index.css has no "${marker}" block`);
  const open = css.indexOf('{', start);
  return css.slice(open + 1, css.indexOf('}', open));
}

/**
 * A token is RGB channels, and a translucent one has its alpha in a sibling
 * `--<name>-a` (tailwind.config.js multiplies the two). An opaque token comes
 * back as three channels, a translucent one as four.
 */
function parseTokens(theme: Theme): Record<string, Rgb | Rgba> {
  const body = blockAfter(`/* @tokens ${theme} */`);
  const tokens: Record<string, Rgb | Rgba> = {};
  for (const match of body.matchAll(/--([a-z0-9-]+):\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s*;/g)) {
    tokens[match[1]] = [Number(match[2]), Number(match[3]), Number(match[4])];
  }
  for (const match of body.matchAll(/--([a-z0-9-]+)-a:\s*([\d.]+)\s*;/g)) {
    const colour = tokens[match[1]];
    if (!colour) throw new Error(`--${match[1]}-a has no --${match[1]} beside it`);
    tokens[match[1]] = [colour[0], colour[1], colour[2], Number(match[2])] as Rgba;
  }
  return tokens;
}

/** The two stops of a gradient token, written as hex in the same block. */
function gradientStops(theme: Theme, name: string): Rgb[] {
  const line = new RegExp(`--${name}:\\s*linear-gradient\\(([^;]+)\\);`).exec(blockAfter(`/* @tokens ${theme} */`));
  if (!line) throw new Error(`the ${theme} block has no --${name}`);
  return [...line[1].matchAll(/#([0-9a-fA-F]{6})/g)].map(m => [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) as Rgb);
}

/**
 * Every colour a surface token can render as, worst cases included. Opaque
 * tokens render as themselves. The layering is the shells' (PLAN.md §2): the
 * page is the canvas with the glow over it; the sidebar and the content sheet
 * sit on the page; cards sit on the page (the signed-out screens) or on the
 * sheet; a dialog sits on the scrim over any of those; an inset fill (sunken)
 * and a field sit inside a pane; the table header's wash sits on a card.
 */
function rendered(tokens: Record<string, Rgb | Rgba>): (name: string) => Rgb[] {
  const canvas = tokens.canvas as Rgb;
  const over = (layer: string, under: Rgb[]) => under.map(surface => flatten(tokens[layer], surface));
  const pages = [canvas, ...['amb-1', 'amb-2', 'amb-3', 'amb-4'].map(glow => flatten(tokens[glow], canvas))];
  const sheets = over('sheet', pages);
  const raised = over('raised', [...pages, ...sheets]);
  const dialogs = over('overlay', over('scrim', [...pages, ...sheets, ...raised]));
  const stacks: Record<string, Rgb[]> = {
    canvas: pages,
    sheet: sheets,
    raised,
    overlay: dialogs,
    sunken: over('sunken', [...sheets, ...raised, ...dialogs]),
    field: over('field', [...pages, ...sheets, ...raised, ...dialogs]),
    wash: over('wash', raised),
    toast: over('toast', [...pages, ...sheets, ...raised]),
  };
  return name => {
    if (stacks[name]) return stacks[name];
    const colour = tokens[name];
    if (colour.length === 4) throw new Error(`--${name} is translucent and has no layering in rendered()`);
    return [colour];
  };
}

/** The worst ratio of `fg` over every colour `bg` renders as. */
function worst(tokens: Record<string, Rgb | Rgba>, fg: string, bg: string): number {
  return Math.min(...rendered(tokens)(bg).map(surface => contrast(flatten(tokens[fg], surface), surface)));
}

/** The colour a (possibly translucent) token actually renders as over `surface`. */
function flatten(colour: Rgb | Rgba, surface: Rgb): Rgb {
  if (colour.length === 3) return colour;
  const [r, g, b, a] = colour;
  return [r, g, b].map((c, i) => Math.round(c * a + surface[i] * (1 - a))) as Rgb;
}

function channel(value: number): number {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

const TEXT = 4.5;
const NON_TEXT = 3;
const SURFACES = ['canvas', 'sheet', 'raised', 'overlay', 'sunken', 'field', 'wash', 'solid'];

const PAIRS: Array<{ fg: string; bg: string; min: number }> = [
  ...['fg', 'fg-muted', 'fg-subtle'].flatMap(fg => SURFACES.map(bg => ({ fg, bg, min: TEXT }))),
  ...['canvas', 'sheet', 'raised', 'overlay', 'solid', 'brand-soft'].map(bg => ({ fg: 'brand-text', bg, min: TEXT })),
  { fg: 'brand-fg', bg: 'brand', min: TEXT },
  { fg: 'brand-fg', bg: 'brand-hover', min: TEXT },
  // Since the remake the dark brand label is dark green, so the destructive
  // fill carries its own white label token rather than borrowing brand-fg.
  { fg: 'critical-fg', bg: 'critical-solid', min: TEXT },
  // Since the brand became the logo's blue (27.11.2026) a fill that means
  // "good" (the overview's profit card) carries its own green and label.
  { fg: 'positive-fg', bg: 'positive-solid', min: TEXT },
  ...['positive', 'caution', 'critical'].flatMap(fg => [
    { fg, bg: 'canvas', min: TEXT },
    { fg, bg: 'raised', min: TEXT },
    { fg, bg: 'overlay', min: TEXT },
    { fg, bg: `${fg}-soft`, min: TEXT },
  ]),
  // 'solid' carries the signup plan card's popular badge, whose brand edge sits on it.
  ...['canvas', 'sheet', 'raised', 'overlay', 'field', 'solid'].flatMap(bg => [
    { fg: 'line-strong', bg, min: NON_TEXT },
    { fg: 'focus', bg, min: NON_TEXT },
    { fg: 'brand', bg, min: NON_TEXT },
    { fg: 'signal', bg, min: NON_TEXT },
  ]),
  // Phase 5, batch 1. Alert sets its title in the tone's colour (covered above)
  // and its body in fg-muted, with the odd emphasis in fg; the car form marks a
  // chosen driver's row brand-soft under fg text. So both text tokens sit on
  // every soft fill.
  // The remake (27.11.2026) gives the neutral Alert the neutral tone's own soft fill.
  ...['brand-soft', 'positive-soft', 'caution-soft', 'critical-soft', 'neutral-soft'].flatMap(bg => [
    { fg: 'fg', bg, min: TEXT },
    { fg: 'fg-muted', bg, min: TEXT },
  ]),
  // A row's delete icon turns critical on the ghost button's hover fill.
  { fg: 'critical', bg: 'sunken', min: NON_TEXT },
  // Phase 5, batch 2. An amount keeps its sign's colour — paid, Bar zurück,
  // a Beleg — in a table row whose hover fill and totals row are sunken, and
  // the Gehälter screen marks a manually adjusted salary in brand-text there.
  // (Measured on full sunken: the hover is sunken at half strength over
  // raised, so it lies between two measured pairs.)
  ...['positive', 'critical', 'brand-text'].map(fg => ({ fg, bg: 'sunken', min: TEXT })),
  // Phase 5, batch 3. The same fill under a run's exception note on a row's hover.
  // Its other two words on sunken — "Alle löschen" / "Plan endgültig löschen"
  // in critical, a reassigned driver in brand-text — are batch 2's pairs above.
  { fg: 'caution', bg: 'sunken', min: TEXT },
  // The remake (27.11.2026): a table's header row and totals row are the wash,
  // so a signed amount in the totals row, and the header's fg-subtle, sit on it.
  ...['positive', 'critical', 'caution', 'brand-text', 'fg-subtle'].map(fg => ({ fg, bg: 'wash', min: TEXT })),
  // Phase 5, batch 1b renders batch 2's three sunken pairs too: the Beleg
  // form's OCR candidates (the chosen value positive, a rejected one critical)
  // and its idle drop zone (brand-text). New here: a field the OCR read with low
  // confidence is framed caution beside a "Bitte prüfen" badge, and an Umsätze
  // amount that will be saved is framed positive — a border that carries a
  // state, on the field's own fill.
  { fg: 'caution', bg: 'field', min: NON_TEXT },
  { fg: 'positive', bg: 'field', min: NON_TEXT },
  // Phase 5, the frame. The support session's reason is the first field outside
  // `Input` to frame itself critical when it is refused, which is the primitive's
  // own `aria-[invalid=true]:border-critical` — the third state of that border.
  { fg: 'critical', bg: 'field', min: NON_TEXT },
  // Phase 5, batch 4. The chosen tier's card is brand-soft, under fg and
  // fg-muted text (above) and a brand border and check. Its price unit was
  // fg-subtle first, which this list caught at 4.38:1 in dark; it is fg-muted.
  // The price box and the activation code's countdown row are sunken, and carry
  // the discounts in positive and the countdown in positive, caution or
  // critical as it runs out: batches 2 and 3's three sunken pairs above.
  { fg: 'brand', bg: 'brand-soft', min: NON_TEXT },
  // The design remake (27.11.2026). The status colours read on the content
  // sheet as well as on a card; the four tones the remake adds (a badge or a
  // callout: the tone's text on the tone's soft fill, or on any pane) read like
  // the first three; the toast is its own dark pane in both themes. The tones'
  // `-dot` colours are not here on purpose: a dot always sits beside the word it
  // marks, so it carries no information of its own (SC 1.4.11 exempts it).
  ...['positive', 'caution', 'critical'].map(fg => ({ fg, bg: 'sheet', min: TEXT })),
  ...['info', 'violet', 'teal', 'neutral'].flatMap(fg => [
    { fg, bg: 'canvas', min: TEXT },
    { fg, bg: 'sheet', min: TEXT },
    { fg, bg: 'raised', min: TEXT },
    { fg, bg: 'overlay', min: TEXT },
    { fg, bg: `${fg}-soft`, min: TEXT },
  ]),
  { fg: 'toast-fg', bg: 'toast', min: TEXT },
  // R1 (the Overview's charts). A series line, bar or slice carries meaning on
  // its own, apart from its legend, so unlike a tone's dot it needs 3:1
  // (SC 1.4.11) on every pane a chart is drawn on.
  ...['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'].flatMap(fg =>
    ['canvas', 'sheet', 'raised', 'overlay'].map(bg => ({ fg, bg, min: NON_TEXT })),
  ),
];

/*
 * `ON_LEGACY_SURFACE` (Phase-2 foregrounds on the legacy card `--bg-surface`)
 * was removed with the remake's R3, 27.11.2026: it existed for batch 4's
 * one-time-code block inside Mein Konto, the last screen in the company frame
 * that painted its own legacy card. Mein Konto draws glass panes on tokens now,
 * and every other screen that renders the block (signup, forgot password,
 * verify email, the invitation) was already on the design system.
 */

/*
 * `ON_LEGACY_PAGE` (Phase-2 foregrounds on the legacy page background
 * `--bg-base`) was removed with the design remake, 27.11.2026: AdminLayout was
 * the last frame that painted `--bg-base`, it paints nothing now, and nothing in
 * `src/` reads that variable. The platform screens' design-system controls sit
 * on the canvas and the sheet, which the PAIRS below measure over the glow.
 */

/*
 * The legacy theme tokens themselves (`--bg-*`, `--text-*`, `--border*`,
 * `--accent*`, `--success*`, `--warning*`, `--danger*` and their shadows), and
 * the pairs this file measured on them, were removed with the remake's R6,
 * 27.11.2026, when nothing in `src/` read them any more. Their rules live on in
 * the Phase-2 tokens: a filled button's label is `--critical-fg` on
 * `--critical-solid`, never the status text colour, and the tone `-soft` fills
 * are measured under their text in PAIRS. `legacyTokensRetired.test.ts` fails if a legacy variable comes back.
 */

/**
 * Two colours no token owns, on screens batch 4 moved and in both themes.
 *
 * The staging banner is the same orange bar in light and dark: its white label
 * must read on it. The Google button keeps Google's own colours, which its
 * branding guidelines fix — the light button (#FFFFFF, border #747775, text
 * #1F1F1F) and the dark one (#131314, #8E918F, #E3E3E3): each label must read on
 * its fill, and each border must stand out from the page it sits on.
 *
 * Both read the colours from the component's source, so changing one there
 * without looking here fails.
 */
describe('fixed colours on the signed-out screens', () => {
  const hex = (value: string): Rgb => [0, 2, 4].map(i => parseInt(value.slice(i, i + 2), 16)) as Rgb;
  const banner = readFileSync(new URL('../EnvironmentBanner.tsx', import.meta.url), 'utf8');
  const google = readFileSync(new URL('../auth/GoogleButton.tsx', import.meta.url), 'utf8');

  it('the staging banner\'s white label reaches 4.5:1 on its orange', () => {
    const fill = /background:\s*'#([0-9a-fA-F]{6})'/.exec(banner)?.[1];
    const label = /color:\s*'#([0-9a-fA-F]{6})'/.exec(banner)?.[1];
    expect(fill).toBeDefined();
    expect(label).toBeDefined();
    expect(contrast(hex(label!), hex(fill!))).toBeGreaterThanOrEqual(TEXT);
  });

  it.each([
    { theme: 'light' as Theme, prefix: '', fill: 'FFFFFF', border: '747775', label: '1F1F1F' },
    { theme: 'dark' as Theme, prefix: 'dark:', fill: '131314', border: '8E918F', label: 'E3E3E3' },
  ])('the $theme Google button: its label on its fill, its border on the page', ({ theme, prefix, fill, border, label }) => {
    expect(google).toContain(`${prefix}bg-[#${fill}]`);
    expect(google).toContain(`${prefix}border-[#${border}]`);
    expect(google).toContain(`${prefix}text-[#${label}]`);
    expect(contrast(hex(label), hex(fill))).toBeGreaterThanOrEqual(TEXT);
    for (const surface of [...rendered(parseTokens(theme))('canvas'), ...rendered(parseTokens(theme))('raised')]) {
      expect(contrast(hex(border), surface)).toBeGreaterThanOrEqual(NON_TEXT);
    }
  });
});

describe.each<Theme>(['light', 'dark'])('%s theme tokens', theme => {
  const tokens = parseTokens(theme);

  it('defines every token the pairs refer to', () => {
    const missing = PAIRS.flatMap(({ fg, bg }) => [fg, bg]).filter(name => !tokens[name]);
    expect([...new Set(missing)]).toEqual([]);
  });

  it.each(PAIRS)('$fg on $bg reaches $min:1', ({ fg, bg, min }) => {
    const ratio = worst(tokens, fg, bg);
    if (process.env.PRINT_CONTRAST) {
      console.log(`${theme}\t${fg}\t${bg}\t${ratio.toFixed(2)}\t${min}`);
    }
    expect(ratio).toBeGreaterThanOrEqual(min);
  });
});

/**
 * The primary button is a gradient since the remake, so its label has to read
 * on both stops, at rest and on hover. The stops are hex in the token blocks.
 * Since the brand became the logo's blue the light top stop is #196AFF (4.62:1
 * under white): any lighter and the white label drops below AA.
 */
describe.each<Theme>(['light', 'dark'])('%s primary button gradient', theme => {
  const label = parseTokens(theme)['brand-gradient-fg'] as Rgb;
  it.each(['brand-gradient', 'brand-gradient-hover'])('brand-gradient-fg reads on both stops of --%s', name => {
    const stops = gradientStops(theme, name);
    expect(stops).toHaveLength(2);
    for (const stop of stops) expect(contrast(label, stop)).toBeGreaterThanOrEqual(TEXT);
  });
});

/**
 * The brand is the logo's blue (owner, 27.11.2026), replacing the spec's
 * emerald. The blue was sampled from the "Professor" of
 * public/brand/wordmark-on-dark.png: a slight gradient from #0058FF to #0066FF,
 * centred on #0060FF. index.css carries an eleven-step scale built from it at
 * one hue, and every brand token is read off that scale. This block holds the
 * tokens to it, so a later edit cannot drift the primary to another hue, or
 * back to green, without failing here. Semantic green (`positive`) is not a
 * brand token and is not checked here: paid, active and success stay green.
 */
const LOGO_BLUE: Rgb = [0x00, 0x60, 0xff];
/** The pixels most common in the wordmark's "Professor", 27.11.2026. */
const LOGO_SAMPLES: Rgb[] = ['0058FF', '005AFF', '005BFF', '0060FF', '0065FF', '0066FF'].map(
  hex => [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16)) as Rgb,
);
const STEPS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];

function hue([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return 0;
  const d = max - min;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function blueScale(): Record<number, Rgb> {
  const body = blockAfter('/* @scale brand-blue');
  const scale: Record<number, Rgb> = {};
  for (const m of body.matchAll(/--blue-(\d+):\s*(\d{1,3})\s+(\d{1,3})\s+(\d{1,3})\s*;/g)) {
    scale[Number(m[1])] = [Number(m[2]), Number(m[3]), Number(m[4])];
  }
  return scale;
}

describe('the brand is the logo\'s blue', () => {
  const scale = blueScale();
  const onScale = (colour: Rgb | Rgba) =>
    STEPS.some(step => scale[step] && scale[step].every((c, i) => c === colour[i]));

  it('has the eleven steps 50 to 950, with the logo\'s blue as 500', () => {
    expect(Object.keys(scale).map(Number)).toEqual(STEPS);
    expect(scale[500]).toEqual(LOGO_BLUE);
  });

  it('keeps the whole scale within 8 degrees of the logo\'s hue', () => {
    for (const step of STEPS) expect(hueDistance(hue(scale[step]), hue(LOGO_BLUE))).toBeLessThanOrEqual(8);
  });

  it.each<Theme>(['light', 'dark'])('reads every %s brand token off the scale', theme => {
    const tokens = parseTokens(theme);
    const named = ['brand', 'brand-hover', 'brand-text', 'focus', 'chart-1', ...(theme === 'light' ? ['brand-soft'] : ['brand-fg'])];
    for (const name of named) expect(onScale(tokens[name]), `--${name}`).toBe(true);
  });

  it.each<Theme>(['light', 'dark'])('keeps the %s brand tints and gradients on the logo\'s hue', theme => {
    const tokens = parseTokens(theme);
    const colours: Array<[string, Rgb]> = [
      ['brand-soft', tokens['brand-soft'] as Rgb],
      ['chart-1-soft', tokens['chart-1-soft'].slice(0, 3) as Rgb],
      ...['brand-gradient', 'brand-gradient-hover'].flatMap(name =>
        gradientStops(theme, name).map((stop, i) => [`${name} stop ${i + 1}`, stop] as [string, Rgb]),
      ),
    ];
    for (const [name, colour] of colours) {
      expect(hueDistance(hue(colour), hue(LOGO_BLUE)), name).toBeLessThanOrEqual(8);
    }
  });

  // The pair the owner asked for: the light theme's white label on the
  // logo's own blues, so a button painted in any of them reads. The dark
  // theme's label is measured on its own (lighter) brand in PAIRS above.
  it('lets the light label read on every blue the logo is drawn in', () => {
    const label = parseTokens('light')['brand-fg'] as Rgb;
    for (const sample of LOGO_SAMPLES) expect(contrast(label, sample)).toBeGreaterThanOrEqual(TEXT);
  });

  // Series 1 took the blue and series 2 the old emerald; two blues side by
  // side in the overview's charts would read as one series. The light pair is
  // 58 degrees apart (blue 217, emerald 160); the old blue pair was 2.
  it.each<Theme>(['light', 'dark'])('keeps the %s chart series 1 and 2 apart in hue', theme => {
    const tokens = parseTokens(theme);
    expect(hueDistance(hue(tokens['chart-1'] as Rgb), hue(tokens['chart-2'] as Rgb))).toBeGreaterThanOrEqual(45);
  });
});

// The owner's second decision of 27.11.2026: the page's greys follow the logo
// too. Every neutral was green-grey (hue about 155) and was turned onto the
// logo's hue at its own lightness and chroma (OKLCH), so each keeps its
// contrast; the glows and the shadow tints went with them. A neutral is a
// grey, so its hue is only read when it has one (r, g and b not all equal).
const NEUTRALS: Record<Theme, string[]> = {
  light: ['canvas', 'overlay', 'solid', 'sunken', 'scrim', 'toast', 'toast-fg', 'fg', 'fg-muted', 'fg-subtle',
    'line', 'line-strong', 'neutral', 'neutral-soft', 'neutral-dot', 'chart-5'],
  dark: ['canvas', 'overlay', 'solid', 'toast', 'toast-fg', 'fg', 'fg-muted', 'fg-subtle',
    'neutral', 'neutral-soft', 'neutral-dot', 'chart-5'],
};

/** Every `rgb(r g b / a)` written inside a composite token, such as a shadow. */
function compositeColours(theme: Theme, name: string): Rgb[] {
  const body = blockAfter(`/* @tokens ${theme} */`);
  const line = body.match(new RegExp(`--${name}:([^;]*);`));
  if (!line) throw new Error(`--${name} is missing from the ${theme} block`);
  return [...line[1].matchAll(/rgb\((\d{1,3}) (\d{1,3}) (\d{1,3}) \//g)].map(m => [Number(m[1]), Number(m[2]), Number(m[3])] as Rgb);
}

const tinted = ([r, g, b]: Rgb) => !(r === g && g === b);

describe('the greys are the logo\'s greys', () => {
  it.each<Theme>(['light', 'dark'])('keeps every %s neutral on the logo\'s hue', theme => {
    const tokens = parseTokens(theme);
    for (const name of NEUTRALS[theme]) {
      const colour = tokens[name]?.slice(0, 3) as Rgb | undefined;
      expect(colour, name).toBeDefined();
      if (!tinted(colour!)) continue;
      expect(hueDistance(hue(colour!), hue(LOGO_BLUE)), name).toBeLessThanOrEqual(10);
    }
  });

  it.each<Theme>(['light', 'dark'])('keeps the %s glows in the blue family', theme => {
    const tokens = parseTokens(theme);
    for (const name of ['amb-1', 'amb-2', 'amb-3', 'amb-4']) {
      expect(hueDistance(hue(tokens[name].slice(0, 3) as Rgb), hue(LOGO_BLUE)), name).toBeLessThanOrEqual(20);
    }
  });

  it.each<Theme>(['light', 'dark'])('tints the %s shadows with the logo\'s hue, never green', theme => {
    for (const name of ['glass-shadow', 'elev-xs', 'elev-md', 'elev-lg']) {
      for (const colour of compositeColours(theme, name).filter(tinted)) {
        expect(hueDistance(hue(colour), hue(LOGO_BLUE)), name).toBeLessThanOrEqual(10);
      }
    }
  });
});

/**
 * The primary button is the logo's own blue in both themes (owner, 30.11.2026,
 * after a customer found the dark theme's pale #70A3FF buttons off-brand). Only
 * the fill moved: in dark, --brand stays the scale's light half, because a thin
 * mark of #0060FF on the dark surfaces is 2.0 to 2.8:1. So a gradient fill has a
 * label token of its own, and a gradient labelled with brand-fg (navy in dark,
 * 3.6:1 on the logo's blue) is the regression this block refuses.
 */
describe('the primary fill is the logo\'s blue in both themes', () => {
  it.each<Theme>(['light', 'dark'])('ends --brand-gradient on #0060FF in %s', theme => {
    expect(gradientStops(theme, 'brand-gradient')[1]).toEqual(LOGO_BLUE);
  });

  it('labels every gradient fill with brand-gradient-fg, never brand-fg', () => {
    const root = new URL('../../', import.meta.url);
    const offenders: string[] = [];
    for (const file of readdirSync(root, { recursive: true }) as string[]) {
      if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
      readFileSync(new URL(file, root), 'utf8').split('\n').forEach((line, i) => {
        if (/\bbg-brand-gradient\b/.test(line) && /\btext-brand-fg\b/.test(line)) offenders.push(`${file}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
