import type { SVGAttributes } from 'react';

/** Props of {@link BrandGlyph}. */
export interface BrandGlyphProps extends SVGAttributes<SVGSVGElement> {
  /** Width and height in pixels; 20 by default. */
  size?: number;
}

/**
 * The app glyph of SPEC.md "Brand marks", stroked in the current text colour
 * (ink by default). Decorative: pair it with the wordmark or an accessible name.
 *
 * @param props - Size and SVG attributes.
 * @returns The SVG element.
 */
export function BrandGlyph({ size = 20, ...rest }: BrandGlyphProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3a9 9 0 0 1 9 9" />
      <path d="M12 21a9 9 0 0 1-9-9" />
      <path d="M5.6 5.6a9 9 0 0 1 4-2.3" />
    </svg>
  );
}
