/*
 * Contrast of the theme tokens (apps/web/src/ui/theme.css), in both themes:
 * a form field's resting stroke holds 3:1 against the field's translucent
 * fill composited over every surface a field sits on (WCAG 1.4.11), and
 * secondary and passive text and status-hue text (labels, error messages)
 * hold 4.5:1 on every surface they are written on, dialogs included, and the
 * danger button's label holds 4.5:1 on its fill at rest, hovered and pressed
 * (WCAG 1.4.3).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(new URL('../src/ui/theme.css', import.meta.url), 'utf8');

/**
 * The `--color-*` declarations of one CSS block.
 *
 * @param opening - Text that opens the block (`@theme static {`).
 * @returns Token name (without `--color-`) to value.
 */
function colourTokens(opening: string): Map<string, string> {
  const start = CSS.indexOf(opening);
  if (start < 0) throw new Error(`theme.css has no block "${opening}"`);
  const body = CSS.slice(start, CSS.indexOf('\n  }', start) + 1 || undefined);
  return new Map(
    Array.from(body.matchAll(/--color-([a-z0-9-]+):\s*([^;]+);/g), (m) => [m[1]!, m[2]!.trim()]),
  );
}

/** An RGB colour with alpha, channels 0–255 and alpha 0–1. */
type Rgba = [number, number, number, number];

/**
 * Parses `#rrggbb` and `rgba()` colours.
 *
 * @param value - CSS colour.
 * @returns The colour.
 */
function parse(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex !== undefined) {
    const channel = (index: number): number => parseInt(hex.slice(index, index + 2), 16);
    return [channel(0), channel(2), channel(4), 1];
  }
  const rgba = /^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(value);
  if (rgba === null) throw new Error(`Unsupported colour ${value}`);
  return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])];
}

/**
 * A colour painted over an opaque one.
 *
 * @param top - Possibly translucent colour.
 * @param bottom - Opaque colour under it.
 * @returns The opaque result.
 */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i]! * a + bottom[i]! * (1 - a)).concat(1) as Rgba;
}

/**
 * sRGB channel (0–1) to linear light.
 *
 * @param x - Gamma-encoded channel.
 * @returns Linear channel.
 */
function linear(x: number): number {
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

/**
 * `color-mix(in oklab, colour, #000 share)`: how `v2-raised` deepens a fill
 * on hover (7%) and press (14%). Mixing with black in Oklab scales L, a and b.
 *
 * @param c - Opaque colour.
 * @param share - Share of black, 0–1.
 * @returns The mixed colour.
 */
function darken(c: Rgba, share: number): Rgba {
  const [r, g, b] = c.slice(0, 3).map((v) => linear(v / 255)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b) * (1 - share);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b) * (1 - share);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b) * (1 - share);
  const [l3, m3, s3] = [l ** 3, m ** 3, s ** 3];
  const rgb = [
    4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ].map((x) => {
    const v = Math.min(1, Math.max(0, x));
    return 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
  });
  return [rgb[0]!, rgb[1]!, rgb[2]!, 1];
}

/**
 * WCAG contrast ratio of two opaque colours.
 *
 * @param a - First colour.
 * @param b - Second colour.
 * @returns The ratio, 1 to 21.
 */
function contrast(a: Rgba, b: Rgba): number {
  const luminance = (c: Rgba): number => {
    const [r, g, bl] = c.slice(0, 3).map((v) => linear(v / 255)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const DARK = colourTokens('@theme static {');
const THEMES = {
  dark: DARK,
  light: new Map([...DARK, ...colourTokens(":root[data-theme='light'] {")]),
};

/**
 * One token of a theme, parsed.
 *
 * @param theme - Token map.
 * @param name - Token name without `--color-`.
 * @returns The colour.
 */
function token(theme: Map<string, string>, name: string): Rgba {
  const value = theme.get(name);
  if (value === undefined) throw new Error(`No --color-${name}`);
  return parse(value);
}

/** Hues written as text: status labels, error messages, the needs-you tone. */
const TEXT_HUES = ['blue', 'pink', 'orange', 'green', 'red', 'violet', 'warning'];

/** Surfaces status text is written on: pages, cards, chips, menus and dialogs. */
const TEXT_GROUNDS = ['panel', 'surface', 'surface-2', 'popover', 'modal'];

/** Surfaces a form field sits on: pages, cards, secondary fills, menus and dialogs. */
const FIELD_GROUNDS = ['panel', 'surface', 'surface-2', 'popover', 'modal'];

describe.each(Object.entries(THEMES))('%s theme', (_name, theme) => {
  it.each(FIELD_GROUNDS)('keeps a 3:1 field stroke on %s', (ground) => {
    const fill = over(token(theme, 'field'), token(theme, ground));
    expect(contrast(token(theme, 'input-stroke'), fill)).toBeGreaterThanOrEqual(3);
  });

  it.each(['ink-2', 'ink-3'].flatMap((ink) => TEXT_GROUNDS.map((ground) => [ink, ground])))(
    'keeps %s text at 4.5:1 on %s',
    (ink, ground) => {
      expect(contrast(token(theme, ink), token(theme, ground))).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each([
    ['at rest', 0],
    ['hovered', 0.07],
    ['pressed', 0.14],
  ])('keeps the danger button label at 4.5:1 %s', (_state, share) => {
    const fill = darken(token(theme, 'destructive-fill'), share);
    expect(contrast(token(theme, 'on-destructive'), fill)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(TEXT_HUES.flatMap((hue) => TEXT_GROUNDS.map((ground) => [hue, ground])))(
    'keeps %s text at 4.5:1 on %s',
    (hue, ground) => {
      expect(contrast(token(theme, hue), token(theme, ground))).toBeGreaterThanOrEqual(4.5);
    },
  );
});
