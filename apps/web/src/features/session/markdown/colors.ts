const HEX = /^#([0-9a-f]{6})$/i;
const RGB = /^rgb\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)$/;
const HSL = /^hsl\((\d{1,3}),\s*(\d{1,3})%,\s*(\d{1,3})%\)$/;

/**
 * The colour an inline code span names, for the dot drawn after it. GitHub's
 * three notations only, with nothing around them: `#RRGGBB`, `rgb(R, G, B)`
 * and `hsl(H, S%, L%)`.
 *
 * @param text - The code span's text.
 * @returns A CSS colour rebuilt from the parsed numbers (never the text
 *   itself), or null when the span is not a colour.
 */
export function codeSpanColor(text: string): string | null {
  const hex = HEX.exec(text);
  if (hex?.[1] !== undefined) return `#${hex[1].toLowerCase()}`;
  const rgb = RGB.exec(text);
  if (rgb !== null) {
    const [red, green, blue] = rgb.slice(1).map(Number);
    if (red === undefined || green === undefined || blue === undefined) return null;
    return red > 255 || green > 255 || blue > 255
      ? null
      : `rgb(${String(red)} ${String(green)} ${String(blue)})`;
  }
  const hsl = HSL.exec(text);
  if (hsl !== null) {
    const [hue, saturation, lightness] = hsl.slice(1).map(Number);
    if (hue === undefined || saturation === undefined || lightness === undefined) return null;
    return hue > 360 || saturation > 100 || lightness > 100
      ? null
      : `hsl(${String(hue)} ${String(saturation)}% ${String(lightness)}%)`;
  }
  return null;
}
