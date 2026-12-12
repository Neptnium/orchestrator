import type { ReactNode } from 'react';

/*
 * Icons the settings mockups draw that SPEC.md's icon list does not have:
 * the pencil of "Rename project" / "Replace", the bot of the Agents tab and
 * the grip of a step's drag handle. Same stroke conventions as `ui/Icon`
 * (Lucide shapes, 24 × 24 box, 1.75 stroke, current colour); the pencil and
 * the bot are copied from the mockups.
 */

/** Shapes of the settings icons. */
const SHAPES = {
  pencil: (
    <>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z" />
    </>
  ),
  bot: (
    <>
      <rect x="4" y="8" width="16" height="12" rx="3" />
      <path d="M12 4v4M9 13.5h.01M15 13.5h.01" />
    </>
  ),
  grip: <path d="M9 6h.01M9 12h.01M9 18h.01M15 6h.01M15 12h.01M15 18h.01" strokeWidth={3} />,
} satisfies Record<string, ReactNode>;

/** Name of a settings icon. */
export type SettingsIconName = keyof typeof SHAPES;

/** Props of {@link SettingsIcon}. */
export interface SettingsIconProps {
  /** Which icon. */
  name: SettingsIconName;
  /** Width and height in pixels; 16 by default. */
  size?: number;
  /** Extra classes. */
  className?: string;
}

/**
 * A decorative settings icon in the current text colour (the button or link
 * around it carries the name).
 *
 * @param props - Icon name, size and classes.
 * @returns The SVG element.
 */
export function SettingsIcon({ name, size = 16, className }: SettingsIconProps) {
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
