import type { ReactNode } from 'react';

/*
 * Icons of the instance settings that SPEC.md's icon list does not have:
 * the sliders of the sidebar footer's "Instance settings" (the gear already
 * opens the project settings there, so a second gear would be ambiguous).
 * Same conventions as `ui/Icon` (Lucide shapes, 24 × 24 box, 1.75 stroke,
 * current colour); the sliders are Lucide's `settings-2`.
 */

/** Shapes of the instance settings icons. */
const SHAPES = {
  sliders: (
    <>
      <path d="M20 7h-9M14 17H5" />
      <circle cx="17" cy="17" r="3" />
      <circle cx="7" cy="7" r="3" />
    </>
  ),
} satisfies Record<string, ReactNode>;

/** Name of an instance settings icon. */
export type SourceControlIconName = keyof typeof SHAPES;

/** Props of {@link SourceControlIcon}. */
export interface SourceControlIconProps {
  /** Which icon. */
  name: SourceControlIconName;
  /** Width and height in pixels; 16 by default. */
  size?: number;
  /** Extra classes. */
  className?: string;
}

/**
 * A decorative instance settings icon in the current text colour (the link
 * around it carries the name).
 *
 * @param props - Icon name, size and classes.
 * @returns The SVG element.
 */
export function SourceControlIcon({ name, size = 16, className }: SourceControlIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {SHAPES[name]}
    </svg>
  );
}
