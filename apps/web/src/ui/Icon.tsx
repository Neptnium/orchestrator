import type { ReactNode, SVGAttributes } from 'react';

/** Shape of one icon: SVG children and an optional stroke width of its own. */
interface IconShape {
  /** SVG children, drawn in a 24 × 24 box. */
  body: ReactNode;
  /** Stroke width when the icon needs a different one (more-vertical). */
  strokeWidth?: number;
}

/*
 * Icons of docs/design/v2/SPEC.md "Icons" (Lucide shapes), paths copied
 * verbatim, in the order of the foundations sheet.
 */
const ICONS = {
  plus: { body: <path d="M12 5v14M5 12h14" /> },
  search: {
    body: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
  },
  bell: {
    body: (
      <>
        <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
        <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
      </>
    ),
  },
  sidebar: {
    body: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M9 4v16" />
      </>
    ),
  },
  'panel-right': {
    body: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M15 4v16" />
      </>
    ),
  },
  orchestrator: {
    body: (
      <>
        <circle cx="12" cy="5" r="2" />
        <circle cx="5" cy="19" r="2" />
        <circle cx="12" cy="19" r="2" />
        <circle cx="19" cy="19" r="2" />
        <path d="M12 7v10M5 17v-3h14v3" />
      </>
    ),
  },
  board: {
    body: (
      <>
        <rect x="3" y="4" width="5" height="16" rx="1.5" />
        <rect x="10" y="4" width="5" height="11" rx="1.5" />
        <rect x="17" y="4" width="4" height="14" rx="1.5" />
      </>
    ),
  },
  play: { body: <path d="M7 4v16l13-8z" /> },
  list: { body: <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" /> },
  folder: {
    body: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  },
  globe: {
    body: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
      </>
    ),
  },
  review: {
    body: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="m8.5 12 2.5 2.5 4.5-5" />
      </>
    ),
  },
  branch: {
    body: (
      <>
        <circle cx="6" cy="5" r="2" />
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="7" r="2" />
        <path d="M6 7v10M18 9c0 4-6 3-12 8" />
      </>
    ),
  },
  'pull-request': {
    body: (
      <>
        <circle cx="6" cy="5" r="2" />
        <circle cx="6" cy="19" r="2" />
        <circle cx="18" cy="19" r="2" />
        <path d="M6 7v10M18 17V9a3 3 0 0 0-3-3h-4M13 3l-2 3 2 3" />
      </>
    ),
  },
  // States of a pull request or issue, as git hosts draw them (Lucide shapes).
  'pull-request-draft': {
    body: (
      <>
        <circle cx="18" cy="18" r="3" />
        <circle cx="6" cy="6" r="3" />
        <path d="M18 6V5M18 11v-1M6 9v12" />
      </>
    ),
  },
  'pull-request-closed': {
    body: (
      <>
        <circle cx="6" cy="6" r="3" />
        <circle cx="18" cy="18" r="3" />
        <path d="M6 9v12M21 3l-6 6M21 9l-6-6M18 11.5V15" />
      </>
    ),
  },
  merge: {
    body: (
      <>
        <circle cx="18" cy="18" r="3" />
        <circle cx="6" cy="6" r="3" />
        <path d="M6 21V9a9 9 0 0 0 9 9" />
      </>
    ),
  },
  'issue-open': {
    body: (
      <>
        <circle cx="12" cy="12" r="10" />
        <circle cx="12" cy="12" r="1" />
      </>
    ),
  },
  'issue-closed': {
    body: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
  },
  'issue-skipped': {
    body: (
      <>
        <circle cx="12" cy="12" r="10" />
        <path d="M9 15l6-6" />
      </>
    ),
  },
  'chevron-down': { body: <path d="m6 9 6 6 6-6" /> },
  'chevron-right': { body: <path d="m9 6 6 6-6 6" /> },
  'chevron-up': { body: <path d="m6 15 6-6 6 6" /> },
  x: { body: <path d="M6 6l12 12M18 6 6 18" /> },
  'circle-x': {
    body: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="m9 9 6 6M15 9l-6 6" />
      </>
    ),
  },
  pin: { body: <path d="M12 17v5M9 3h6l-1 6 4 4H6l4-4z" /> },
  archive: {
    body: (
      <>
        <rect x="3" y="4" width="18" height="5" rx="1" />
        <path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4" />
      </>
    ),
  },
  copy: {
    body: (
      <>
        <rect x="8" y="8" width="13" height="13" rx="2" />
        <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
      </>
    ),
  },
  undo: {
    body: (
      <>
        <path d="M9 14 4 9l5-5" />
        <path d="M4 9h11a5 5 0 0 1 0 10h-3" />
      </>
    ),
  },
  fork: {
    body: (
      <>
        <circle cx="6" cy="5" r="2" />
        <circle cx="18" cy="5" r="2" />
        <circle cx="12" cy="19" r="2" />
        <path d="M6 7v2a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7M12 12v5" />
      </>
    ),
  },
  terminal: {
    body: (
      <>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="m7 9 3 3-3 3M13 15h4" />
      </>
    ),
  },
  file: {
    body: (
      <>
        <path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z" />
        <path d="M14 3v5h5" />
      </>
    ),
  },
  lock: {
    body: (
      <>
        <rect x="5" y="10" width="14" height="11" rx="2" />
        <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
      </>
    ),
  },
  shield: {
    body: (
      <>
        <path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
  },
  'arrow-up': { body: <path d="M12 19V5M5 12l7-7 7 7" /> },
  'arrow-down': { body: <path d="M12 5v14M5 12l7 7 7-7" /> },
  'arrow-left': { body: <path d="M19 12H5M11 6l-6 6 6 6" /> },
  'arrow-right': { body: <path d="M5 12h14M13 6l6 6-6 6" /> },
  external: { body: <path d="M7 17 17 7M8 7h9v9" /> },
  info: {
    body: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5M12 8h.01" />
      </>
    ),
  },
  gear: {
    body: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
      </>
    ),
  },
  automations: {
    body: (
      <>
        <rect x="3" y="5" width="18" height="16" rx="2" />
        <path d="M3 10h18M8 3v4M16 3v4M12 13v3l2 1" />
      </>
    ),
  },
  artifacts: {
    body: (
      <>
        <path d="M12 3 3 8l9 5 9-5z" />
        <path d="M3 8v8l9 5 9-5V8M12 13v8" />
      </>
    ),
  },
  'more-vertical': { body: <path d="M12 5h.01M12 12h.01M12 19h.01" />, strokeWidth: 3 },
  check: { body: <path d="m5 12 5 5 9-10" /> },
  'double-check': { body: <path d="m2 12 5 5 9-10M12 15l2 2 8-9" /> },
  message: {
    body: (
      <>
        <path d="M4 5h16v11H9l-5 4z" />
        <path d="M8 10h.01M12 10h.01M16 10h.01" />
      </>
    ),
  },
  // A session waiting on the user: a question mark with no circle (DESIGN.md, status glyphs).
  question: { body: <path d="M8.8 8.6a3.3 3.3 0 0 1 6.4 1.1c0 2.2-3.2 2.7-3.2 5M12 19h.01" /> },
  book: {
    body: (
      <>
        <path d="M3 5h6a3 3 0 0 1 3 3v12a2.5 2.5 0 0 0-2.5-2.5H3z" />
        <path d="M21 5h-6a3 3 0 0 0-3 3v12a2.5 2.5 0 0 1 2.5-2.5H21z" />
      </>
    ),
  },
  users: {
    body: (
      <>
        <circle cx="9" cy="8" r="3.5" />
        <path d="M3 20a6 6 0 0 1 12 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a5 5 0 0 1 3 4.5" />
      </>
    ),
  },
  teams: {
    body: (
      <>
        <circle cx="12" cy="7" r="3" />
        <circle cx="5" cy="10" r="2" />
        <circle cx="19" cy="10" r="2" />
        <path d="M7 20a5 5 0 0 1 10 0M2 19a3 3 0 0 1 4-2.8M22 19a3 3 0 0 0-4-2.8" />
      </>
    ),
  },
  mail: {
    body: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m3.5 7 8.5 6 8.5-6" />
      </>
    ),
  },
  database: {
    body: (
      <>
        <ellipse cx="12" cy="5.5" rx="7.5" ry="2.5" />
        <path d="M4.5 5.5v13c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-13M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5" />
      </>
    ),
  },
  chart: { body: <path d="M4 20h16M7 16v-5M12 16V6M17 16v-8" /> },
  sliders: {
    body: (
      <>
        <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
        <circle cx="15" cy="7" r="2" />
        <circle cx="9" cy="17" r="2" />
      </>
    ),
  },
  trash: { body: <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /> },
  key: {
    body: (
      <>
        <circle cx="8" cy="15" r="4" />
        <path d="m11 12 9-9M16 7l3 3" />
      </>
    ),
  },
  cue: { body: <path d="M8 5v14l11-7z" /> },
  wrench: {
    body: (
      <path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.8-.7-.7-2.8z" />
    ),
  },
  monitor: {
    body: (
      <>
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </>
    ),
  },
  refresh: { body: <path d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4" /> },
  expand: { body: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /> },
  'cursor-pick': { body: <path d="m4 4 7 16 2-7 7-2z" /> },
  'sign-in': { body: <path d="M10 17l5-5-5-5M15 12H3M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4" /> },
  phone: {
    body: (
      <>
        <rect x="7" y="2" width="10" height="20" rx="2" />
        <path d="M11 18h2" />
      </>
    ),
  },
  commit: {
    body: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M3 12h6M15 12h6" />
      </>
    ),
  },
  plan: {
    body: (
      <>
        <path d="M10 6h10M10 12h10M10 18h10" />
        <path d="m3 6 1.5 1.5L7 5M3 12l1.5 1.5L7 11M3 18l1.5 1.5L7 17" />
      </>
    ),
  },
  sparkle: {
    body: (
      <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6" />
    ),
  },
  flask: { body: <path d="M9 3h6M10 3v6L5 19a1 1 0 0 0 1 1.5h12a1 1 0 0 0 1-1.5L14 9V3" /> },
  route: {
    body: (
      <>
        <circle cx="6" cy="18" r="2" />
        <circle cx="18" cy="6" r="2" />
        <path d="M8 18h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7" />
      </>
    ),
  },
  scan: {
    body: (
      <>
        <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
        <circle cx="12" cy="12" r="2" />
      </>
    ),
  },
  code: { body: <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" /> },
  lightbulb: {
    body: (
      <>
        <path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5" />
        <path d="M9 18h6M10 22h4" />
      </>
    ),
  },
  'message-alert': {
    body: (
      <>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        <path d="M12 7v2M12 13h.01" />
      </>
    ),
  },
  'triangle-alert': {
    body: (
      <>
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
        <path d="M12 9v4M12 17h.01" />
      </>
    ),
  },
  'octagon-alert': {
    body: (
      <>
        <path d="M15.312 2a2 2 0 0 1 1.414.586l4.688 4.688A2 2 0 0 1 22 8.688v6.624a2 2 0 0 1-.586 1.414l-4.688 4.688a2 2 0 0 1-1.414.586H8.688a2 2 0 0 1-1.414-.586l-4.688-4.688A2 2 0 0 1 2 15.312V8.688a2 2 0 0 1 .586-1.414l4.688-4.688A2 2 0 0 1 8.688 2z" />
        <path d="M12 8v4M12 16h.01" />
      </>
    ),
  },
} satisfies Record<string, IconShape>;

