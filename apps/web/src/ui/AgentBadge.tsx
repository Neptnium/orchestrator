import { AgentLogo } from '../components/AgentLogo';
import { AGENT_LABELS, type AgentKind } from './agents';
import { cx } from './cx';
import { Icon } from './Icon';

/** Badge size of SPEC.md: 18 in lists and pills, 22 in card titles, 28 in the model picker. */
export type AgentBadgeSize = 18 | 22 | 28;

const SIZES = {
  18: { box: 'size-[18px]', icon: 14 },
  22: { box: 'size-[22px]', icon: 16 },
  28: { box: 'size-[28px]', icon: 18 },
} as const;

/** Props of {@link AgentBadge}. */
export interface AgentBadgeProps {
  /** Which agent. */
  agent: AgentKind;
  /** Size in pixels; 18 by default. */
  size?: AgentBadgeSize;
  /**
   * Hide the badge from assistive technology, when a visible label next to it
   * already names the agent.
   */
  decorative?: boolean;
  /** Extra classes. */
  className?: string;
}

/**
 * A compact mark for an agent driver (its brand mark in its own colours, see
 * `AgentLogo`) or for the orchestrator role (a monochrome glyph). No tile
 * behind it.
 *
 * @param props - Agent, size and whether it is decorative.
 * @returns The badge.
 */
export function AgentBadge({ agent, size = 18, decorative = false, className }: AgentBadgeProps) {
  const dims = SIZES[size];
  const classes = cx('inline-flex flex-none items-center justify-center', dims.box, className);

  if (agent !== 'orchestrator') {
    return (
      <span className={classes}>
        <AgentLogo agent={agent} size={dims.icon} decorative={decorative} />
      </span>
    );
  }
  return (
    <span
      className={classes}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : AGENT_LABELS[agent]}
      aria-hidden={decorative || undefined}
    >
      <Icon name="orchestrator" size={dims.icon} strokeWidth={2} />
    </span>
  );
}
