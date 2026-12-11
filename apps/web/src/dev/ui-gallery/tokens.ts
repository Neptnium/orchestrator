/*
 * Token values for the gallery, read from the live CSS custom properties so
 * the sheet shows what theme.css really defines, plus WCAG contrast ratios.
 */

/**
 * Value of a CSS custom property on `:root`, as written in the stylesheet.
 *
 * @param name - Property name, with the leading `--`.
 * @returns The trimmed value, or an empty string when undefined.
 */
export function tokenValue(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** An RGB colour with alpha, channels 0–255 and alpha 0–1. */
interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/**
 * Parses `#rgb`, `#rrggbb`, `#rrggbbaa` and `rgb()`/`rgba()` colours.
 *
 * @param value - CSS colour.
 * @returns The colour, or null when the format is not supported.
 */
function parseColor(value: string): Rgba | null {
  const hex = /^#([0-9a-f]{3,8})$/i.exec(value)?.[1];
  if (hex !== undefined) {
    const full = hex.length <= 4 ? hex.replace(/./g, (c) => c + c) : hex;
    const channel = (index: number): number => parseInt(full.slice(index, index + 2), 16);
    return {
      r: channel(0),
      g: channel(2),
      b: channel(4),
      a: full.length === 8 ? channel(6) / 255 : 1,
    };
  }
  const parts = /^rgba?\(([^)]+)\)$/i
    .exec(value)?.[1]
    ?.split(/[\s,/]+/)
    .filter(Boolean);
  if (parts === undefined || parts.length < 3) return null;
  const [r, g, b, a] = parts.map(Number);
  if (r === undefined || g === undefined || b === undefined) return null;
  return { r, g, b, a: a ?? 1 };
}

/**
 * Composites a translucent colour over an opaque background.
 *
 * @param top - Colour on top.
 * @param bottom - Opaque background.
 * @returns The resulting opaque colour.
 */
function over(top: Rgba, bottom: Rgba): Rgba {
  const mix = (t: number, b: number): number => t * top.a + b * (1 - top.a);
  return { r: mix(top.r, bottom.r), g: mix(top.g, bottom.g), b: mix(top.b, bottom.b), a: 1 };
}

/**
 * Relative luminance (WCAG 2.x).
 *
 * @param color - Opaque colour.
 * @returns Luminance between 0 and 1.
 */
function luminance(color: Rgba): number {
  const linear = (channel: number): number => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
}

/**
 * WCAG contrast ratio of a text colour on a background, translucent layers
 * composited first (`backgrounds` from top to bottom, the last one opaque).
 *
 * @param text - Text colour.
 * @param backgrounds - Background colours, top first.
 * @returns The ratio formatted as `15.2:1`, or `n/a` when a colour cannot be parsed.
 */
export function contrastRatio(text: string, ...backgrounds: string[]): string {
  const layers = backgrounds.map(parseColor);
  const foreground = parseColor(text);
  if (foreground === null || layers.length === 0 || layers.some((layer) => layer === null)) {
    return 'n/a';
  }
  const ground = (layers as Rgba[]).reduceRight((below, layer) => over(layer, below));
  const [light, dark] = [luminance(over(foreground, ground)), luminance(ground)].sort(
    (x, y) => y - x,
  ) as [number, number];
  return `${((light + 0.05) / (dark + 0.05)).toFixed(1)}:1`;
}
