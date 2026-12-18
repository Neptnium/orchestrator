/*
 * Contrast of the theme tokens (apps/web/src/ui/theme.css), in both themes:
 * a form field's resting stroke holds 3:1 against the field's translucent
 * fill composited over every surface a field sits on (WCAG 1.4.11), and
 * passive text and status-hue text (labels, error messages) hold 4.5:1 on
 * every surface they are written on, dialogs included (WCAG 1.4.3).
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
 * WCAG contrast ratio of two opaque colours.
 *
 * @param a - First colour.
 * @param b - Second colour.
 * @returns The ratio, 1 to 21.
 */
function contrast(a: Rgba, b: Rgba): number {
  const luminance = (c: Rgba): number => {
    const [r, g, bl] = c.slice(0, 3).map((v) => {
      const x = v / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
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

  it.each(['panel', 'surface'])('keeps passive text at 4.5:1 on %s', (ground) => {
    expect(contrast(token(theme, 'ink-3'), token(theme, ground))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(TEXT_HUES.flatMap((hue) => TEXT_GROUNDS.map((ground) => [hue, ground])))(
    'keeps %s text at 4.5:1 on %s',
    (hue, ground) => {
      expect(contrast(token(theme, hue), token(theme, ground))).toBeGreaterThanOrEqual(4.5);
    },
  );
});
