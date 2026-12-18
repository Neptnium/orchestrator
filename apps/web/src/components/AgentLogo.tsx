import { AGENT_DRIVER_DEFINITIONS, type AgentDriverId } from '@app/protocol';

/** Props of {@link AgentLogo}. */
interface AgentLogoProps {
  /** The driver whose glyph is displayed. */
  agent: AgentDriverId;
  /** Width and height in pixels. */
  size?: number;
  /** Hide the glyph when adjacent text already identifies the agent. */
  decorative?: boolean;
}

/**
 * The driver's monochrome glyph in the surrounding text color.
 * @param props - Agent, size and whether the glyph is decorative.
 * @returns The inline logo.
 */
export function AgentLogo({ agent, size = 16, decorative = false }: AgentLogoProps) {
  const { label, icon } = AGENT_DRIVER_DEFINITIONS[agent];
  return (
    <svg
      width={size}
      height={size}
      viewBox={icon.viewBox}
      fill="currentColor"
      fillRule="evenodd"
      focusable="false"
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
      aria-hidden={decorative || undefined}
      className="shrink-0"
    >
      {icon.paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}
