import { AGENT_LABELS, type AgentKind } from './agents';
import { cx } from './cx';
import { Icon } from './Icon';

/** Badge size of SPEC.md: 18 in lists and pills, 22 in card titles, 28 in the model picker. */
export type AgentBadgeSize = 18 | 22 | 28;

/** Box, monogram font sizes and orchestrator icon size for each badge size. */
const SIZES: Record<AgentBadgeSize, { box: string; letter: string; prompt: string; icon: number }> =
  {
    18: {
      box: 'size-[18px] rounded-[5px]',
      letter: 'text-[11px]',
      prompt: 'text-[10px]',
      icon: 12,
    },
    22: {
      box: 'size-[22px] rounded-[6px]',
      letter: 'text-[13px]',
      prompt: 'text-[12px]',
      icon: 14,
    },
    28: {
      box: 'size-[28px] rounded-[7px]',
      letter: 'text-[16px]',
      prompt: 'text-[14px]',
      icon: 17,
    },
  };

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
 * Monogram tile of an agent (never the vendor's logo): `C` for Claude Code,
 * `>_` for Codex, the tree icon for the orchestrator, and a neutral `F` for
 * the fake driver (surface-3 tile, ink-2 letter, line-strong inner border;
 * derived from the tokens, SPEC.md has no fake badge).
 *
 * @param props - Agent, size and whether it is decorative.
 * @returns The badge.
 */
export function AgentBadge({ agent, size = 18, decorative = false, className }: AgentBadgeProps) {
  const dims = SIZES[size];
  const a11y = decorative
    ? ({ 'aria-hidden': true } as const)
    : ({ role: 'img', 'aria-label': AGENT_LABELS[agent] } as const);
  const base = cx(
    'inline-flex flex-none items-center justify-center leading-none font-bold select-none',
    dims.box,
    className,
  );
  switch (agent) {
    case 'claude-code':
      return (
        <span
          {...a11y}
          className={cx(base, dims.letter, 'bg-agent-claude font-ui text-agent-claude-ink')}
        >
          C
        </span>
      );
    case 'codex':
      return (
        <span
          {...a11y}
          className={cx(base, dims.prompt, 'bg-agent-codex font-code text-agent-codex-ink')}
        >
          &gt;_
        </span>
      );
    case 'orchestrator':
      return (
        <span {...a11y} className={cx(base, 'bg-agent-orchestrator text-violet')}>
          <Icon name="orchestrator" size={dims.icon} strokeWidth={2} />
        </span>
      );
    default:
      return (
        <span
          {...a11y}
          className={cx(
            base,
            dims.letter,
            'bg-surface-3 font-ui text-ink-2 shadow-[inset_0_0_0_1px_var(--color-line-strong)]',
          )}
        >
          {AGENT_LABELS[agent][0]}
        </span>
      );
  }
}
