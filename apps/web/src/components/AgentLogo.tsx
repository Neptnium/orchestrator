/*
 * Rendering of the provider marks adapted from agent-orchestrator
 * (https://github.com/OrchestratorInc/agent-orchestrator,
 * packages/product-ui/src/AgentAvatar.tsx), Copyright 2026 Untrivial, Apache
 * License 2.0 (src/assets/agents/LICENSE-agent-orchestrator.txt): bare marks
 * in their own colours, no tile, both marks of a light/dark pair mounted and
 * swapped by CSS, the accessible name on the wrapper. Changed: our theme is
 * `data-theme` on the root element, sizes come from the caller, and the fake
 * driver keeps a monochrome glyph.
 */
import { AGENT_DRIVER_DEFINITIONS, type AgentDriverId } from '@app/protocol';
import { cx } from '../ui/cx';

/**
 * URL of each provider mark, by file name. `?no-inline` keeps every mark a
 * separate same-origin file: the content security policy allows no `data:`
 * images, and separate image documents keep the gradient ids inside an SVG
 * from colliding when one mark appears twice on a page.
 */
const MARK_URLS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../assets/agents/*.svg', {
      eager: true,
      query: '?no-inline',
      import: 'default',
    }),
  ).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]),
);

/**
 * URL of a provider mark file.
 *
 * @param file - File name in `src/assets/agents/`, as the driver definition gives it.
 * @returns Its URL, or undefined when the file does not exist.
 */
function agentMarkUrl(file: string): string | undefined {
  return MARK_URLS[file];
}

/** Light-theme selector of theme.css, as a Tailwind arbitrary variant. */
const SHOW_IN_LIGHT = 'hidden [:root[data-theme=light]_&]:block';
const SHOW_IN_DARK = 'block [:root[data-theme=light]_&]:hidden';

/** Props of {@link AgentLogo}. */
interface AgentLogoProps {
  /** The driver whose mark is displayed. */
  agent: AgentDriverId;
  /** Width and height in pixels. */
  size?: number;
  /** Hide the mark when adjacent text already identifies the agent. */
  decorative?: boolean;
}

/**
 * The driver's brand mark in its own colours, picked for the active theme
 * when the provider ships one per background; the fake driver's neutral glyph
 * in the surrounding text colour.
 *
 * @param props - Agent, size and whether the mark is decorative.
 * @returns The logo.
 */
export function AgentLogo({ agent, size = 16, decorative = false }: AgentLogoProps) {
  const { label, icon } = AGENT_DRIVER_DEFINITIONS[agent];
  const a11y = {
    role: decorative ? undefined : 'img',
    'aria-label': decorative ? undefined : label,
    'aria-hidden': decorative || undefined,
  } as const;

  if (icon.kind === 'glyph') {
    return (
      <svg
        {...a11y}
        width={size}
        height={size}
        viewBox={icon.viewBox}
        fill="currentColor"
        fillRule="evenodd"
        focusable="false"
        className="shrink-0"
      >
        {icon.paths.map((path) => (
          <path key={path} d={path} />
        ))}
      </svg>
    );
  }

  const marks =
    typeof icon.file === 'string'
      ? [{ file: icon.file, className: 'block' }]
      : [
          { file: icon.file.light, className: SHOW_IN_LIGHT },
          { file: icon.file.dark, className: SHOW_IN_DARK },
        ];
  return (
    <span
      {...a11y}
      data-agent-mark={agent}
      className="inline-flex shrink-0"
      style={{ width: size, height: size }}
    >
      {marks.map(({ file, className }) => (
        <img
          key={file}
          src={agentMarkUrl(file)}
          alt=""
          draggable={false}
          className={cx('size-full object-contain', className)}
        />
      ))}
    </span>
  );
}
