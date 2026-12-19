/**
 * A neutral glyph drawn in the surrounding text colour.
 *
 * @remarks
 * Only the fake driver uses one: it is not a product, so it has no brand mark.
 */
export interface AgentGlyphIcon {
  /** Discriminant of {@link AgentIcon}. */
  readonly kind: 'glyph';
  /** View box of the artwork. */
  readonly viewBox: string;
  /** Filled SVG paths, rendered in `currentColor`. */
  readonly paths: readonly string[];
}

/**
 * A provider's brand mark, shown in its own colours.
 *
 * @remarks
 * `file` names an SVG of the web app's `src/assets/agents/` directory, copied
 * unchanged from agent-orchestrator (see NOTICE). A single file reads on both
 * themes; a `{ light, dark }` pair is used where upstream ships one mark per
 * background, and the active theme picks it, as upstream's `AgentAvatar` does.
 * The files stay separate image documents, so the gradient ids inside them
 * never collide when one mark appears twice on a page.
 */
export interface AgentMarkIcon {
  /** Discriminant of {@link AgentIcon}. */
  readonly kind: 'mark';
  /** Asset file name, or one file per theme background. */
  readonly file: string | { readonly light: string; readonly dark: string };
}

/** Icon of an agent driver: its brand mark, or the fake driver's neutral glyph. */
export type AgentIcon = AgentGlyphIcon | AgentMarkIcon;

/** Icon of each provider; the marks are agent-orchestrator's files listed in NOTICE. */
export const AGENT_ICONS = {
  fake: {
    kind: 'glyph',
    viewBox: '0 0 24 24',
    paths: [
      'M8 3h8v2h-1v4l5 9.5A2.4 2.4 0 0 1 17.9 22H6.1A2.4 2.4 0 0 1 4 18.5L9 9V5H8zm3 2v4.5L8.7 14h6.6L13 9.5V5z',
    ],
  },
  claudeCode: { kind: 'mark', file: 'claude-code.svg' },
  codex: { kind: 'mark', file: 'codex.svg' },
  gemini: { kind: 'mark', file: 'gemini.svg' },
  opencode: { kind: 'mark', file: { light: 'opencode-light.svg', dark: 'opencode-dark.svg' } },
  aider: { kind: 'mark', file: 'aider.svg' },
} as const satisfies Record<string, AgentIcon>;