/**
 * The icon scale (docs/design/v2/DESIGN-LANGUAGE.md, "Icons"): 12, 14, 16 and
 * 18px in chrome, 10px for a mark inside a control or badge, 24px for the one
 * icon heading an empty state.
 */
export const ICON_SIZES = [10, 12, 14, 16, 18, 24] as const;

/**
 * Snaps a requested size onto {@link ICON_SIZES}, so an in-between size (13,
 * 15, 20) drawn by older code still lands on the scale: 13 to 15 give 14, 17
 * to 21 give 18, anything larger gives 24.
 *
 * @param size - Requested width and height in pixels.
 * @returns The nearest step of the icon scale.
 */
export function snapIconSize(size: number): (typeof ICON_SIZES)[number] {
  if (size < 11) return 10;
  if (size < 13) return 12;
  if (size < 16) return 14;
  if (size < 17) return 16;
  if (size < 22) return 18;
  return 24;
}

/** Name of an icon of SPEC.md "Icons". */
export type IconName = keyof typeof ICONS;

/** Every icon name, in the order of the foundations sheet. */
export const ICON_NAMES = Object.keys(ICONS) as IconName[];

/** Props of {@link Icon}. */
export interface IconProps extends Omit<SVGAttributes<SVGSVGElement>, 'name'> {
  /** Which icon to draw. */
  name: IconName;
  /** Width and height in pixels, snapped onto {@link ICON_SIZES}; 16 by default. */
  size?: number;
  /** Stroke width; 1.5 by default (3 for more-vertical). */
  strokeWidth?: number;
  /**
   * Accessible name. Without it the icon is decorative (`aria-hidden`), which
   * is right whenever a visible label or the parent's `aria-label` names it.
   */
  title?: string;
}

/**
 * Inline monoline icon in the current text colour: round caps and joins, a
 * 1.5 stroke, sizes from the icon scale.
 *
 * @param props - Icon name, size, stroke width and optional accessible name.
 * @returns The SVG element.
 */
export function Icon({ name, size = 16, strokeWidth, title, ...rest }: IconProps) {
  const shape: IconShape = ICONS[name];
  const labelled = title !== undefined;
  const px = snapIconSize(size);
  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth ?? shape.strokeWidth ?? 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={labelled ? undefined : true}
      role={labelled ? 'img' : undefined}
      aria-label={title}
      focusable="false"
      data-icon={name}
      {...rest}
    >
      {shape.body}
    </svg>
  );
}
